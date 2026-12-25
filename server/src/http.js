/**
 * 极简 HTTP 工具：Cookie、JSON 读写、静态文件、限流。全部基于 node:http / node:fs，无框架。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

export function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

export function sendError(res, status, code, message, extra = {}) {
  sendJson(res, status, { ok: false, error: code, message, ...extra });
}

export function readJson(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error('请求体过大'), { status: 413, code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('请求体不是合法 JSON'), { status: 400, code: 'BAD_JSON' })); }
    });
    req.on('error', (e) => reject(e));
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
  '.mp4': 'video/mp4',
};

const COMPRESSIBLE = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.md']);
const gzCache = new Map();

export function createStatic(dir) {
  const root = path.resolve(dir);
  const handler = async (req, res, pathname) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendError(res, 405, 'METHOD_NOT_ALLOWED', '静态资源只支持 GET/HEAD');
    }
    let rel;
    try { rel = decodeURIComponent(pathname); } catch { return sendError(res, 400, 'BAD_PATH', '路径编码非法'); }
    if (rel === '/' || rel === '') rel = '/index.html';
    if (rel.endsWith('/')) rel += 'index.html';
    const filePath = path.resolve(root, '.' + rel);
    if (filePath !== root && !filePath.startsWith(root + path.sep)) {
      return sendError(res, 403, 'FORBIDDEN', '路径越界');
    }
    let st;
    try { st = await fs.promises.stat(filePath); } catch { st = null; }
    if (st && st.isDirectory()) {
      // 目录地址统一补斜杠（保留查询串），否则页面里的相对路径会解析错位
      if (!rel.endsWith('/')) {
        const qs = req.url && req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
        res.writeHead(301, { Location: pathname + '/' + qs, 'Cache-Control': 'no-cache' });
        return res.end();
      }
      filePath = path.join(filePath, 'index.html');
      try { st = await fs.promises.stat(filePath); } catch { st = null; }
    }
    if (!st || !st.isFile()) {
      return sendJson(res, 404, { ok: false, error: 'NOT_FOUND', message: '找不到这个页面：' + rel });
    }
    const finalPath = filePath;
    const ext = path.extname(finalPath).toLowerCase();
    const compressible = COMPRESSIBLE.has(ext) || MIME[ext]?.startsWith('text/') || MIME[ext] === 'image/svg+xml';
    const isAsset = rel.startsWith('/assets/') || ext === '.webp' || ext === '.png' || ext === '.jpg' || ext === '.ico' || ext === '.woff2';
    // 头像等带指纹风险的资源长缓存；入口 HTML 与 config.js 走协商缓存（ETag → 304），其余短缓存
    const cacheControl = isAsset ? 'public, max-age=2592000'
      : (ext === '.html' || path.basename(finalPath) === 'config.js') ? 'no-cache'
      : 'public, max-age=300';
    const etag = 'W/"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
    const baseHeaders = {
      'Cache-Control': cacheControl,
      'ETag': etag,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'same-origin',
      'X-Frame-Options': 'SAMEORIGIN',
      // 让页面能识别「自己正由后端托管」：有它才把结案成绩提交给服务端复算
      'X-WW-Backend': 'whatifwire-server',
    };
    if (compressible) baseHeaders['Vary'] = 'Accept-Encoding';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, baseHeaders);
      return res.end();
    }
    const headers = {
      ...baseHeaders,
      'Content-Type': MIME[ext] || 'application/octet-stream',
    };
    const acceptsGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || '')) && !/\bno-gzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    if (compressible && acceptsGzip && st.size >= 512 && st.size <= 8 * 1024 * 1024) {
      let gz = gzCache.get(finalPath);
      if (!gz || gz.mtimeMs !== st.mtimeMs || gz.size !== st.size) {
        try {
          const raw = await fs.promises.readFile(finalPath);
          gz = { mtimeMs: st.mtimeMs, size: st.size, buf: zlib.gzipSync(raw, { level: 6 }) };
        } catch { gz = null; }
        if (gz) {
          if (gzCache.size > 200) gzCache.clear();
          gzCache.set(finalPath, gz);
        }
      }
      if (gz) {
        headers['Content-Encoding'] = 'gzip';
        headers['Content-Length'] = gz.buf.length;
        res.writeHead(200, headers);
        if (req.method === 'HEAD') return res.end();
        return res.end(gz.buf);
      }
    }
    headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(finalPath).pipe(res);
  };
  return handler;
}

/** 把逗号分隔的来源列表整理成规范 origin（去掉尾部斜杠）。 */
export function parseOrigins(value) {
  return String(value || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter((s) => /^https?:\/\/[^/]+$/i.test(s));
}

/** Cookie 的 SameSite 配置：前后端分离（跨站）部署时必须用 None，并配合 Secure。 */
export function normalizeSameSite(value) {
  const s = String(value || '').trim().toLowerCase();
  if (s === 'none') return 'None';
  if (s === 'strict') return 'Strict';
  return 'Lax';
}

/** origin 与 Host 是否同源（只看 host:port）。 */
export function sameHost(origin, host) {
  try { return new URL(origin).host === host; } catch { return false; }
}

/**
 * Origin 同源校验：浏览器带了 Origin 时，必须与 Host 一致；
 * 反代会改写 Host 的托管环境或前后端分离部署时，用来源白名单（WW_PUBLIC_ORIGIN）兜底。
 */
export function originAllowed(req, origin, publicOrigins = []) {
  if (!origin) return true;
  let u;
  try { u = new URL(origin); } catch { return false; }
  if (u.host === req.headers.host) return true;
  return publicOrigins.includes(u.origin);
}

/** 进程内令牌桶（按 key）。教学规模足够；多实例部署时换成 Redis。 */
export function createLimiter() {
  const buckets = new Map();
  function allow(key, limit, windowMs) {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || now >= b.resetAt) { b = { count: 0, resetAt: now + windowMs }; buckets.set(key, b); }
    b.count++;
    if (buckets.size > 5000) {
      for (const [k, v] of buckets) if (now >= v.resetAt) buckets.delete(k);
    }
    return b.count <= limit;
  }
  return { allow };
}
