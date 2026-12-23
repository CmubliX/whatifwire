/**
 * WhatIfWire · 第 1 层：确定性离散事件引擎
 * ---------------------------------------------------------------
 * 设计约束：
 *   1. 零依赖、零随机。相同输入永远得到相同输出（含指纹）。
 *   2. 事件图是一个 DAG；每个事件的开始时间 = 所有依赖的最晚结束时间。
 *   3. 分叉 = 给某个事件注入额外时长，重算下游全部事件（关键路径传导）。
 *   4. 纯函数：simulate() 不修改任何输入，可安全用于"假设推演"。
 *
 * 这正是计网里"一次请求的时序"的抽象：DNS → TCP → TLS → HTTP。
 */

/** 拓扑排序（Kahn）。同层按剧本中的原始顺序出队，保证确定性。 */
export function topoSort(events) {
  const byId = new Map(events.map((e) => [e.id, e]));
  const indeg = new Map(events.map((e) => [e.id, 0]));
  const out = new Map(events.map((e) => [e.id, []]));

  for (const e of events) {
    for (const d of e.deps || []) {
      if (!byId.has(d)) throw new Error(`未知依赖 "${d}"（来自事件 ${e.id}）`);
      indeg.set(e.id, indeg.get(e.id) + 1);
      out.get(d).push(e.id);
    }
  }

  const queue = events.filter((e) => indeg.get(e.id) === 0).map((e) => e.id);
  const order = [];
  while (queue.length) {
    const id = queue.shift();
    order.push(id);
    for (const next of out.get(id)) {
      const left = indeg.get(next) - 1;
      indeg.set(next, left);
      if (left === 0) queue.push(next);
    }
  }
  if (order.length !== events.length) throw new Error('依赖图存在环，无法排程');
  return order;
}

/** 确定性指纹（FNV-1a 变体），用于向用户证明"同一实验可逐位重放"。 */
export function fingerprint(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return `0x${h.toString(16).padStart(8, '0')}`;
}

/**
 * 运行一次模拟。
 * @param {{id:string, name:string, events:Array}} scenario 剧本
 * @param {Record<string, number>} overrides { 事件id: 额外注入的毫秒数 }
 * @returns {{events:Array, totalMs:number, criticalPath:string[], fingerprint:string, interventions:Array}}
 */
export function simulate(scenario, overrides = {}) {
  const order = topoSort(scenario.events);
  const byId = new Map(scenario.events.map((e) => [e.id, e]));
  const scheduled = new Map();

  for (const id of order) {
    const e = byId.get(id);
    const deps = e.deps || [];
    // 核心公式：开始 = 所有依赖的最晚结束；无依赖则从 0 开始
    const start = deps.length ? Math.max(...deps.map((d) => scheduled.get(d).end)) : 0;
    const extra = overrides[id] || 0;
    const duration = e.duration + extra;
    scheduled.set(id, {
      id,
      label: e.label,
      layer: e.layer,
      detail: e.detail || '',
      deps: deps.slice(),
      start,
      duration,
      baseDuration: e.duration,
      extra,
      end: start + duration,
    });
  }

  const events = order.map((id) => scheduled.get(id));
  // 端到端时间只看终点事件(sink)，不是所有事件的最大结束时间。
  // 否则一个跑得比首屏还晚的旁路事件会污染结果——这是关键的正确性细节。
  const sinkId = scenario.sink || order[order.length - 1];
  const totalMs = scheduled.get(sinkId).end;

  // 关键路径：从终点事件反向追踪"结束最晚"的依赖
  const criticalPath = [];
  let cursor = scheduled.get(sinkId);
  while (cursor) {
    criticalPath.unshift(cursor.id);
    const deps = cursor.deps;
    if (!deps.length) break;
    cursor = deps
      .map((d) => scheduled.get(d))
      .reduce((a, b) => (b.end >= a.end ? b : a));
  }

  const interventions = Object.entries(overrides)
    .filter(([, ms]) => ms > 0)
    .map(([id, ms]) => ({ id, extraMs: ms }));

  const signature = `${scenario.id}|${order.map((id) => `${id}:${scheduled.get(id).end}`).join(',')}`;
  return { events, totalMs, criticalPath, fingerprint: fingerprint(signature), interventions };
}

/** 对比基线与反事实，产出"传导链"——第 3 层 AI 教练的结构化证据。 */
export function compare(baseline, fork) {
  const baseById = new Map(baseline.events.map((e) => [e.id, e]));
  const shifted = fork.events
    .filter((e) => e.end !== baseById.get(e.id).end)
    .map((e) => ({
      id: e.id,
      label: e.label,
      baselineEnd: baseById.get(e.id).end,
      forkEnd: e.end,
      deltaMs: e.end - baseById.get(e.id).end,
    }));
  return {
    endToEndDeltaMs: fork.totalMs - baseline.totalMs,
    shifted,
    baselineTotal: baseline.totalMs,
    forkTotal: fork.totalMs,
    forkOnCriticalPath: fork.interventions.every((i) => fork.criticalPath.includes(i.id)),
  };
}
