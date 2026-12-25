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
    botTimeoutMs: Math.max(200, Number(env.WW_AI_BOT_TIMEOUT_MS) || 6000),
    asrModel: env.WW_AI_ASR_MODEL || 'gpt-4o-mini-transcribe',
  };
}

export function aiStatus(ai) {
  return { configured: !!ai.key, model: ai.key ? ai.model : null, asrModel: ai.key ? (ai.asrModel || null) : null, base: ai.key ? ai.base : null, dailyLimit: ai.dailyLimit };
}

async function callModel(ai, { messages, model, maxTokens = 700, temperature = 0.3, timeoutMs }) {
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
  const timer = setTimeout(() => ctrl.abort(), Number(timeoutMs) > 0 ? Number(timeoutMs) : ai.timeoutMs);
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

const MAX_AUDIO_BYTES = 2 * 1024 * 1024;

/** POST /api/v1/ai/transcribe —— 玩家自由发言的语音转写代理（音频只在内存里转发，不落盘） */
export async function transcribe({ ai, db, sid, body }) {
  const b = body || {};
  const dataUrl = typeof b.audio === 'string' ? b.audio : '';
  const m = /^data:(audio\/[a-z0-9.+-]+)(?:;[a-z0-9=._-]+)*;base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl);
  if (!m) return { status: 400, body: { ok: false, error: 'BAD_AUDIO', message: '需要 data:audio/webm;base64,… 格式的音频' } };
  const mime = m[1].toLowerCase();
  let buf;
  try { buf = Buffer.from(m[2], 'base64'); } catch { buf = null; }
  if (!buf || !buf.length) return { status: 400, body: { ok: false, error: 'EMPTY_AUDIO', message: '音频是空的' } };
  if (buf.length > MAX_AUDIO_BYTES) return { status: 413, body: { ok: false, error: 'AUDIO_TOO_LARGE', message: '录音太长或太大（上限 2MB，约 20 秒）' } };
  if (!ai.key) {
    return {
      status: 503,
      body: {
        ok: false, error: 'AI_NOT_CONFIGURED',
        message: '服务端未配置语音转写（设置 WW_AI_KEY，可选 WW_AI_ASR_MODEL）再重启；也可以先手动输入文字发言。',
      },
    };
  }
  const ext = /webm/.test(mime) ? 'webm' : /mp4|m4a/.test(mime) ? 'mp4' : /mpeg|mp3/.test(mime) ? 'mp3' : /ogg/.test(mime) ? 'ogg' : /wav/.test(mime) ? 'wav' : 'webm';
  const model = b.model && typeof b.model === 'string' && b.model.length < 60 ? b.model : (ai.asrModel || 'gpt-4o-mini-transcribe');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(ai.timeoutMs) > 0 ? Number(ai.timeoutMs) : ai.timeoutMs);
  try {
    const form = new FormData();
    form.append('file', new Blob([buf], { type: mime }), 'voice.' + ext);
    form.append('model', model);
    form.append('language', 'zh');
    form.append('response_format', 'json');
    const r = await fetch(ai.base + '/audio/transcriptions', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + ai.key },
      body: form,
      signal: ctrl.signal,
    });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { /* 上游返回非 JSON */ }
    if (!r.ok) {
      const detail = (data && data.error && data.error.message) ? data.error.message : txt;
      db.recordAi(sid, 'transcribe', false, 0);
      return { status: 502, body: { ok: false, error: 'AI_UPSTREAM', message: '语音识别返回 ' + r.status + '：' + String(detail).slice(0, 200) } };
    }
    const text = String((data && data.text) || '').trim();
    if (!text) {
      db.recordAi(sid, 'transcribe', false, 0);
      return { status: 200, body: { ok: false, error: 'ASR_EMPTY', message: '没听清这一句，再说一次，或直接输入文字。' } };
    }
    db.recordAi(sid, 'transcribe', true, 0);
    return { status: 200, body: { ok: true, text: text.slice(0, 300), model: (data && data.model) || model } };
  } catch (e) {
    const aborted = e && (e.name === 'AbortError' || e.code === 'ABORT_ERR');
    db.recordAi(sid, 'transcribe', false, 0);
    return { status: aborted ? 504 : 502, body: { ok: false, error: aborted ? 'AI_TIMEOUT' : 'AI_FETCH_FAILED', message: aborted ? '语音识别超时，再试一次或直接输入文字。' : '访问语音识别接口失败：' + String(e && e.message).slice(0, 160) } };
  } finally {
    clearTimeout(timer);
  }
}

export { callModel };

/* ---------- B 档：空席机器人补位发言 ---------- */

const BOT_MAX_CHARS = 45;
const BOT_BANNED = /真相|凶手|幕后|就是它|一定是|肯定是|绝对是|正确答案/;
const BOT_PREFIX = /^(?:结果|结论|答案|台词|发言|旁白)\s*[:：]\s*/;

/**
 * 构造机器人发言的提示词。只接收「公开案情 + 自己手牌 + 前面已公开的发言」，
 * 真凶、额外毫秒、他人手牌在函数签名层面就进不来。
 */
export function botMessages({ caseInfo, role, priorLines }) {
  const horror = caseInfo && caseInfo.kind === 'horror';
  const sys = [
    '你在多人推理桌游《断线侦探社》的圆桌会议里扮演一名当事人，现在轮到你发言。',
    '只输出这一句台词本身，不要前缀、引号、Markdown、括号说明或解释。',
    '硬性要求：',
    '1. 只说一句话，中文口语，最多 45 个字，像围坐在桌边说话。',
    horror
      ? '2. 必须引用你手牌里的一个具体细节或数字（如 13 秒、43 码、602 室），不能只讲空话。'
      : '2. 必须引用你手牌里的至少一个具体数字（带 ms 或「毫秒」），不能只讲空话。',
    horror
      ? '3. 只能使用你的手牌和下方故事里的信息，不要编造其他细节，不要提毫秒、时间线、延迟。'
      : '3. 只能使用你的手牌和下方公开案情里的信息，不要编造其他组件的数据。',
    '4. 不要点名谁是幕后原因，不要下结论，不要替其他玩家做判断，不要复述真相。',
    '5. 可以表达你的困惑或对自己那一段的观察，但不要长篇推理，也不要连续提问。',
  ].join('\n');
  const prior = (priorLines || []).slice(-6).map((l) => '- ' + l.name + '：' + String(l.text || '').slice(0, 70));
  const publicInfo = horror
    ? ['【公开故事】', caseInfo.no + '「' + caseInfo.title + '」', String(caseInfo.story || caseInfo.symptom || '').slice(0, 900)]
    : ['【公开案情】', caseInfo.no + '「' + caseInfo.title + '」', String(caseInfo.symptom || '').slice(0, 300), '基准总耗时 ' + caseInfo.baseMs + 'ms，现场总耗时 ' + caseInfo.obsMs + 'ms。'];
  const user = [
    ...publicInfo,
    prior.length ? '\n【前面已经公开的发言】\n' + prior.join('\n') : '',
    '\n【你的角色与手牌（只有你自己知道）】',
    '你是「' + role.name + '」（' + role.title + '）。',
    '手牌：' + String(role.hand || '').slice(0, 400),
    horror
      ? '\n现在请说出你这一句台词（≤45 字，必须引用手牌里的一个细节或数字）：'
      : '\n现在请说出你这一句台词（≤45 字，必须引用手牌里的一个数字）：',
  ].filter(Boolean).join('\n');
  return [
    { role: 'system', content: sys },
    { role: 'user', content: user },
  ];
}

/** 校验并清理模型输出；不合规返回 null（调用方回退到预设台词） */
export function cleanBotLine(raw, role, opts) {
  let t = String(raw == null ? '' : raw).replace(/\r/g, '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
  t = t.replace(/^```[a-z]*\s*/i, '').replace(/```$/, '').trim();
  t = t.replace(/^[-*•]\s+/, '').replace(/^[0-9]+[.、)]\s*/, '');
  const name = String(role.name || '');
  const title = String(role.title || '');
  if (name || title) {
    const re = new RegExp('^(?:' + [name, title].filter(Boolean).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?:\\s*[（(][^）)]*[）)])?\\s*[:：]\\s*');
    t = t.replace(re, '');
  }
  t = t.replace(BOT_PREFIX, '').trim();
  t = t.replace(/^["'“‘「『]+/, '').replace(/["'”’」』]+$/, '').trim();
  if (!t) return null;
  if (BOT_BANNED.test(t)) return null;
  // 只保留到第一个完整句子，避免模型塞进第二句
  const firstStop = t.search(/[。！？!?]/);
  if (firstStop > 0) t = t.slice(0, firstStop + 1);
  if (t.length > BOT_MAX_CHARS) return null;
  if (opts && opts.kind === 'horror') return t;
  const nums = (String(role.hand || '').match(/\d{2,}/g) || []);
  if (!nums.length) return null;
  if (!nums.some((n) => t.includes(n))) return null;
  return t;
}

/** 让机器人根据自己手牌说一句；失败/超时/不合规都返回 ok:false，由房间回退预设台词 */
export async function botLine(ai, { caseInfo, role, priorLines, timeoutMs }) {
  if (!ai || !ai.key) return { ok: false, reason: 'NO_KEY' };
  const messages = botMessages({ caseInfo, role, priorLines });
  const r = await callModel(ai, {
    messages, model: ai.model,
    maxTokens: 90, temperature: 0.7,
    timeoutMs: Number(timeoutMs) > 0 ? Number(timeoutMs) : ai.botTimeoutMs,
  });
  if (r.status !== 200) return { ok: false, reason: (r.body && r.body.error) || 'UPSTREAM' };
  const text = cleanBotLine(r.body.content, role, caseInfo);
  if (!text) return { ok: false, reason: 'NONCOMPLIANT' };
  return { ok: true, text, model: r.body.model, usage: r.body.usage || null };
}

