/**
 * 应用装配：HTTP 路由 + 静态站点 + WebSocket 升级 + 定时清理。
 * 零第三方依赖：node:http / node:sqlite / node:crypto。
 */
import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { RoomManager, normalizeRoomCode, sanitizeName } from './rooms.js';
import { createStatic, createLimiter, parseCookies, readJson, sendJson, sendError, parseOrigins, originAllowed, normalizeSameSite, sameHost } from './http.js';
import { attachWs } from './ws.js';
import { caseById, listCaseMeta, verifyHypothesis, scoreAttempt } from './core.js';
import { readAiConfig, aiStatus, explain, grade, transcribe } from './ai.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SID_RE = /^[a-f0-9]{32}$/;
const COOKIE = 'ww_sid';
const VERSION = '1.0.0';

const respond = (res, r) => sendJson(res, r.status, r.body);

// 前后端分离时浏览器会先发 OPTIONS 预检；这些是允许的跨源头与自定义头（凭据模式不能用 *）
const CORS_METHODS = 'GET,POST,PUT,OPTIONS';
const CORS_HEADERS = 'content-type,x-ww-tab';
const CORS_EXPOSE = 'x-ww-backend';

export function createApp(options = {}) {
  const env = options.env || process.env;
  const cookieSameSite = normalizeSameSite(options.cookieSameSite ?? env.WW_COOKIE_SAMESITE);
  const config = {
    port: Number(options.port || process.env.PORT || 8787),
    host: options.host || process.env.HOST || '0.0.0.0',
    dbPath: options.dbPath || process.env.WW_DB || path.resolve(HERE, '../data/wiw.sqlite'),
    siteDir: options.siteDir || process.env.WW_SITE_DIR || path.resolve(HERE, '../../site'),
    // SameSite=None 只在 Secure 下生效：配置为 None 时强制打开 Secure，避免 Cookie 被浏览器丢掉
    cookieSecure: (options.cookieSecure ?? (process.env.WW_COOKIE_SECURE === '1')) || cookieSameSite === 'None',
    cookieSameSite,
    ai: readAiConfig(env),
    // 允许的浏览器来源白名单（逗号分隔）：用于 Origin 同源校验、CORS 与 WebSocket 握手。
    // 反代改写 Host 的托管环境，或前后端分开部署（前端静态托管 + 后端容器）时配置。
    // WW_PUBLIC_ORIGIN 显式白名单；Render 平台还会注入 RENDER_EXTERNAL_URL（https://xxx.onrender.com），
    // 一并纳入，避免平台改写 Host 或使用默认域名时同源校验误伤。
    publicOrigins: options.publicOrigins || Array.from(new Set([
      ...parseOrigins(env.WW_PUBLIC_ORIGIN || ''),
      ...parseOrigins(env.RENDER_EXTERNAL_URL || ''),
    ])),
  };
  if (config.dbPath !== ':memory:') fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

  const db = openDb(config.dbPath);
  const botVoteDelay = [
    Math.max(0, Number(env.WW_BOT_VOTE_MIN_MS) || 2000),
    Math.max(0, Number(env.WW_BOT_VOTE_MAX_MS) || 4000),
  ];
  const rooms = new RoomManager(db, { ai: config.ai, botVoteDelay: [botVoteDelay[0], Math.max(botVoteDelay[0], botVoteDelay[1])] });
  const serveStatic = createStatic(config.siteDir);
  const limiter = createLimiter();

  const sidOf = (req) => {
    const c = parseCookies(req.headers.cookie);
    return SID_RE.test(c[COOKIE] || '') ? c[COOKIE] : null;
  };
  const getSid = sidOf;
  // 房间身份 = 会话 Cookie + 可选「标签页指纹」：同一浏览器开两个标签页也能各坐一个位子（本地演示方便）
  const roomUid = (req, url) => {
    let tab = req.headers['x-ww-tab'];
    if (!tab && url) tab = url.searchParams.get('tab');
    if (typeof tab === 'string' && /^[a-f0-9]{16,32}$/.test(tab)) {
      return crypto.createHash('sha1').update(sidOf(req) + ':' + tab).digest('hex').slice(0, 32);
    }
    return sidOf(req);
  };
  const cookieHeader = (sid) =>
    COOKIE + '=' + sid + '; Path=/; HttpOnly; SameSite=' + config.cookieSameSite + '; Max-Age=' + (30 * 24 * 3600) + (config.cookieSecure ? '; Secure' : '');

  function health() {
    return {
      ok: true, name: 'whatifwire-server', version: VERSION, time: Date.now(),
      uptimeSec: Math.round(process.uptime()),
      rooms: rooms.stats(), ai: aiStatus(config.ai),
    };
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method || 'GET';

    // 匿名会话：每个 API 请求都保证有稳定的 HttpOnly Cookie
    let sid = getSid(req);
    if (!sid) {
      sid = crypto.randomBytes(16).toString('hex');
      res.setHeader('Set-Cookie', cookieHeader(sid));
    }
    db.ensureUser(sid, null);

    // 写接口只收 JSON，并校验 Origin，配合 SameSite=Lax 抵御 CSRF
    if (method !== 'GET' && method !== 'HEAD') {
      const ct = String(req.headers['content-type'] || '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', '写接口只接受 application/json');
      }
      if (!originAllowed(req, req.headers.origin, config.publicOrigins)) {
        return sendError(res, 403, 'BAD_ORIGIN', '跨站请求被拒绝');
      }
    }

    /* ---------- 会话 ---------- */
    if (method === 'POST' && pathname === '/api/v1/auth/guest') {
      const body = await readJson(req);
      const name = body.name ? sanitizeName(body.name) : null;
      if (name) db.ensureUser(sid, name);
      const row = db.ensureUser(sid, null);
      return sendJson(res, 200, { ok: true, sid, name: row.name || null });
    }
    if (method === 'GET' && pathname === '/api/v1/me') {
      const row = db.ensureUser(sid, null);
      return sendJson(res, 200, { ok: true, sid, name: row.name || null });
    }

    /* ---------- 进度同步 ---------- */
    if (pathname === '/api/v1/me/progress') {
      if (method === 'GET') {
        const p = db.getProgress(sid);
        return sendJson(res, 200, { ok: true, ...p });
      }
      if (method === 'PUT') {
        const body = await readJson(req, 512 * 1024);
        const progress = body.progress;
        if (!progress || typeof progress !== 'object' || Array.isArray(progress)) {
          return sendError(res, 400, 'BAD_PROGRESS', 'progress 必须是一个对象');
        }
        if (JSON.stringify(progress).length > 300 * 1024) {
          return sendError(res, 413, 'PROGRESS_TOO_LARGE', '进度数据超过 300KB');
        }
        const updatedAt = db.saveProgress(sid, progress);
        return sendJson(res, 200, { ok: true, updatedAt });
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '只支持 GET / PUT');
    }

    /* ---------- 案件、推演、结案（服务端权威复算） ---------- */
    if (method === 'GET' && pathname === '/api/v1/cases') {
      return sendJson(res, 200, { ok: true, cases: listCaseMeta() });
    }
    let m = /^\/api\/v1\/cases\/([A-Za-z0-9_-]{1,64})\/(hypothesis|attempts)$/.exec(pathname);
    if (m) {
      const c = caseById(m[1]);
      if (!c) return sendError(res, 404, 'CASE_NOT_FOUND', '找不到这个卷宗');
      if (m[2] === 'hypothesis' && method === 'POST') {
        const body = await readJson(req);
        const out = verifyHypothesis(c, String(body.eventId || ''), body.delta);
        if (out.error) return sendError(res, 400, out.error, out.message);
        const cur = db.getCaseSession(sid, c.id);
        const next = db.bumpCaseSession(sid, c.id, {
          attempts: (cur ? cur.attempts : 0) + 1,
          picked: String(body.eventId || ''),
          delta: Number(body.delta),
        });
        return sendJson(res, 200, { ok: true, ...out, attempts: next.attempts, caseId: c.id });
      }
      if (m[2] === 'attempts' && method === 'POST') {
        const body = await readJson(req);
        const picked = typeof body.picked === 'string' ? body.picked.slice(0, 80) : '';
        const horrorCase = c.kind === 'horror';
        if (horrorCase) {
          const hi = /^h(\d+)$/.test(picked) ? Number(picked.slice(1)) : -1;
          if (hi < 0 || c.question.options[hi] == null) return sendError(res, 400, 'BAD_PICKED', 'picked 必须是本案的一个选项 id（h0 / h1 / …）');
        } else if (!c._base.events.some((e) => e.id === picked)) {
          return sendError(res, 400, 'BAD_PICKED', 'picked 必须是本案的一个事件 id');
        }
        const delta = Number(body.delta);
        if (!horrorCase && (!Number.isFinite(delta) || delta < 0 || delta > 1e5)) return sendError(res, 400, 'BAD_DELTA', 'delta 必须在 0 ~ 100000 之间');
        const fieldPick = horrorCase ? c.question.answer : Number(body.fieldPick);
        if (!horrorCase && ![0, 1, 2].includes(fieldPick)) return sendError(res, 400, 'BAD_FIELD', 'fieldPick 必须是 0 / 1 / 2');
        const cur = db.getCaseSession(sid, c.id);
        const serverAttempts = cur && cur.attempts > 0 ? cur.attempts : Math.max(1, Math.floor(Number(body.attempts) || 1));
        const verdict = scoreAttempt(c, { picked, delta, fieldPick, clues: body.clues, reason: body.reason }, serverAttempts);
        const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : '';
        const row = db.insertAttempt({
          sid, caseId: c.id, score: verdict.score, grade: verdict.grade,
          culpritOk: verdict.culpritOk, deltaOk: verdict.deltaOk, fieldOk: verdict.fieldOk,
          picked, delta, attempts: verdict.attempts, clues: verdict.clues, reason,
        });
        db.bumpCaseSession(sid, c.id, { clues: verdict.clues, field_pick: fieldPick, picked, delta });
        const best = db.bestForCase(c.id);
        return sendJson(res, 200, {
          ok: true, caseId: c.id, verdict,
          attempt: { id: row.id, ts: row.ts },
          best: best ? { score: best.score, grade: best.grade } : null,
          attemptsUsed: serverAttempts,
        });
      }
      if (m[2] === 'attempts' && method === 'GET') {
        const list = db.listAttemptsBySid(sid, 100).filter((a) => a.case_id === c.id);
        return sendJson(res, 200, { ok: true, caseId: c.id, attempts: list, best: db.bestForCase(c.id) });
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '方法不支持');
    }

    /* ---------- 联机圆桌：REST 部分 ---------- */
    if (method === 'POST' && pathname === '/api/v1/rooms') {
      if (!limiter.allow('room:' + sid, 12, 60 * 1000)) return sendError(res, 429, 'RATE_LIMITED', '建房太频繁，请稍等一分钟');
      const body = await readJson(req);
      const r = rooms.createRoom({ caseId: body.caseId, name: body.name, sid: roomUid(req, url) });
      if (!r.ok) return sendError(res, 400, r.code, r.message);
      return sendJson(res, 200, { ok: true, code: r.code, seat: r.seat });
    }
    m = /^\/api\/v1\/rooms\/([A-Za-z0-9]{1,16})(?:\/(join|leave))?$/.exec(pathname);
    if (m) {
      const code = normalizeRoomCode(m[1]);
      if (method === 'GET' && !m[2]) {
        const room = rooms.rooms.get(code);
        if (!room) return sendError(res, 404, 'ROOM_NOT_FOUND', '房间不存在或已解散');
        return sendJson(res, 200, { ok: true, room: rooms.summary(room) });
      }
      if (method === 'POST' && m[2] === 'join') {
        if (!limiter.allow('join:' + sid, 30, 60 * 1000)) return sendError(res, 429, 'RATE_LIMITED', '加入房间太频繁');
        const body = await readJson(req);
        const r = rooms.joinRoom({ code, name: body.name, sid: roomUid(req, url) });
        if (!r.ok) {
          const st = r.code === 'ROOM_NOT_FOUND' ? 404 : r.code === 'ROOM_FULL' || r.code === 'ROOM_STARTED' ? 409 : 400;
          return sendError(res, st, r.code, r.message);
        }
        return sendJson(res, 200, { ok: true, code: r.code, seat: r.seat, rejoin: !!r.rejoin });
      }
      if (method === 'POST' && m[2] === 'leave') {
        await readJson(req);
        rooms.leaveRoom({ code, sid: roomUid(req, url) });
        return sendJson(res, 200, { ok: true });
      }
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '方法不支持');
    }

    /* ---------- AI 代理（可选） ---------- */
    if (method === 'POST' && pathname === '/api/v1/ai/explain') {
      if (!limiter.allow('ai:' + sid, 30, 60 * 1000)) return sendError(res, 429, 'RATE_LIMITED', '提问太快，请稍等片刻');
      const body = await readJson(req, 512 * 1024);
      const r = await explain({ ai: config.ai, db, sid, body });
      return respond(res, r);
    }
    if (method === 'POST' && pathname === '/api/v1/ai/transcribe') {
      if (!limiter.allow('asr:' + sid, 40, 60 * 1000)) return sendError(res, 429, 'RATE_LIMITED', '语音发送太快，请稍等片刻');
      const body = await readJson(req, 3 * 1024 * 1024);
      const r = await transcribe({ ai: config.ai, db, sid, body });
      return respond(res, r);
    }
    if (method === 'POST' && pathname === '/api/v1/ai/grade') {
      if (!limiter.allow('grade:' + sid, 10, 60 * 1000)) return sendError(res, 429, 'RATE_LIMITED', '批改太频繁，请稍等一分钟');
      if (db.aiCountToday(sid, 'grade') >= config.ai.dailyLimit) {
        return sendError(res, 429, 'AI_DAILY_LIMIT', '今日批改次数已达上限（' + config.ai.dailyLimit + ' 次）');
      }
      const body = await readJson(req, 4 * 1024 * 1024);
      const r = await grade({ ai: config.ai, db, sid, body });
      return respond(res, r);
    }

    return sendError(res, 404, 'API_NOT_FOUND', '没有这个接口：' + method + ' ' + pathname);
  }

  const server = http.createServer(async (req, res) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return sendError(res, 400, 'BAD_URL', 'URL 非法'); }
    const pathname = url.pathname;
    try {
      // 让调用方（侦探社的 HEAD 探测、运维检查）能识别这是 WhatIfWire 后端
      res.setHeader('X-WW-Backend', 'whatifwire-server');
      // 前后端分离部署：白名单来源的跨域请求允许携带 Cookie，并放出身份响应头
      const origin = req.headers.origin;
      const corsOk = !!origin && !sameHost(origin, req.headers.host) && config.publicOrigins.includes(origin);
      if (corsOk) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE);
        res.setHeader('Vary', 'Origin');
      }
      if (pathname.startsWith('/api/') && req.method === 'OPTIONS') {
        if (!corsOk) return sendError(res, 403, 'BAD_ORIGIN', '跨站请求被拒绝');
        res.writeHead(204, {
          'Access-Control-Allow-Methods': CORS_METHODS,
          'Access-Control-Allow-Headers': CORS_HEADERS,
          'Access-Control-Max-Age': '600',
          'Content-Length': '0',
        });
        return res.end();
      }
      if (pathname === '/healthz' || pathname === '/api/health') return sendJson(res, 200, health());
      if (pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (pathname.startsWith('/ws/')) return sendError(res, 426, 'UPGRADE_REQUIRED', '这是 WebSocket 端点，请用 ws:// 连接');
      return await serveStatic(req, res, pathname);
    } catch (e) {
      const status = e && e.status ? e.status : 500;
      if (status >= 500) console.error('[500]', req.method, pathname, e && e.stack ? e.stack : e);
      if (res.headersSent) return res.end();
      sendError(res, status, (e && e.code) || 'INTERNAL_ERROR', status >= 500 ? '服务器内部错误' : (e && e.message) || '请求失败');
    }
  });

  attachWs(server, {
    allowedOrigins: config.publicOrigins,
    verify(req, url) {
      const m = /^\/ws\/rooms\/([A-Za-z0-9]{4,8})$/.exec(url.pathname);
      if (!m) return { ok: false, status: 404, reason: 'Not Found' };
      const sid = getSid(req);
      if (!sid) return { ok: false, status: 401, reason: 'Unauthorized' };
      req._wwSid = roomUid(req, url);
      req._wwCode = m[1];
      return { ok: true };
    },
    onConnection(conn, req) {
      rooms.handleConnection(conn, req._wwCode, req._wwSid);
    },
  });

  const sweepTimer = setInterval(() => { try { rooms.sweep(); } catch (e) { console.error('[sweep]', e); } }, 60 * 1000);
  if (sweepTimer.unref) sweepTimer.unref();

  return {
    config, db, rooms, server, health,
    listen() {
      return new Promise((resolve) => {
        server.listen(config.port, config.host, () => {
          const addr = server.address();
          resolve({ port: addr.port, host: addr.address });
        });
      });
    },
    close() {
      clearInterval(sweepTimer);
      return new Promise((resolve) => {
        for (const room of rooms.rooms.values()) {
          for (const set of room.conns.values()) for (const c of set) { try { c.close(1001, 'server shutdown'); } catch { /* ignore */ } }
        }
        server.close(() => resolve());
        server.closeAllConnections && server.closeAllConnections();
      });
    },
  };
}
