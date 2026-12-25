/**
 * 存储层：使用 Node 22 内置的 node:sqlite（无需任何第三方依赖）。
 * 一张 SQLite 文件就能覆盖教学规模的全部状态；接口被包在对象里，日后换 Postgres 不改上层。
 */
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  sid        TEXT PRIMARY KEY,
  name       TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS progress (
  sid        TEXT PRIMARY KEY,
  data       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS case_sessions (
  sid        TEXT NOT NULL,
  case_id    TEXT NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  picked     TEXT,
  delta      REAL,
  field_pick INTEGER,
  clues      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (sid, case_id)
);
CREATE TABLE IF NOT EXISTS attempts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  sid         TEXT NOT NULL,
  case_id     TEXT NOT NULL,
  score       INTEGER NOT NULL,
  grade       TEXT NOT NULL,
  culprit_ok  INTEGER NOT NULL,
  delta_ok    INTEGER NOT NULL,
  field_ok    INTEGER NOT NULL,
  picked      TEXT,
  delta       REAL,
  attempts    INTEGER NOT NULL,
  clues       INTEGER NOT NULL,
  reason      TEXT,
  ts          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_attempts_case ON attempts(case_id, score DESC);
CREATE INDEX IF NOT EXISTS idx_attempts_sid ON attempts(sid, ts DESC);
CREATE TABLE IF NOT EXISTS rooms (
  code       TEXT PRIMARY KEY,
  case_id    TEXT NOT NULL,
  step       INTEGER NOT NULL,
  host_sid   TEXT NOT NULL,
  log        TEXT NOT NULL,
  bots       INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS room_players (
  code      TEXT NOT NULL,
  seat      INTEGER NOT NULL,
  sid       TEXT NOT NULL,
  name      TEXT NOT NULL,
  role_id   TEXT NOT NULL,
  vote      TEXT,
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (code, seat)
);
CREATE TABLE IF NOT EXISTS ai_usage (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  sid    TEXT,
  kind   TEXT NOT NULL,
  ok     INTEGER NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  ts     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_sid_ts ON ai_usage(sid, ts);
`;

export function openDb(file) {
  const db = new DatabaseSync(file);
  if (file !== ':memory:') {
    try { db.exec('PRAGMA journal_mode = WAL'); } catch { /* 忽略：某些文件系统不支持 WAL */ }
  }
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);
  // 旧库迁移：rooms 表补上机器人补位开关列（默认关闭）
  try {
    const cols = db.prepare('PRAGMA table_info(rooms)').all().map((r) => r.name);
    if (cols.length && cols.indexOf('bots') < 0) db.exec('ALTER TABLE rooms ADD COLUMN bots INTEGER NOT NULL DEFAULT 0');
  } catch { /* 忽略：旧版本 SQLite 不支持时按内存态处理 */ }

  const st = {
    userExists: db.prepare('SELECT sid, name FROM users WHERE sid = ?'),
    userInsert: db.prepare('INSERT INTO users (sid, name, created_at) VALUES (?, ?, ?)'),
    userRename: db.prepare('UPDATE users SET name = ? WHERE sid = ?'),
    progGet: db.prepare('SELECT data, updated_at FROM progress WHERE sid = ?'),
    progUpsert: db.prepare(
      'INSERT INTO progress (sid, data, updated_at) VALUES (?, ?, ?) ' +
      'ON CONFLICT(sid) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'
    ),
    sessGet: db.prepare('SELECT * FROM case_sessions WHERE sid = ? AND case_id = ?'),
    sessUpsert: db.prepare(
      'INSERT INTO case_sessions (sid, case_id, attempts, picked, delta, field_pick, clues, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(sid, case_id) DO UPDATE SET attempts = excluded.attempts, picked = excluded.picked, delta = excluded.delta, ' +
      'field_pick = excluded.field_pick, clues = excluded.clues, updated_at = excluded.updated_at'
    ),
    attemptInsert: db.prepare(
      'INSERT INTO attempts (sid, case_id, score, grade, culprit_ok, delta_ok, field_ok, picked, delta, attempts, clues, reason, ts) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    attemptById: db.prepare('SELECT * FROM attempts WHERE id = ?'),
    attemptListSid: db.prepare('SELECT * FROM attempts WHERE sid = ? ORDER BY ts DESC, id DESC LIMIT ?'),
    attemptBestCase: db.prepare('SELECT score, grade, ts FROM attempts WHERE case_id = ? ORDER BY score DESC, ts ASC LIMIT 1'),
    aiInsert: db.prepare('INSERT INTO ai_usage (sid, kind, ok, tokens, ts) VALUES (?, ?, ?, ?, ?)'),
    aiCountSince: db.prepare('SELECT COUNT(*) AS n FROM ai_usage WHERE sid = ? AND kind = ? AND ts >= ?'),
    roomUpsert: db.prepare(
      'INSERT INTO rooms (code, case_id, step, host_sid, log, bots, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ' +
      'ON CONFLICT(code) DO UPDATE SET case_id = excluded.case_id, step = excluded.step, host_sid = excluded.host_sid, ' +
      'log = excluded.log, bots = excluded.bots, updated_at = excluded.updated_at'
    ),
    roomGet: db.prepare('SELECT * FROM rooms WHERE code = ?'),
    roomAll: db.prepare('SELECT * FROM rooms ORDER BY updated_at DESC'),
    roomExists: db.prepare('SELECT 1 AS x FROM rooms WHERE code = ?'),
    roomDel: db.prepare('DELETE FROM rooms WHERE code = ?'),
    rpDel: db.prepare('DELETE FROM room_players WHERE code = ?'),
    rpIns: db.prepare('INSERT INTO room_players (code, seat, sid, name, role_id, vote, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    rpByCode: db.prepare('SELECT * FROM room_players WHERE code = ? ORDER BY seat ASC'),
  };

  return {
    raw: db,
    ensureUser(sid, name) {
      const row = st.userExists.get(sid);
      if (!row) {
        st.userInsert.run(sid, name || null, Date.now());
        return { sid, name: name || null, created: true };
      }
      if (name) st.userRename.run(name, sid);
      return { sid, name: name || row.name, created: false };
    },
    getProgress(sid) {
      const row = st.progGet.get(sid);
      if (!row) return { progress: null, updatedAt: null };
      try { return { progress: JSON.parse(row.data), updatedAt: row.updated_at }; }
      catch { return { progress: null, updatedAt: row.updated_at }; }
    },
    saveProgress(sid, progress) {
      const now = Date.now();
      st.progUpsert.run(sid, JSON.stringify(progress), now);
      return now;
    },
    getCaseSession(sid, caseId) {
      return st.sessGet.get(sid, caseId) || null;
    },
    bumpCaseSession(sid, caseId, patch) {
      const cur = st.sessGet.get(sid, caseId) || { attempts: 0, picked: null, delta: null, field_pick: null, clues: 0 };
      const next = {
        attempts: cur.attempts,
        picked: cur.picked,
        delta: cur.delta,
        field_pick: cur.field_pick,
        clues: cur.clues,
        ...patch,
      };
      st.sessUpsert.run(sid, caseId, next.attempts, next.picked, next.delta, next.field_pick, next.clues, Date.now());
      return next;
    },
    insertAttempt(a) {
      const info = st.attemptInsert.run(
        a.sid, a.caseId, a.score, a.grade, a.culpritOk ? 1 : 0, a.deltaOk ? 1 : 0, a.fieldOk ? 1 : 0,
        a.picked, a.delta, a.attempts, a.clues, a.reason || '', a.ts || Date.now()
      );
      return st.attemptById.get(info.lastInsertRowid);
    },
    listAttemptsBySid(sid, limit = 50) {
      return st.attemptListSid.all(sid, Math.max(1, Math.min(200, limit)));
    },
    bestForCase(caseId) {
      return st.attemptBestCase.get(caseId) || null;
    },
    recordAi(sid, kind, ok, tokens) {
      st.aiInsert.run(sid || null, kind, ok ? 1 : 0, tokens || 0, Date.now());
    },
    aiCountToday(sid, kind) {
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const row = st.aiCountSince.get(sid, kind, dayStart.getTime());
      return row ? row.n : 0;
    },
    saveRoom(room) {
      const now = Date.now();
      st.roomUpsert.run(room.code, room.caseId, room.step, room.hostSid, JSON.stringify(room.log || []), room.bots ? 1 : 0, room.createdAt, now);
      st.rpDel.run(room.code);
      for (const s of room.seats) {
        st.rpIns.run(room.code, s.seat, s.sid, s.name, s.roleId, s.vote || null, s.joinedAt);
      }
    },
    deleteRoom(code) {
      st.rpDel.run(code);
      st.roomDel.run(code);
    },
    hasRoom(code) {
      return !!st.roomExists.get(code);
    },
    loadRooms() {
      const rooms = st.roomAll.all();
      return rooms.map((r) => ({
        code: r.code,
        caseId: r.case_id,
        step: r.step,
        hostSid: r.host_sid,
        bots: !!r.bots,
        log: JSON.parse(r.log || '[]'),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        seats: st.rpByCode.all(r.code).map((s) => ({
          code: r.code, seat: s.seat, sid: s.sid, name: s.name, roleId: s.role_id, vote: s.vote, joinedAt: s.joined_at,
        })),
      }));
    },
  };
}
