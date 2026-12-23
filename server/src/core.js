/**
 * 服务端的案件层：使用与前端完全同源的引擎（../../src/engine.js）做规范化、推演校验与计分。
 * 内置案件与角色由 scripts/sync-builtin.mjs 从 detective/index.html 生成，避免两处手抄数据分叉。
 */
import fs from 'node:fs';
import { simulate } from '../../src/engine.js';

const dataUrl = new URL('./builtin.generated.json', import.meta.url);
const GENERATED = JSON.parse(fs.readFileSync(dataUrl, 'utf8'));

export const BUILTIN = GENERATED.cases;
export const ROLE_PRESETS = GENERATED.rolePresets;

const endOf = (sim, id) => {
  const e = sim.events.find((x) => x.id === id);
  return e ? e.end : null;
};

/** 与单机版同名函数保持一致的「最小剧本 → 可玩案件」补全 */
export function normalizeCase(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('剧本必须是一个 JSON 对象');
  const c = JSON.parse(JSON.stringify(raw));
  c.id = String(c.id || 'case-unknown');
  if (!c.title) c.title = '未命名卷宗';
  if (!c.no) c.no = 'WW-' + c.id.replace(/[^a-z0-9]/gi, '').slice(-4).toUpperCase().padStart(4, '0');
  if (!c.difficulty) c.difficulty = 2;
  if (!Array.isArray(c.events) || !c.events.length) throw new Error('缺少 events 数组');
  if (c.events.length > 80) throw new Error('事件数超过上限（80）');
  const seen = new Set();
  c.events.forEach((e, i) => {
    if (!e.id) throw new Error('第 ' + (i + 1) + ' 个事件缺少 id');
    if (seen.has(e.id)) throw new Error('事件 id 重复：' + e.id);
    seen.add(e.id);
    if (typeof e.duration !== 'number' || !Number.isFinite(e.duration)) throw new Error('事件「' + e.id + '」的 duration 必须是数字');
    if (e.duration < 0 || e.duration > 1e6) throw new Error('事件「' + e.id + '」的 duration 超出范围');
  });
  if (!c.sink) c.sink = c.events[c.events.length - 1].id;
  const inc = c.incident;
  if (!inc || !inc.event) throw new Error('缺少 incident.event（本案真相：谁被加了多少毫秒）');
  if (typeof inc.extraMs !== 'number' || !(inc.extraMs > 0)) throw new Error('incident.extraMs 必须是不小于 1 的数字');
  if (!seen.has(c.sink)) throw new Error('sink「' + c.sink + '」不在 events 里');
  if (!seen.has(inc.event)) throw new Error('incident.event「' + inc.event + '」不在 events 里');

  const base = simulate({ id: c.id + '#base', events: c.events, sink: c.sink });
  const override = {};
  override[inc.event] = inc.extraMs;
  const obs = simulate({ id: c.id + '#scene', events: c.events, sink: c.sink }, override);
  c._base = base;
  c._obs = obs;

  const sinkEv = base.events.find((e) => e.id === c.sink);
  const incEv = base.events.find((e) => e.id === inc.event);
  const obsDelta = obs.totalMs - base.totalMs;
  const onCrit = base.criticalPath.indexOf(inc.event) >= 0;

  c._shifted = obs.events
    .map((e) => {
      const b = endOf(base, e.id);
      return { id: e.id, label: e.label, base: b, obs: e.end, d: e.end - b };
    })
    .filter((s) => s.d !== 0);

  if (!c.symptom) {
    c.symptom = '用户反馈：' + sinkEv.label + ' 从基准的 ' + base.totalMs + 'ms 变成了 ' + obs.totalMs + 'ms。';
  }
  if (!c.brief) {
    c.brief = '基准（SOP）时间线：' + base.totalMs + 'ms，关键路径 ' + base.criticalPath.length + ' 个事件。\n现场时间线：' + obs.totalMs + 'ms，有 ' + c._shifted.length + ' 个事件的结束时间与基准不同。';
  }
  if (!Array.isArray(c.clues)) c.clues = [];
  c.truth = c.truth || {};
  if (!c.truth.why) {
    c.truth.why = incEv.label + ' 被额外加了 ' + inc.extraMs + 'ms。' + (onCrit
      ? '它位于关键路径上，下游 ' + c._shifted.length + ' 个事件被整体后移。'
      : '它不在关键路径上，' + sinkEv.label + ' 仍然是 ' + obs.totalMs + 'ms，一分未动。');
  }
  c.truth.culprit = inc.event;
  if (!c.field || !Array.isArray(c.field.options) || !c.field.options.length) {
    const ans = obsDelta === 0 ? 2 : obsDelta === inc.extraMs ? 0 : 1;
    c.field = {
      q: '现场里用户感知的「' + sinkEv.label + '」被拖慢了多少？',
      options: ['是，整段延迟全额传导过去了', '是，但只有一部分传导过去', '否，它完全没受影响'],
      answer: ans,
    };
  }
  if (!c.tags) c.tags = [];
  return c;
}

const caseCache = new Map();
export function allCaseDefs() {
  return BUILTIN;
}
export function caseById(id) {
  const def = BUILTIN.find((c) => c.id === id);
  if (!def) return null;
  if (!caseCache.has(id)) caseCache.set(id, normalizeCase(def));
  return caseCache.get(id);
}
export function listCaseMeta() {
  return BUILTIN.map((c) => ({
    id: c.id,
    no: c.no,
    title: c.title,
    difficulty: c.difficulty,
    tags: c.tags || [],
    symptom: c.symptom,
    eventCount: c.events.length,
  }));
}

function autoRoles(c) {
  const defs = [
    ['dns', '老周', 'DNS 值班'],
    ['tcp', '阿May', '传输层'],
    ['tls', '小陈', '安全 · 证书'],
    ['http', '老K', '服务端'],
    ['render', '小林', '前端工程师'],
  ];
  const shifted = c._shifted;
  const roles = [];
  defs.forEach((d) => {
    const mine = c._obs.events.filter((e) => e.layer === d[0]);
    if (!mine.length) return;
    const hand = '我这层的数据：' + mine.map((e) => e.label + ' ' + e.end + 'ms（基准 ' + endOf(c._base, e.id) + 'ms）').join('；') + '。';
    const myShift = shifted.filter((s) => {
      const e = c._base.events.find((x) => x.id === s.id);
      return e && e.layer === d[0];
    });
    roles.push({
      id: 'auto-' + d[0],
      name: d[1],
      title: d[2],
      layer: d[0],
      hand,
      line: myShift.length
        ? '我这段确实偏了 ' + Math.abs(myShift[0].d) + 'ms，但下游也跟着一起晚了——不一定是我。'
        : '我这层的数据和基准一模一样，问题不在这段。',
      stance: myShift.length
        ? myShift.slice().sort((a, b) => a.base - b.base)[0].id
        : (shifted[0] || { id: c.incident.event }).id,
    });
  });
  roles.push({
    id: 'auto-ops',
    name: '小何',
    title: '监控值班',
    layer: 'other',
    hand: '各组件自身指标全绿；端到端 ' + c._base.totalMs + 'ms → ' + c._obs.totalMs + 'ms。',
    line: '每个组件自己都绿，只有端到端变了——说明延迟是在链路上被传过去的，不是谁坏了。',
    stance: (shifted[0] || { id: c.incident.event }).id,
  });
  while (roles.length < 4) {
    roles.push({
      id: 'auto-cs' + roles.length,
      name: '小满',
      title: '客服',
      layer: 'other',
      hand: '用户口供：' + String(c.symptom).split('\n')[0].slice(0, 44),
      line: '用户只说慢了，没说慢在哪一步。',
      stance: c.incident.event,
    });
  }
  return roles.slice(0, 7);
}

/** 取某案件的 6 个圆桌角色（含座位号与座位数） */
export function rolesFor(c) {
  const src = ROLE_PRESETS[c.id] ? ROLE_PRESETS[c.id] : autoRoles(c);
  return src.map((r, i) => Object.assign({ layer: 'other' }, r, { seat: i }));
}

/** 推首屏耗时之外的公开案件信息（不含手牌、台词、incident 细节） */
export function publicCase(c, roles) {
  return {
    id: c.id,
    no: c.no,
    title: c.title,
    difficulty: c.difficulty,
    tags: c.tags || [],
    symptom: c.symptom,
    brief: c.brief,
    baseMs: c._base.totalMs,
    obsMs: c._obs.totalMs,
    seatCount: roles.length,
    seats: roles.map((r) => ({ seat: r.seat, roleName: r.name, roleTitle: r.title, layer: r.layer || 'other' })),
  };
}

/* ---------- 服务端权威复算：假设校验 ---------- */
export function verifyHypothesis(c, eventId, deltaRaw) {
  const ev = c._base.events.find((e) => e.id === eventId);
  if (!ev) return { error: 'HYPOTHESIS_UNKNOWN_EVENT', message: '事件「' + eventId + '」不在本案时间线里' };
  const delta = Number(deltaRaw);
  if (!Number.isFinite(delta) || delta < 0 || delta > 1e5) {
    return { error: 'HYPOTHESIS_BAD_DELTA', message: '毫秒数必须是 0 ~ 100000 之间的数字' };
  }
  const override = {};
  override[eventId] = delta;
  const cand = simulate({ id: c.id + '#cand', events: c.events, sink: c.sink }, override);
  const obsEnd = new Map(c._obs.events.map((e) => [e.id, e.end]));
  const residual = [];
  for (const e of cand.events) {
    const o = obsEnd.get(e.id);
    if (o !== e.end) residual.push({ id: e.id, label: e.label, obsEnd: o, candEnd: e.end, d: e.end - o });
  }
  return {
    exact: residual.length === 0,
    residual,
    candidateTotalMs: cand.totalMs,
    observedTotalMs: c._obs.totalMs,
    fingerprint: cand.fingerprint,
  };
}

/* ---------- 服务端权威复算：结案计分 ---------- */
export function scoreAttempt(c, sub, serverAttempts) {
  const inc = c.incident;
  const picked = typeof sub.picked === 'string' ? sub.picked : '';
  const delta = Number(sub.delta);
  const fieldPick = Number(sub.fieldPick);
  const attempts = Math.max(1, Math.min(999, Math.floor(Number(serverAttempts || sub.attempts) || 1)));
  const clues = Math.max(0, Math.min(99, Math.floor(Number(sub.clues) || 0)));
  const culpritOk = picked === inc.event;
  const deltaOk = Number.isFinite(delta) && Math.abs(delta - inc.extraMs) <= Math.max(15, inc.extraMs * 0.08);
  const fieldOk = fieldPick === c.field.answer;
  const rawScore = (culpritOk ? 55 : 0) + (deltaOk ? 25 : 0) + (fieldOk ? 20 : 0);
  const penalty = Math.max(0, attempts - 1) * 5 + clues * 4;
  const score = Math.max(0, Math.min(100, rawScore - penalty));
  const grade = score >= 90 ? 'S' : score >= 75 ? 'A' : score >= 60 ? 'B' : 'C';
  const truthEv = c._base.events.find((e) => e.id === inc.event);
  return { culpritOk, deltaOk, fieldOk, score, grade, attempts, clues, truthLabel: truthEv ? truthEv.label : inc.event };
}

/** 以「相对基准的残差」判断「有没有残差」——用于求「完全吻合」时的解释 */
export function incidentSummary(c) {
  return {
    culprit: c.incident.event,
    extraMs: c.incident.extraMs,
    label: (c._base.events.find((e) => e.id === c.incident.event) || {}).label || c.incident.event,
    baseMs: c._base.totalMs,
    obsMs: c._obs.totalMs,
    shiftedCount: c._shifted.length,
  };
}
