// 本地开发用：托管 static/ 并模拟 rkllm3-server 的 HTTP 接口（行为参照 docs/API.md）。
// 用法：node tests/mock-server.cjs [port] [模型1,模型2]，然后访问 http://127.0.0.1:8000
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.argv[2] || process.env.PORT || 8000);
const ROOT = path.join(__dirname, '../static');
// MOCK_MODELS=a,b 模拟 --params-file 多模型加载（此时 model 字段必填）
const MODELS = (process.argv[3] || process.env.MOCK_MODELS || process.env.MOCK_MODEL || 'Qwen3.5-4B').split(',').map(x => x.trim()).filter(Boolean);
const MODEL = MODELS[0];
const N_SESSION = Number(process.env.MOCK_SLOTS || 2);
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };

const slots = Array.from({ length: N_SESSION }, () => ({ state: 'idle', lora: [{ name: 'lora0_pattern0', scale: 0 }, { name: 'lora1_pattern0', scale: 0 }], stream: null }));
const savedCaches = new Map(); // path -> { progress }：interrupt 保存时记录已生成位置

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}
function fail(res, status, message, type = 'invalid_request_error') {
  json(res, status, { error: { code: status, message, type } });
}
function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve(null); } });
  });
}
function slotOf(id, res) {
  const n = Number(id);
  if (!Number.isInteger(n) || n < 0 || n >= slots.length) { fail(res, 400, `Invalid slot id: ${id}`); return null; }
  return slots[n];
}
function lastUserText(messages) {
  const content = [...(messages || [])].reverse().find(m => m.role === 'user')?.content;
  if (typeof content === 'string') return content;
  return (content || []).filter(p => p.type === 'text').map(p => p.text).join(' ');
}
function mediaKinds(messages) {
  const kinds = new Set();
  for (const m of messages || []) if (Array.isArray(m.content)) for (const p of m.content) if (p.type !== 'text') kinds.add(p.type);
  return [...kinds];
}

function chat(req, res, body) {
  const id = body.id_slot ?? 0;
  const slot = slotOf(id, res);
  if (!slot) return;
  if (body.save_kvcache_path && body.load_kvcache_path) return fail(res, 400, "'save_kvcache_path' and 'load_kvcache_path' cannot both be set in the same request");
  if (body.load_kvcache_path && !savedCaches.has(body.load_kvcache_path)) return fail(res, 400, `file for 'load_kvcache_path' does not exist: ${body.load_kvcache_path}`);
  if (!Array.isArray(body.messages) || !body.messages.length) return fail(res, 400, "'messages' is required");
  if (MODELS.length > 1 && !MODELS.includes(body.model)) return fail(res, 400, `model '${body.model ?? ''}' not found`);
  const model = MODELS.includes(body.model) ? body.model : MODEL;
  if (slot.state !== 'idle') return fail(res, 400, 'Slot is busy');

  const thinking = body.chat_template_kwargs?.enable_thinking !== false;
  const question = lastUserText(body.messages).slice(0, 60);
  const media = mediaKinds(body.messages);
  const answer = `这是 ${model} 的模拟回答（Slot ${id}，${body.messages.length} 条消息${media.length ? '，媒体：' + media.join('/') : ''}）。\n\n你问的是：**${question || '（无文本）'}**\n\n\`\`\`python\nprint("hello rkllm3")\n\`\`\`\n\n参数：temperature=${body.temperature ?? '默认'}，n_predict=${body.n_predict ?? '默认'}。`;
  const think = thinking ? `<think>\n先理解问题：${question}\n再组织回答。\n</think>\n\n` : '';
  const limit = Number.isInteger(body.n_predict) && body.n_predict > 0 ? body.n_predict : Infinity;
  const tokens = [...(think + answer)].slice(0, limit === Infinity ? undefined : limit * 2);
  const finish = tokens.length < [...(think + answer)].length ? 'length' : 'stop';
  const promptTokens = JSON.stringify(body.messages).length >> 2;
  if (body.save_kvcache_path) savedCaches.set(body.save_kvcache_path, {});

  if (!body.stream) {
    const text = tokens.join('');
    return json(res, 200, {
      id: 'chatcmpl-mock', object: 'chat.completion', created: Date.now() / 1000 | 0, model,
      choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: text } }],
      usage: { prompt_tokens: promptTokens, completion_tokens: tokens.length, total_tokens: promptTokens + tokens.length }
    });
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  slot.state = 'processing';
  // 加载 interrupt 时保存的状态：从当时的位置继续生成
  let i = Math.min(savedCaches.get(body.load_kvcache_path)?.progress || 0, tokens.length), stopped = false;
  const send = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const finishStream = reason => {
    clearInterval(timer); slot.state = 'idle'; slot.stream = null;
    if (stopped) return;
    send({ choices: [{ index: 0, delta: {}, finish_reason: reason }], usage: { prompt_tokens: promptTokens, completion_tokens: i, total_tokens: promptTokens + i } });
    res.end('data: [DONE]\n\n');
  };
  const timer = setInterval(() => {
    if (slot.state === 'paused') return;
    if (i >= tokens.length) return finishStream(finish);
    const chunk = tokens.slice(i, i + 2).join(''); i += 2;
    send({ choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }] });
  }, 45);
  slot.stream = { interrupt: () => finishStream('stop'), progress: () => i };
  req.on('close', () => { if (slot.stream) { stopped = true; clearInterval(timer); slot.state = 'idle'; slot.stream = null; } });
}

async function api(req, res, url) {
  const p = url.pathname;
  if (p === '/health' && req.method === 'GET') return json(res, 200, { status: 'ok' });
  if (p === '/v1/models' && req.method === 'GET') return json(res, 200, { object: 'list', data: MODELS.map((id, k) => ({ id, object: 'model', created: 1735142223, owned_by: 'rknn', meta: { vocab_type: 2, n_vocab: 151936, n_ctx_train: 262144 >> k, n_embd: 2560 >> k, n_params: 4000000000 / (k + 1), size: 4300000000 / (k + 1) } })) });
  const body = await readBody(req);
  if (body === null) return fail(res, 400, 'Invalid JSON body');
  if (p === '/v1/chat/completions' && req.method === 'POST') return chat(req, res, body);
  if (p === '/v1/embeddings' && req.method === 'POST') {
    const inputs = Array.isArray(body.input) ? body.input : [body.input ?? ''];
    const embed = text => { const v = Array.from({ length: 64 }, (_, k) => Math.sin([...String(text)].reduce((s, c, j) => s + c.charCodeAt(0) * (j + 1) * (k + 1), 0) / 997)); const n = Math.hypot(...v); return v.map(x => x / n); };
    return json(res, 200, { object: 'list', model: body.model || MODEL, data: inputs.map((t, index) => ({ object: 'embedding', index, embedding: embed(t) })), usage: { prompt_tokens: 8, total_tokens: 8 } });
  }
  if ((p === '/lora-adapters' || p === '/api/toolkit/lora-query') && (req.method === 'GET' || p.startsWith('/api'))) {
    const slot = slotOf(body.id_slot ?? 0, res); if (!slot) return;
    return json(res, 200, slot.lora);
  }
  if (p === '/lora-adapters' && req.method === 'POST') {
    const slot = slotOf(body.id_slot ?? 0, res); if (!slot) return;
    for (const item of slot.lora) item.scale = body.lora?.find(x => x.name === item.name)?.scale ?? 0;
    return json(res, 200, { success: true });
  }
  const m = p.match(/^\/slots\/(\d+)\/(pause|resume|interrupt|kvcache\/save|kvcache\/load)$/);
  if (m && req.method === 'POST') {
    if (['pause', 'resume'].includes(m[2]) && slots.length < 2) return fail(res, 400, 'Pause/Resume requires --n-session >= 2');
    const slot = slotOf(m[1], res); if (!slot) return;
    const id = Number(m[1]);
    if (m[2] === 'pause') {
      if (slot.state === 'paused') return fail(res, 400, 'Slot is already paused');
      if (slot.state !== 'processing') return fail(res, 400, 'Slot is not in a pausable state');
      slot.state = 'paused'; return json(res, 200, { success: true, id_slot: id, state: 'paused' });
    }
    if (m[2] === 'resume') {
      if (slot.state !== 'paused') return fail(res, 400, 'Slot is not paused, cannot resume');
      slot.state = 'processing'; return json(res, 200, { success: true, id_slot: id, state: 'resumed' });
    }
    if (m[2] === 'interrupt') {
      if (slot.state === 'idle') return fail(res, 400, 'Slot is not processing, cannot interrupt');
      const progress = slot.stream?.progress() ?? 0;
      slot.stream?.interrupt();
      const out = { success: true, id_slot: id, state: 'idle' };
      if (body.save_kvcache_path) { savedCaches.set(body.save_kvcache_path, { progress }); Object.assign(out, { kvcache_saved: true, kvcache_path: body.save_kvcache_path }); }
      return json(res, 200, out);
    }
    const action = m[2].split('/')[1];
    if (!body.path) return fail(res, 400, `'path' is required for kvcache ${action}`);
    if (slot.state !== 'idle') return fail(res, 500, `Failed to ${action} kvcache for slot`);
    if (action === 'load' && !savedCaches.has(body.path)) return fail(res, 500, 'Failed to load kvcache for slot');
    if (action === 'save') savedCaches.set(body.path, {});
    return json(res, 200, { success: true, id_slot: id, path: body.path });
  }
  fail(res, 404, 'File Not Found', 'not_found_error');
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (/^\/(v1\/|health$|slots\/|lora-adapters$|api\/toolkit\/)/.test(url.pathname)) return api(req, res, url);
  const file = path.normalize(path.join(ROOT, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': (TYPES[path.extname(file)] || 'application/octet-stream') + '; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}).listen(PORT, '127.0.0.1', () => console.log(`mock rkllm3-server + static on http://127.0.0.1:${PORT} (models ${MODELS.join(', ')}, ${N_SESSION} slots)`));
