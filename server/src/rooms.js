/**
 * 房间与 WebSocket 协议（阶段 C 的核心）。
 *
 * 设计原则：权威状态在服务端。
 *   - 发牌：每人只收到自己那一张手牌（`you` 私信），公开状态里没有任何人的手牌/台词
 *   - 推进：10 步流程（卷宗 → 发牌 → 6 人发言 → 投票 → 揭晓）由服务端校验身份与时机
 *   - 投票：未到投票环节、投不存在的事件、非房主越权推进，都会被拒绝
 *   - 重连：座位跟着匿名 sid 走，断线重连后回发快照与自己那 1 份手牌
 */
import { caseById, rolesFor, publicCase } from './core.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_NAME = 16;
const MAX_LOG = 120;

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
  constructor(db, { now = () => Date.now() } = {}) {
    this.db = db;
    this.now = now;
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
        conns: new Map(), createdAt: r.createdAt, updatedAt: r.updatedAt,
      });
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
        text: '现在开庭。' + c.no + '「' + c.title + '」——基准 ' + c._base.totalMs + 'ms，现场 ' + c._obs.totalMs + 'ms。各位只讲自己手上的数据，不许编。',
      };
    }
    if (room.step === 1) {
      return { k: 'deal', text: '发牌：' + n + ' 名当事人，每人一份私密手牌，只有本人能看。' };
    }
    if (room.step < 2 + n) {
      const seat = room.step - 2;
      const r = room.roles[seat];
      return { k: 'speak', seat, roleId: r.id, text: r.line };
    }
    if (room.step === 2 + n) return { k: 'vote', text: '投票指认：谁被多加了时间？' };
    return { k: 'reveal', text: '' };
  }

  voteCandidates(room) {
    const c = room.c;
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
    const votes = room.roles.map((r, i) => {
      const s = room.seats.find((x) => x.seat === i);
      const pick = s && s.vote ? s.vote : r.stance;
      const ev = c._base.events.find((e) => e.id === pick) || { label: pick };
      return {
        seat: i, name: s ? s.name : r.name, roleName: r.name, roleTitle: r.title,
        pick, pickLabel: ev.label, ok: pick === c.incident.event, byPlayer: !!(s && s.vote),
      };
    });
    const truthEv = c._base.events.find((e) => e.id === c.incident.event) || { label: c.incident.event };
    return {
      eventId: c.incident.event, eventLabel: truthEv.label, extraMs: c.incident.extraMs, why: c.truth.why,
      votes, right: votes.filter((v) => v.ok).length, total: votes.length,
    };
  }

  _isRevealed(room) {
    return room.step >= 0 && room.step >= this.totalSteps(room) - 1;
  }

  /* ---------- 状态快照 ---------- */
  publicState(room) {
    const n = room.roles.length;
    const phase = this.phase(room);
    const seats = room.roles.map((r, i) => {
      const s = room.seats.find((x) => x.seat === i);
      return {
        seat: i, occupied: !!s, name: s ? s.name : null, connected: !!(s && s.connected),
        isHost: !!(s && s.sid === room.hostSid), voted: !!(s && s.vote),
        roleName: r.name, roleTitle: r.title,
      };
    });
    const state = {
      t: 'state', code: room.code, step: room.step, totalSteps: this.totalSteps(room), phase,
      stepInfo: this.stepInfo(room), case: publicCase(room.c, room.roles),
      seats, log: room.log.slice(-MAX_LOG),
      votesSubmitted: room.seats.filter((s) => s.vote).length,
      votesNeeded: room.seats.filter((s) => s.connected).length,
      serverTime: this.now(),
    };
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
      log: [], conns: new Map(), createdAt: now, updatedAt: now,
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
    if (online < 2) return this._err('NEED_MORE_PLAYERS', '至少 2 人在线才能开庭（再开一个标签页或换台设备加入这个房间）');
    room.seats.forEach((s) => { s.vote = null; });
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
      const pending = room.seats.filter((s) => s.connected && !s.vote).length;
      if (pending > 0) return this._err('VOTE_PENDING', '还有 ' + pending + ' 位在线玩家未投票');
      this._enterStep(room, room.step + 1);
      return { ok: true };
    }
    this._enterStep(room, room.step + 1);
    return { ok: true };
  }

  _vote(room, sid, target) {
    const seat = room.seats.find((s) => s.sid === sid);
    if (!seat) return this._err('NOT_SEATED', '你不在这个房间里');
    const st = this.stepInfo(room);
    if (!st || st.k !== 'vote') return this._err('NOT_VOTE_PHASE', '现在不是投票环节');
    const ev = room.c._base.events.find((e) => e.id === target);
    if (!ev) return this._err('BAD_TARGET', '没有这个环节，请从可选列表里选');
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
    const pending = online.filter((s) => !s.vote).length;
    if (pending > 0) return false;
    this._enterStep(room, room.step + 1);
    return true;
  }

  _enterStep(room, step) {
    room.step = step;
    const st = this.stepInfo(room);
    if (st.k === 'narrate' || st.k === 'deal') {
      this._addLog(room, '法官', st.text, true);
    } else if (st.k === 'speak') {
      const r = room.roles[st.seat];
      this._addLog(room, r.name + '（' + r.title + '）', st.text, false);
    } else if (st.k === 'vote') {
      this._addLog(room, '法官', '投票开始。', true);
    } else if (st.k === 'reveal') {
      this._addLog(room, '法官', '揭晓。', true);
      const truthEv = room.c._base.events.find((e) => e.id === room.c.incident.event) || { label: room.c.incident.event };
      this._addLog(room, '真相', truthEv.label + ' +' + room.c.incident.extraMs + 'ms —— ' + room.c.truth.why, false);
    }
    this._persist(room);
    this._broadcast(room);
  }

  /* ---------- 运维 ---------- */
  sweep() {
    const t = this.now();
    let removed = 0;
    for (const [code, room] of this.rooms) {
      const idle = t - room.updatedAt;
      const noOnline = !room.seats.some((s) => s.connected);
      if (idle > 6 * 3600 * 1000 || (noOnline && idle > 15 * 60 * 1000)) {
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
