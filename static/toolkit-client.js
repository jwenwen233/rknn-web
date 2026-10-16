// HTTP transport shared by the Toolkit console and its offline regression tests.
export function buildToolkitRequest(item, body, slot, apiBase, pageUrl, apiKey = "") {
  const base = new URL((apiBase || "/v1").replace(/\/+$/, ""), pageUrl);
  if (!['http:', 'https:'].includes(base.protocol)) throw new Error("API 地址必须使用 HTTP 或 HTTPS");
  if (!base.pathname.endsWith('/v1') || base.search || base.hash) throw new Error("控制台 API 地址必须以 /v1 结尾，且不含查询参数");
  if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("Slot 必须为非负整数");
  const path = item.path.replace('{slot_id}', String(slot));
  const allowed = path === '/health' || path === '/v1/models' || path === '/v1/chat/completions'
    || path === '/v1/embeddings' || path === '/lora-adapters'
    || /^\/slots\/\d+\/(pause|resume|interrupt|kvcache\/(save|load))$/.test(path);
  if (!allowed || !['GET', 'POST'].includes(item.method)) throw new Error("此能力没有可调用的 HTTP 接口");
  let url = new URL(base.href);
  url.pathname = base.pathname.slice(0, -3) + path;
  let method = item.method;
  if (method === 'GET' && body !== undefined) {
    const page = new URL(pageUrl);
    if (base.origin !== page.origin || base.pathname !== '/v1') {
      throw new Error("LoRA 查询需要本页面 nginx 的 GET-body 适配路由，请将连接设置中的 API 地址设为 /v1");
    }
    url = new URL('/api/toolkit/lora-query', pageUrl);
    method = 'POST'; // nginx forwards the JSON body with upstream method GET.
  }
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : {};
  const options = { method, headers };
  if (body !== undefined) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error("请求体必须是 JSON 对象");
    // 官方文档：model 仅多模型加载时必填，单模型可留空
    if ('model' in body && typeof body.model !== 'string') throw new Error("model 必须是字符串");
    if ('id_slot' in body && (!Number.isSafeInteger(body.id_slot) || body.id_slot < 0)) throw new Error("id_slot 必须为非负整数");
    if (path.endsWith('/kvcache/save') || path.endsWith('/kvcache/load')) {
      if (!body.path?.trim()) throw new Error("请填写板端缓存文件路径");
    }
    if (body.save_kvcache_path && body.load_kvcache_path) throw new Error("保存与加载缓存不能在同一次聊天请求中使用");
    if (body.messages && !body.messages.length) throw new Error("messages 不能为空");
    options.body = JSON.stringify(body);
    if (/<[^<>\n]+>/.test(options.body.replace(/<think>|<\/think>/g, ''))) {
      // Only reject the known template placeholders, not normal HTML in user text.
      if (/<(已加载的|图片数据|音频 base64|第\d帧|已加载的适配器名)/.test(options.body)) throw new Error("请填写参数或上传媒体，替换示例中的占位符");
    }
    if (new TextEncoder().encode(options.body).length > 48 * 1024 * 1024) throw new Error("请求超过 48 MB，请减少图片帧或音频大小");
    headers['Content-Type'] = 'application/json';
  }
  return { url: url.href, options, upstreamMethod: item.method, path };
}

export function toolkitImpact(item, body, slot) {
  const target = body?.id_slot ?? slot;
  body = { ...body, model: body?.model || '当前模型' };
  if (item.path.endsWith('/kvcache/load')) return `将覆盖 ${body.model} 的 Slot ${target} 当前上下文，加载 ${body.path}。`;
  if (item.path.endsWith('/kvcache/save')) return `将把 ${body.model} 的 Slot ${target} 缓存写入 ${body.path}；同名文件可能被覆盖。`;
  if (item.path.endsWith('/interrupt')) return `将终止 ${body.model} 的 Slot ${target} 正在执行的推理。`;
  if (item.path.endsWith('/pause')) return `将暂停 ${body.model} 的 Slot ${target} 正在执行的推理。`;
  if (item.path.endsWith('/resume')) return `将恢复 ${body.model} 的 Slot ${target} 推理。`;
  if (item.path === '/lora-adapters' && item.method === 'POST') return `将修改 ${body.model} 的 Slot ${target} 的 LoRA 权重比例。`;
  if (body?.cache_prompt === false) return `将重置 ${body.model} 的 Slot ${target} 缓存，再发送本次消息。`;
  return '';
}

export async function readToolkitResponse(response, onEvent) {
  const contentType = response.headers.get('content-type') || '';
  if (!response.ok || !contentType.includes('text/event-stream')) {
    const raw = await response.text();
    let data;
    try { data = JSON.parse(raw); } catch { data = raw; }
    onEvent({ kind: 'json', data });
    if (!response.ok || data?.error) {
      const detail = data?.error?.message || data?.detail || (typeof data === 'string' ? data.replace(/<[^>]*>/g, ' ').trim().slice(0, 500) : JSON.stringify(data));
      throw new Error(`HTTP ${response.status}：${detail || response.statusText}`);
    }
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', lines = [], doneSignal = false, finish = false;
  function dispatch() {
    if (!lines.length) return;
    const text = lines.join('\n'); lines = [];
    if (text.trim() === '[DONE]') { doneSignal = true; return; }
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('服务返回了无效 SSE JSON'); }
    onEvent({ kind: 'sse', data });
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    if (data.choices?.some(choice => choice.finish_reason)) finish = true;
  }
  function line(text) {
    text = text.replace(/\r$/, '');
    if (!text) dispatch();
    else if (text.startsWith('data:')) lines.push(text.slice(5).replace(/^ /, ''));
  }
  try {
    while (!doneSignal) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let end;
      while (!doneSignal && (end = buffer.indexOf('\n')) >= 0) { line(buffer.slice(0, end)); buffer = buffer.slice(end + 1); }
      if (done) { if (!doneSignal) { if (buffer) line(buffer); dispatch(); } break; }
    }
    if (!doneSignal && !finish) throw new Error('数据流中断，未收到结束标记');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
