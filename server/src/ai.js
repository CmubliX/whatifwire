/**
 * AI 代理（可选）：把模型 Key 留在服务端，浏览器不再直连模型接口。
 * 没有配置 WW_AI_KEY 时返回 503，并给出清晰提示；其余功能不受影响。
 */

const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;

export function readAiConfig(env = process.env) {
  return {
    base: (env.WW_AI_BASE || 'https://api.openai.com/v1').replace(/\/+$/, ''),
    key: env.WW_AI_KEY || '',
    model: env.WW_AI_MODEL || 'gpt-4o-mini',
    visionModel: env.WW_AI_VISION_MODEL || env.WW_AI_MODEL || 'gpt-4o-mini',
    dailyLimit: Math.max(1, Number(env.WW_AI_DAILY_LIMIT) || 100),
    timeoutMs: Math.max(5000, Number(env.WW_AI_TIMEOUT_MS) || 45000),
  };
}

export function aiStatus(ai) {
  return { configured: !!ai.key, model: ai.key ? ai.model : null, base: ai.key ? ai.base : null, dailyLimit: ai.dailyLimit };
}

async function callModel(ai, { messages, model, maxTokens = 700, temperature = 0.3 }) {
  if (!ai.key) {
    return {
      status: 503,
      body: {
        ok: false, error: 'AI_NOT_CONFIGURED',
        message: '服务端未配置模型接口。启动前设置环境变量 WW_AI_KEY（可选 WW_AI_BASE / WW_AI_MODEL / WW_AI_VISION_MODEL）再重启。',
      },
    };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ai.timeoutMs);
  try {
    const r = await fetch(ai.base + '/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + ai.key },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature }),
      signal: ctrl.signal,
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* 上游返回非 JSON */ }
    if (!r.ok) {
      const detail = (data && data.error && data.error.message) ? data.error.message : text;
      return {
        status: 502,
        body: { ok: false, error: 'AI_UPSTREAM', message: '模型接口返回 ' + r.status + '：' + String(detail).slice(0, 240) },
      };
    }
    const choice = data && data.choices && data.choices[0];
    const content = choice && choice.message ? choice.message.content : '';
    return {
      status: 200,
      body: {
        ok: true,
        content: typeof content === 'string' ? content : JSON.stringify(content || ''),
        model: (data && data.model) || model,
        usage: (data && data.usage) || null,
      },
    };
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
    return {
      status: aborted ? 504 : 502,
      body: { ok: false, error: aborted ? 'AI_TIMEOUT' : 'AI_FETCH_FAILED', message: aborted ? '模型接口超时' : '访问模型接口失败：' + String(e && e.message).slice(0, 160) },
    };
  } finally {
    clearTimeout(timer);
  }
}

function cleanMessages(list) {
  if (!Array.isArray(list) || !list.length) return { error: 'messages 必须是非空数组' };
  if (list.length > 30) return { error: 'messages 最多 30 条' };
  let total = 0;
  const out = [];
  for (const m of list) {
    if (!m || ['system', 'user', 'assistant'].indexOf(m.role) < 0) return { error: '消息角色只能是 system / user / assistant' };
    if (typeof m.content !== 'string') return { error: '消息内容必须是字符串' };
    const content = m.content.slice(0, 4000);
    total += content.length;
    if (total > 16000) return { error: '上下文过长（上限约 16000 字）' };
    out.push({ role: m.role, content });
  }
  return { messages: out };
}

/** POST /api/v1/ai/explain —— AI 助手 / 教练代理 */
export async function explain({ ai, db, sid, body }) {
  const cleaned = cleanMessages(body && body.messages);
  if (cleaned.error) return { status: 400, body: { ok: false, error: 'BAD_MESSAGES', message: cleaned.error } };
  const messages = [];
  if (!cleaned.messages.some((m) => m.role === 'system')) {
    messages.push({
      role: 'system',
      content: '你是「断线侦探社 · 学习地图」里的计算机网络助教。回答要短、准、贴着学生的水平；涉及网络时序时，先指出事件在不在关键路径上，再解释因果。不要编造实验数据。',
    });
  }
  messages.push(...cleaned.messages);
  const r = await callModel(ai, { messages, model: ai.model, maxTokens: 600 });
  db.recordAi(sid, 'explain', r.status === 200, (r.body.usage && r.body.usage.total_tokens) || 0);
  return r;
}

/** POST /api/v1/ai/grade —— 拍照批改代理：图片只在内存中转发，不落盘 */
export async function grade({ ai, db, sid, body }) {
  const b = body || {};
  const image = typeof b.image === 'string' ? b.image : '';
  const m = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(image);
  if (!m) return { status: 400, body: { ok: false, error: 'BAD_IMAGE', message: '需要 data:image/png|jpeg|webp;base64,… 格式的图片' } };
  const bytes = Math.floor(m[2].length * 0.75);
  if (bytes > MAX_IMAGE_BYTES) return { status: 413, body: { ok: false, error: 'IMAGE_TOO_LARGE', message: '图片压缩后仍超过 1.5MB，请重新拍或降低分辨率' } };
  const answer = typeof b.answer === 'string' ? b.answer.slice(0, 4000) : '';
  const reference = typeof b.reference === 'string' ? b.reference.slice(0, 6000) : '';
  const rubric = Array.isArray(b.rubric) ? b.rubric.filter((x) => typeof x === 'string').slice(0, 12).map((x) => x.slice(0, 300)) : [];
  if (!answer && !image) return { status: 400, body: { ok: false, error: 'EMPTY_SUBMISSION', message: '没有可批改的内容' } };

  const sys = '你是一名严谨但友善的计算机网络阅卷老师。只返回一个 JSON 对象，不要任何 markdown 代码块或额外解释。格式：' +
    '{"score":0到100的整数,"grade":"A|B|C|D","summary":"一句话总评","hit":["答到的点"],"miss":["缺失或写错的点"],"fix":["具体怎么改"],"next":"下一步建议"}。' +
    '按评分要点给分：图片是学生的手写作答，可能拍糊或倾斜，尽力识别；确实看不清的写进 miss，不要编造内容。';
  const text = [
    b.title ? '题目：' + String(b.title).slice(0, 300) : '',
    reference ? '参考答案：\n' + reference : '',
    rubric.length ? '评分要点：\n' + rubric.map((x, i) => (i + 1) + '. ' + x).join('\n') : '',
    answer ? '学生文字补充：\n' + answer : '',
    '请对照参考答案与评分要点，批改图片中的作答。',
  ].filter(Boolean).join('\n\n');

  const messages = [
    { role: 'system', content: sys },
    { role: 'user', content: [
      { type: 'text', text },
      { type: 'image_url', image_url: { url: image } },
    ] },
  ];
  const r = await callModel(ai, { messages, model: ai.visionModel, maxTokens: 900, temperature: 0.2 });
  db.recordAi(sid, 'grade', r.status === 200, (r.body.usage && r.body.usage.total_tokens) || 0);
  if (r.status !== 200) return r;
  let parsed = null;
  const raw = r.body.content || '';
  try {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) parsed = JSON.parse(cleaned.slice(start, end + 1));
  } catch { parsed = null; }
  if (parsed && typeof parsed.score !== 'number') parsed = null;
  return { status: 200, body: { ok: true, raw, parsed, model: r.body.model, usage: r.body.usage } };
}

export { callModel };
