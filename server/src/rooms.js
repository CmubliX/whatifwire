/**
 * 房间与 WebSocket 协议（阶段 C 的核心）。
 *
 * 设计原则：权威状态在服务端。
 *   - 发牌：每人只收到自己那一张手牌（`you` 私信），公开状态里没有任何人的手牌/台词
 *   - 推进：10 步流程（卷宗 → 发牌 → 6 人发言 → 投票 → 揭晓）由服务端校验身份与时机
 *   - 投票：未到投票环节、投不存在的事件、非房主越权推进，都会被拒绝
 *   - 重连：座位跟着匿名 sid 走，断线重连后回发快照与自己那 1 份手牌
 */
import { caseById, rolesFor, publicCase, speakMsFor } from './core.js';
import { botLine } from './ai.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_NAME = 16;
const MAX_LOG = 120;

const isHorror = (c) => !!c && c.kind === 'horror';
const hCandidates = (c) => c.question.options.map((t, i) => ({ id: 'h' + i, label: t }));
const hPickLabel = (c, id) => {
  const i = Number(String(id == null ? '' : id).replace(/^h/, ''));
  return c.question.options[i] != null ? c.question.options[i] : String(id);
};

export function sanitizeName(raw, fallback = '玩家') {
  const s = String(raw == null ? '' : raw)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME);
  return s || fallback;
}

export function normalizeRoomCode(raw) {
  return String(raw || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}

export class RoomManager {
  constructor(db, { now = () => Date.now(), ai = null, botVoteDelay = [2000, 4000] } = {}) {
    this.db = db;
    this.now = now;
    this.ai = ai;
    this.botVoteDelay = botVoteDelay;
    this.rooms = new Map();
    this._load();
  }

  _load() {
    for (const r of this.db.loadRooms()) {
      const c = caseById(r.caseId);
      if (!c) { this.db.deleteRoom(r.code); continue; }
      const roles = rolesFor(c);
      const seats = r.seats
        .filter((s) => s.seat >= 0 && s.seat < roles.length)
        .map((s) => ({ ...s, roleId: roles[s.seat].id, vote: s.vote || null, connected: false }));
      this.rooms.set(r.code, {
        code: r.code, caseId: r.caseId, c, roles, step: Math.min(r.step, roles.length + 3),
        hostSid: r.hostSid, seats, log: Array.isArray(r.log) ? r.log.slice(-MAX_LOG) : [],
        bots: !!r.bots, botLines: {}, botCalls: {}, botVotes: {}, botPending: {}, botVoteRound: false, botTimers: [], says: {},
        speakUntil: 0, speakMs: 0, speakTimer: null,
        conns: new Map(), createdAt: r.createdAt, updatedAt: r.updatedAt,
      });
      const room = this.rooms.get(r.code);
      if (this.phase(room) === 'speak') this._armSpeak(room, room.step, 0);
    }
  }

  /* ---------- 流程元信息 ---------- */
  totalSteps(room) { return room.roles.length + 4; } // 卷宗 + 发牌 + n 人发言 + 投票 + 揭晓

  phase(room) {
    const n = room.roles.length;
    if (room.step < 0) return 'lobby';
    if (room.step === 0) return 'narrate';
    if (room.step === 1) return 'deal';
    if (room.step >= 2 && room.step < 2 + n) return 'speak';
    if (room.step === 2 + n) return 'vote';
    return 'reveal';
  }

  stepInfo(room) {
    if (room.step < 0) return null;
    const c = room.c, n = room.roles.length;
    if (room.step === 0) {
      return {
        k: 'narrate',
        text: isHorror(c)
          ? '现在开庭。' + c.no + '「' + c.title + '」——先听故事，再听各位手上的那一段。每人只说自己看到、听到的，不许编。'
          : '现在开庭。' + c.no + '「' + c.title + '」——基准 ' + c._base.totalMs + 'ms，现场 ' + c._obs.totalMs + 'ms。各位只讲自己手上的数据，不许编。',
      };
    }
    if (room.step === 1) {
      return { k: 'deal', text: '发牌：' + n + ' 名当事人，每人一份私密手牌，只有本人能看。' };
    }
    if (room.step < 2 + n) {
      const seat = room.step - 2;
      const r = room.roles[seat];
      const bot = this._isBotSeat(room, seat);
      const aiText = bot && room.botLines[seat] ? room.botLines[seat] : null;
      const say = room.says && room.says[seat] ? room.says[seat].text : null;
      return {
        k: 'speak', seat, roleId: r.id,
        text: aiText || say || r.line,
        script: r.line,
        said: !!say,
        bot, ai: !!aiText, pending: !!(bot && room.botPending[seat]),
      };
    }
    if (room.step === 2 + n) return { k: 'vote', text: isHorror(c) ? '投票：' + c.question.q : '投票指认：谁被多加了时间？' };
    return { k: 'reveal', text: '' };
  }

  voteCandidates(room) {
    const c = room.c;
    if (isHorror(c)) return hCandidates(c);
    const ids = [];
    room.roles.forEach((r) => { if (ids.indexOf(r.stance) < 0) ids.push(r.stance); });
    if (ids.indexOf(c.incident.event) < 0) ids.push(c.incident.event);
    return ids.map((id) => {
      const ev = c._base.events.find((e) => e.id === id);
      return { id, label: ev ? ev.label : id };
    });
  }

  revealData(room) {
    const c = room.c;
    if (isHorror(c)) {
      const rightId = 'h' + c.question.answer;
      const votes = room.roles.map((r, i) => {
        const s = room.seats.find((x) => x.seat === i);
        const bot = !s && !!room.bots;
        const pick = s && s.vote ? s.vote : (bot && room.botVotes[i]) ? room.botVotes[i] : r.stance;
        return {
          seat: i, name: s ? s.name : (bot ? this._botWho(r) : r.name), roleName: r.name, roleTitle: r.title,
          pick, pickLabel: hPickLabel(c, pick), ok: pick === rightId, byPlayer: !!(s && s.vote), bot,
        };
      });
      return {
        kind: 'horror',
        eventId: rightId, eventLabel: c.question.options[c.question.answer], extraMs: 0,
        question: c.question.q, twist: c.truth.twist || '', why: c.truth.why, explain: c.question.explain || '',
        votes, right: votes.filter((v) => v.ok).length, total: votes.length,
      };
    }
    const votes = room.roles.map((r, i) => {
      const s = room.seats.find((x) => x.seat === i);
      const bot = !s && !!room.bots;
      const pick = s && s.vote ? s.vote : (bot && room.botVotes[i]) ? room.botVotes[i] : r.stance;
      const ev = c._base.events.find((e) => e.id === pick) || { label: pick };
      return {
        seat: i, name: s ? s.name : (bot ? this._botWho(r) : r.name), roleName: r.name, roleTitle: r.title,
        pick, pickLabel: ev.label, ok: pick === c.incident.event, byPlayer: !!(s && s.vote), bot,
      };
    });
    const truthEv = c._base.events.find((e) => e.id === c.incident.event) || { label: c.incident.event };
    return {
      eventId: c.incident.event, eventLabel: truthEv.label, extraMs: c.incident.extraMs, why: c.truth.why,
      votes, right: votes.filter((v) => v.ok).length, total: votes.length,
    };
  }

  /* ---------- 机器人补位（空席由机器人填充；发言可由 AI 即兴，失败回退脚本） ---------- */
  _botSeats(room) {
    if (!room.bots) return [];
    const out = [];
    for (let i = 0; i < room.roles.length; i++) {
      if (!room.seats.some((s) => s.seat === i)) out.push(i);
    }
    return out;
  }

  _isBotSeat(room, seat) {
    return !!room.bots && !room.seats.some((s) => s.seat === seat);
  }

  _botWho(role) { return '机器人 · ' + role.name; }

  _clearBotTimers(room) {
    for (const t of room.botTimers || []) clearTimeout(t);
    room.botTimers = [];
  }

  /* ---------- 发言计时：真人 60/75/90 秒（按难度），机器人只占一小段 ---------- */
  _clearSpeakTimer(room) {
    if (room.speakTimer) { clearTimeout(room.speakTimer); room.speakTimer = null; }
  }

  _armSpeak(room, step, leftMs) {
    this._clearSpeakTimer(room);
    const st = this.stepInfo(room);
    const human = !!(st && st.k === 'speak' && !st.bot);
    const full = human ? speakMsFor(room.c) : 9500;
    const ms = (typeof leftMs === 'number' && leftMs > 0) ? leftMs : full;
    room.speakMs = full;
    room.speakUntil = this.now() + ms;
    const code = room.code;
    room.speakTimer = setTimeout(() => {
      room.speakTimer = null;
      if (this.rooms.get(code) !== room) return;
      if (room.step !== step || this.phase(room) !== 'speak') return;
      this._enterStep(room, room.step + 1);
    }, ms + 120);
    if (room.speakTimer && room.speakTimer.unref) room.speakTimer.unref();
  }

  _resetBotRound(room) {
    this._clearBotTimers(room);
    room.botLines = {};
    room.botCalls = {};
    room.botVotes = {};
    room.botPending = {};
    room.botVoteRound = false;
    room.says = {};
  }

  _priorSpeakLines(room, seat) {
    const out = [];
    for (let i = 0; i < seat && i < room.roles.length; i++) {
      const r = room.roles[i];
      const said = room.says && room.says[i] ? room.says[i].text : null;
      out.push({ name: r.name, title: r.title, text: room.botLines[i] || said || r.line });
    }
    return out;
  }

  _isRevealed(room) {
    return room.step >= 0 && room.step >= this.totalSteps(room) - 1;
  }

  /* ---------- 状态快照 ---------- */
  publicState(room) {
    const phase = this.phase(room);
    const botSeats = this._botSeats(room);
    const seats = room.roles.map((r, i) => {
      const s = room.seats.find((x) => x.seat === i);
      const bot = !s && !!room.bots;
      return {
        seat: i, occupied: !!s, bot, name: s ? s.name : null, connected: !!(s && s.connected),
        isHost: !!(s && s.sid === room.hostSid),
        voted: s ? !!s.vote : !!(bot && room.botVotes[i]),
        roleId: r.id, roleName: r.name, roleTitle: r.title,
      };
    });
    const speakSt = this.stepInfo(room);
    const state = {
      t: 'state', code: room.code, step: room.step, totalSteps: this.totalSteps(room), phase,
      stepInfo: this.stepInfo(room), case: publicCase(room.c, room.roles),
      seats, log: room.log.slice(-MAX_LOG),
      bots: !!room.bots, botSeats: botSeats.length, botAI: !!(this.ai && this.ai.key),
      votesSubmitted: room.seats.filter((s) => s.vote).length + botSeats.filter((i) => room.botVotes[i]).length,
      votesNeeded: room.seats.filter((s) => s.connected).length + botSeats.length,
      serverTime: this.now(),
    };
    if (phase === 'speak') state.speak = { ms: room.speakMs || speakMsFor(room.c), until: room.speakUntil || 0, bot: !!(speakSt && speakSt.bot) };
    if (phase === 'vote' || phase === 'reveal') state.candidates = this.voteCandidates(room);
    if (phase === 'reveal') state.reveal = this.revealData(room);
    return state;
  }

  privateSeat(room, seat) {
    const r = room.roles[seat.seat];
    return {
      t: 'you', seat: seat.seat, name: seat.name, roleId: r.id, roleName: r.name, roleTitle: r.title,
      hand: r.hand, layer: r.layer || 'other', isHost: seat.sid === room.hostSid, seatCount: room.roles.length,
    };
  }

  summary(room) {
    return {
      code: room.code, caseId: room.caseId, phase: this.phase(room), step: room.step,
      totalSteps: this.totalSteps(room), seatCount: room.roles.length,
      occupied: room.seats.length, connected: room.seats.filter((s) => s.connected).length,
      bots: !!room.bots,
      case: { no: room.c.no, title: room.c.title, difficulty: room.c.difficulty },
      players: room.seats.slice().sort((a, b) => a.seat - b.seat).map((s) => ({ seat: s.seat, name: s.name, connected: s.connected })),
      updatedAt: room.updatedAt,
    };
  }

  /* ---------- 广播 / 私信 ---------- */
  _broadcast(room) {
    const state = this.publicState(room);
    for (const set of room.conns.values()) for (const conn of set) if (!conn.closed) conn.sendJson(state);
  }

  _sendStateTo(room, conn) { conn.sendJson(this.publicState(room)); }
  _sendYou(room, conn, seat) { conn.sendJson(this.privateSeat(room, seat)); }

  _addLog(room, who, text, sys) {
    room.log.push({ who, text, sys: !!sys, ts: this.now() });
    if (room.log.length > MAX_LOG) room.log = room.log.slice(-MAX_LOG);
  }

  _persist(room) {
    room.updatedAt = this.now();
    this.db.saveRoom(room);
  }

  _err(code, message) { return { ok: false, code, message }; }

  /* ---------- REST：创建 / 加入 / 离开 ---------- */
  createRoom({ caseId, name, sid }) {
    const c = caseById(String(caseId || ''));
    if (!c) return this._err('CASE_NOT_FOUND', '找不到这个卷宗');
    const roles = rolesFor(c);
    let code = '';
    for (let i = 0; i < 50; i++) {
      code = '';
      for (let k = 0; k < 4; k++) code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
      if (!this.rooms.has(code) && !this.db.hasRoom(code)) break;
      code = '';
    }
    if (!code) return this._err('CODE_EXHAUSTED', '房间号生成失败，请稍后再试');
    const now = this.now();
    const room = {
      code, caseId: c.id, c, roles, step: -1, hostSid: sid,
      seats: [{ seat: 0, sid, name: sanitizeName(name, '房主'), roleId: roles[0].id, vote: null, joinedAt: now, connected: true }],
      log: [], bots: false, botLines: {}, botCalls: {}, botVotes: {}, botPending: {}, botVoteRound: false, botTimers: [], says: {},
      speakUntil: 0, speakMs: 0, speakTimer: null,
      conns: new Map(), createdAt: now, updatedAt: now,
    };
    this._addLog(room, '系统', room.seats[0].name + ' 创建了房间 ' + code + '，等待玩家加入。', true);
    this.rooms.set(code, room);
    this._persist(room);
    return { ok: true, code, seat: 0 };
  }

  joinRoom({ code: rawCode, name, sid }) {
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return this._err('ROOM_NOT_FOUND', '房间不存在或已解散');
    const existing = room.seats.find((s) => s.sid === sid);
    if (existing) {
      if (name) {
        existing.name = sanitizeName(name, existing.name);
        this._persist(room);
        this._broadcast(room);
      }
      return { ok: true, code, seat: existing.seat, rejoin: true };
    }
    if (room.step >= 0) return this._err('ROOM_STARTED', '会议已经开始了，不能再加入；可以让房主重开一局');
    if (room.seats.length >= room.roles.length) return this._err('ROOM_FULL', '房间已满（' + room.roles.length + ' 座）');
    const seatNo = room.seats.length;
    const seat = { seat: seatNo, sid, name: sanitizeName(name, '玩家' + (seatNo + 1)), roleId: room.roles[seatNo].id, vote: null, joinedAt: this.now(), connected: false };
    room.seats.push(seat);
    this._addLog(room, '系统', seat.name + ' 加入房间，入座 ' + (seatNo + 1) + ' 号。', true);
    this._persist(room);
    return { ok: true, code, seat: seatNo };
  }

  leaveRoom({ code: rawCode, sid }) {
    const code = normalizeRoomCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) return { ok: true };
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) return { ok: true };
    // 关掉该 sid 的所有连接（连接关闭回调会做去重，这里先摘掉映射）
    const set = room.conns.get(sid);
    room.conns.delete(sid);
    if (set) for (const c of set) { try { c.close(4001, 'left room'); } catch { /* ignore */ } }

    if (room.step < 0) {
      room.seats = room.seats.filter((s) => s.sid !== sid);
      if (!room.seats.length) {
        this.rooms.delete(code);
        this.db.deleteRoom(code);
        return { ok: true };
      }
      // 大厅里离开会重排座位与角色，保证座位连续
      room.seats.sort((a, b) => a.seat - b.seat).forEach((s, i) => { s.seat = i; s.roleId = room.roles[i].id; });
      if (room.hostSid === sid) {
        const next = room.seats.find((s) => s.connected) || room.seats[0];
        room.hostSid = next.sid;
        this._addLog(room, '系统', '房主离开，' + next.name + ' 成为新房主。', true);
      }
      this._addLog(room, '系统', seat.name + ' 离开了房间。', true);
      this._persist(room);
      this._broadcast(room);
      for (const s of room.seats) {
        const cs = room.conns.get(s.sid);
        if (cs) for (const conn of cs) this._sendYou(room, conn, s);
      }
      return { ok: true };
    }
    seat.connected = false;
    this._persist(room);
    this._broadcast(room);
    this._checkVotes(room);
    return { ok: true };
  }

  /* ---------- WebSocket 生命周期 ---------- */
  handleConnection(conn, code, sid) {
    const room = this.rooms.get(normalizeRoomCode(code));
    if (!room) {
      conn.sendJson({ t: 'error', code: 'ROOM_NOT_FOUND', message: '房间不存在或已解散' });
      conn.close(4004, 'room not found');
      return;
    }
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) {
      conn.sendJson({ t: 'error', code: 'NOT_IN_ROOM', message: '你还没有加入这个房间，请先回到大厅加入' });
      conn.close(4003, 'not in room');
      return;
    }
    conn.sid = sid;
    conn.roomCode = room.code;
    let set = room.conns.get(sid);
    if (!set) { set = new Set(); room.conns.set(sid, set); }
    set.add(conn);
    seat.connected = true;

    conn.on('message', (raw) => this._onMessage(room, conn, raw));
    conn.on('close', () => this._onDisconnect(room, conn));

    this._sendYou(room, conn, seat);
    this._broadcast(room);
    this._checkVotes(room);
  }

  _onDisconnect(room, conn) {
    const sid = conn.sid;
    const set = room.conns.get(sid);
    if (set) {
      set.delete(conn);
      if (!set.size) room.conns.delete(sid);
    }
    if (room.conns.has(sid)) return; // 同一 sid 还有别的标签页在线
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) return;
    seat.connected = false;
    if (room.hostSid === sid) {
      const next = room.seats.filter((s) => s.connected).sort((a, b) => a.seat - b.seat)[0];
      if (next) {
        room.hostSid = next.sid;
        this._addLog(room, '系统', seat.name + ' 断线，' + next.name + ' 接任房主。', true);
      }
    }
    this._persist(room);
    this._broadcast(room);
    this._checkVotes(room);
  }

  _onMessage(room, conn, raw) {
    if (this.rooms.get(room.code) !== room) return;
    if (typeof raw !== 'string' || raw.length > 4096) return this._sendErr(conn, 'MSG_TOO_LARGE', '消息过大');
    let msg;
    try { msg = JSON.parse(raw); } catch { return this._sendErr(conn, 'BAD_JSON', '消息不是合法 JSON'); }
    if (!msg || typeof msg.t !== 'string') return this._sendErr(conn, 'BAD_MESSAGE', '缺少消息类型');
    const sid = conn.sid;

    if (msg.t === 'ping') {
      conn.sendJson({ t: 'pong', ts: typeof msg.ts === 'number' ? msg.ts : null, serverTime: this.now() });
      return;
    }
    if (msg.t === 'sync') {
      const seat = room.seats.find((s) => s.sid === sid);
      if (!seat) return;
      this._sendYou(room, conn, seat);
      this._sendStateTo(room, conn);
      return;
    }
    if (msg.t === 'start') {
      const r = this._start(room, sid);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    if (msg.t === 'advance') {
      const r = this._advance(room, sid);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    if (msg.t === 'say') {
      const r = this._say(room, sid, msg.text);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    if (msg.t === 'vote') {
      const r = this._vote(room, sid, msg.target);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    if (msg.t === 'restart') {
      const r = this._restart(room, sid);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    if (msg.t === 'bots') {
      const r = this._setBots(room, sid, !!msg.on);
      if (!r.ok) this._sendErr(conn, r.code, r.message);
      return;
    }
    this._sendErr(conn, 'UNKNOWN_TYPE', '未知消息类型：' + msg.t);
  }

  _sendErr(conn, code, message) {
    conn.sendJson({ t: 'error', code, message });
  }

  /* ---------- 流程控制（全部在服务端校验） ---------- */
  _start(room, sid) {
    if (sid !== room.hostSid) return this._err('NOT_HOST', '只有房主可以开庭');
    if (room.step >= 0) return this._err('ALREADY_STARTED', '会议已经开始了');
    const online = room.seats.filter((s) => s.connected).length;
    if (online < 2 && !(room.bots && online >= 1)) {
      return this._err('NEED_MORE_PLAYERS', '至少 2 人在线才能开庭；也可以让房主先开启「机器人补位」，剩下的座位交给机器人');
    }
    room.seats.forEach((s) => { s.vote = null; });
    this._resetBotRound(room);
    this._enterStep(room, 0);
    return { ok: true };
  }

  _advance(room, sid) {
    if (sid !== room.hostSid) return this._err('NOT_HOST', '只有房主可以推进流程');
    if (room.step < 0) return this._start(room, sid);
    const last = this.totalSteps(room) - 1;
    if (room.step >= last) return this._err('MEETING_ENDED', '会议已经结束');
    const st = this.stepInfo(room);
    if (st.k === 'vote') {
      const pendingHumans = room.seats.filter((s) => s.connected && !s.vote).length;
      const pendingBots = room.bots ? this._botSeats(room).filter((i) => !room.botVotes[i]).length : 0;
      const pending = pendingHumans + pendingBots;
      if (pending > 0) return this._err('VOTE_PENDING', '还有 ' + pending + ' 位玩家未投票' + (pendingBots ? '（含机器人正在按立场投票）' : ''));
      this._enterStep(room, room.step + 1);
      return { ok: true };
    }
    this._enterStep(room, room.step + 1);
    return { ok: true };
  }

  /** 自由发言：轮到自己时把自己说的话发上来（前端语音转写或手动输入），公开给全场 */
  _say(room, sid, text) {
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) return this._err('NOT_SEATED', '你不在这个房间里');
    const st = this.stepInfo(room);
    if (!st || st.k !== 'speak') return this._err('NOT_SPEAK_PHASE', '现在不是发言环节');
    if (st.seat !== seat.seat) return this._err('NOT_MY_TURN', '还没轮到你发言，先听听别人怎么说');
    const t = String(text == null ? '' : text)
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
    if (!t) return this._err('EMPTY_SAY', '没有听到内容，再说一次或直接输入文字');
    room.says = room.says || {};
    room.says[seat.seat] = { text: t, at: this.now() };
    this._addLog(room, seat.name, t, false);
    this._persist(room);
    this._broadcast(room);
    return { ok: true };
  }

  _vote(room, sid, target) {
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) return this._err('NOT_SEATED', '你不在这个房间里');
    const st = this.stepInfo(room);
    if (!st || st.k !== 'vote') return this._err('NOT_VOTE_PHASE', '现在不是投票环节');
    if (isHorror(room.c)) {
      const okTarget = /^h\d+$/.test(String(target || '')) && room.c.question.options[Number(String(target).slice(1))] != null;
      if (!okTarget) return this._err('BAD_TARGET', '没有这个选项，请从可选列表里选');
    } else {
      const ev = room.c._base.events.find((e) => e.id === target);
      if (!ev) return this._err('BAD_TARGET', '没有这个环节，请从可选列表里选');
    }
    if (seat.vote === target) return { ok: true };
    seat.vote = target;
    this._addLog(room, seat.name, '已投票。', true);
    this._persist(room);
    if (this._checkVotes(room)) return { ok: true };
    this._broadcast(room);
    return { ok: true };
  }

  _restart(room, sid) {
    if (sid !== room.hostSid) return this._err('NOT_HOST', '只有房主可以重开一局');
    if (room.step < 0) return this._err('NOT_STARTED', '会议还没有开始');
    room.step = -1;
    room.seats.forEach((s) => { s.vote = null; });
    this._resetBotRound(room);
    room.log = [];
    this._addLog(room, '系统', '房主重开一局，手牌已重新发好，等待开庭。', true);
    this._persist(room);
    this._broadcast(room);
    return { ok: true };
  }

  /** 所有在线玩家都投完票就自动揭晓；返回是否触发了揭晓 */
  _checkVotes(room) {
    if (this.stepInfo(room)?.k !== 'vote') return false;
    const online = room.seats.filter((s) => s.connected);
    if (!online.length) return false;
    if (online.some((s) => !s.vote)) return false;
    const bots = this._botSeats(room);
    if (bots.length && bots.some((i) => !room.botVotes[i])) {
      this._maybeScheduleBotVotes(room);
      return false;
    }
    this._enterStep(room, room.step + 1);
    return true;
  }

  /**
   * 真人全部投完票后，让空席机器人延迟 2–4 秒（可配置）按自己的角色立场自动投票。
   * 每局每个机器人只投一次；机器人投完才会自动揭晓。
   */
  _maybeScheduleBotVotes(room) {
    if (!room.bots || room.botVoteRound) return;
    const st = this.stepInfo(room);
    if (!st || st.k !== 'vote') return;
    const humans = room.seats.filter((s) => s.connected);
    if (!humans.length) return;
    if (humans.some((s) => !s.vote)) return;
    const bots = this._botSeats(room);
    if (!bots.length) return;
    if (bots.every((i) => room.botVotes[i])) return;
    room.botVoteRound = true;
    const lo = Math.max(0, Number(this.botVoteDelay[0]) || 0);
    const hi = Math.max(lo, Number(this.botVoteDelay[1]) || lo);
    for (const seat of bots) {
      if (room.botVotes[seat]) continue;
      const delay = lo + Math.floor(Math.random() * Math.max(1, hi - lo + 1));
      const timer = setTimeout(() => {
        room.botTimers = (room.botTimers || []).filter((t) => t !== timer);
        if (this.rooms.get(room.code) !== room) return;
        const cur = this.stepInfo(room);
        if (!cur || cur.k !== 'vote') return;
        if (!this._isBotSeat(room, seat) || room.botVotes[seat]) return;
        room.botVotes[seat] = room.roles[seat].stance;
        this._addLog(room, this._botWho(room.roles[seat]), '已投票。', true);
        this._persist(room);
        if (!this._checkVotes(room)) this._broadcast(room);
      }, delay);
      room.botTimers.push(timer);
    }
  }

  /** 房主在大厅开关机器人补位；开局后锁定，重开后可再调整 */
  _setBots(room, sid, on) {
    if (sid !== room.hostSid) return this._err('NOT_HOST', '只有房主可以切换机器人补位');
    if (room.step >= 0) return this._err('ALREADY_STARTED', '会议开始后不能更改机器人补位；重开一局后再调整');
    const next = !!on;
    if (!!room.bots === next) return { ok: true };
    room.bots = next;
    this._addLog(room, '系统', next
      ? '房主开启机器人补位：空席将由机器人入座' + (this.ai && this.ai.key ? '（AI 即兴发言，失败回退脚本台词）' : '（当前未配置模型 Key，使用脚本台词与角色立场）') + '。'
      : '房主关闭机器人补位，空席保持空缺。', true);
    this._persist(room);
    this._broadcast(room);
    return { ok: true };
  }

  /** 机器人发言：异步请求模型；成功且仍停在该步就替换预设台词，失败/超时保持预设 */
  async _botSpeak(room, seat, step) {
    const role = room.roles[seat];
    let res = { ok: false };
    try {
      res = await botLine(this.ai, {
        caseInfo: isHorror(room.c)
          ? { kind: 'horror', no: room.c.no, title: room.c.title, symptom: room.c.symptom, story: room.c.story }
          : {
              kind: 'timeline',
              no: room.c.no, title: room.c.title, symptom: room.c.symptom,
              baseMs: room.c._base.totalMs, obsMs: room.c._obs.totalMs,
            },
        role,
        priorLines: this._priorSpeakLines(room, seat),
      });
    } catch { res = { ok: false }; }
    try { this.db.recordAi(null, 'bot', !!(res && res.ok), (res && res.usage && res.usage.total_tokens) || 0); } catch { /* 统计失败不影响流程 */ }
    delete room.botPending[seat];
    if (this.rooms.get(room.code) !== room || room.step !== step) return;
    if (res && res.ok && this._isBotSeat(room, seat)) {
      room.botLines[seat] = res.text;
      const who = this._botWho(role);
      for (let i = room.log.length - 1; i >= 0; i--) {
        const l = room.log[i];
        if (l && l.who === who && l.text === role.line) { l.text = res.text; break; }
      }
    }
    this._persist(room);
    this._broadcast(room);
  }

  _enterStep(room, step) {
    this._clearBotTimers(room);
    this._clearSpeakTimer(room);
    room.speakUntil = 0;
    room.speakMs = 0;
    room.step = step;
    const n = room.roles.length;
    let botWillSpeak = -1;
    if (step >= 2 && step < 2 + n) {
      const seat = step - 2;
      if (this._isBotSeat(room, seat) && this.ai && this.ai.key && !room.botCalls[seat]) {
        room.botCalls[seat] = 1; // 每局每个机器人最多生成 1 次（无论成功与否）
        room.botPending[seat] = true;
        botWillSpeak = seat;
      }
    }
    const st = this.stepInfo(room);
    if (st.k === 'narrate' || st.k === 'deal') {
      this._addLog(room, '法官', st.text, true);
    } else if (st.k === 'speak') {
      const r = room.roles[st.seat];
      this._addLog(room, st.bot ? this._botWho(r) : r.name + '（' + r.title + '）', st.text, false);
    } else if (st.k === 'vote') {
      room.botVotes = {};
      room.botVoteRound = false;
      this._addLog(room, '法官', '投票开始。', true);
      const bots = this._botSeats(room).length;
      if (bots) this._addLog(room, '法官', '空席由 ' + bots + ' 位机器人按角色立场参与投票。', true);
    } else if (st.k === 'reveal') {
      this._addLog(room, '法官', '揭晓。', true);
      if (isHorror(room.c)) {
        this._addLog(room, '真相', (room.c.truth.twist ? room.c.truth.twist + ' —— ' : '') + room.c.truth.why, false);
      } else {
        const truthEv = room.c._base.events.find((e) => e.id === room.c.incident.event) || { label: room.c.incident.event };
        this._addLog(room, '真相', truthEv.label + ' +' + room.c.incident.extraMs + 'ms —— ' + room.c.truth.why, false);
      }
    }
    if (st.k === 'speak') this._armSpeak(room, step, 0);
    this._persist(room);
    this._broadcast(room);
    if (botWillSpeak >= 0) this._botSpeak(room, botWillSpeak, step).catch(() => { delete room.botPending[botWillSpeak]; });
  }

  /* ---------- 运维 ---------- */
  sweep() {
    const t = this.now();
    let removed = 0;
    for (const [code, room] of this.rooms) {
      const idle = t - room.updatedAt;
      const noOnline = !room.seats.some((s) => s.connected);
      if (idle > 6 * 3600 * 1000 || (noOnline && idle > 15 * 60 * 1000)) {
        this._clearBotTimers(room);
        this._clearSpeakTimer(room);
        for (const set of room.conns.values()) for (const conn of set) { try { conn.close(4000, 'room expired'); } catch { /* ignore */ } }
        this.rooms.delete(code);
        this.db.deleteRoom(code);
        removed++;
      }
    }
    return removed;
  }

  stats() {
    let players = 0;
    for (const r of this.rooms.values()) players += r.seats.length;
    return { rooms: this.rooms.size, players };
  }
}
