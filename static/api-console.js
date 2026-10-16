// 接口调试台：按 docs/API.md 列出 rkllm3-server 的全部 HTTP 端点，可编辑请求体并查看原始响应。
import { buildToolkitRequest, toolkitImpact, readToolkitResponse } from "./toolkit-client.js";

const $ = (id) => document.getElementById(id);
const studio = () => window.studio;
const CHAT = "/v1/chat/completions";
const MODEL = "{{model}}";
const chat = (extra = {}, content = "你好，请用一句话介绍你自己。") => ({ model: MODEL, messages: [{ role: "user", content }], stream: true, id_slot: "{{slot}}", ...extra });

// media 占位符在发送时替换：{{image}} → data URL，{{audio}} → 纯 base64，{{frames}} → data URL 数组
const ENDPOINTS = [
  { group: "服务", id: "health", title: "服务健康", method: "GET", path: "/health", desc: "检查模型是否加载完成。", note: "200 {\"status\":\"ok\"} 表示就绪；503 表示模型加载中。" },
  { group: "服务", id: "models", title: "模型列表", method: "GET", path: "/v1/models", desc: "返回已加载模型的 id 与 meta（参数量、文件大小、词表等）。", note: "meta.n_ctx_train 是训练上下文，不是板端实际 ctx-size。" },
  { group: "推理", id: "chat", title: "文本对话", method: "POST", path: CHAT, body: chat(), desc: "OpenAI 兼容的对话补全，stream 为 true 时以 SSE 返回。", note: "官方多轮写法（test.py）：首轮 cache_prompt:false，之后只发新消息并 cache_prompt:true。扩展字段写在请求体顶层。" },
  { group: "推理", id: "chat-params", title: "对话 · 全部扩展参数", method: "POST", path: CHAT, body: chat({ cache_prompt: false, n_keep: 0, n_predict: 256, chat_template_kwargs: { enable_thinking: false }, temperature: 0.8, top_k: 40, top_p: 0.9, repeat_penalty: 1.1, frequency_penalty: 0, presence_penalty: 0 }), desc: "包含文档列出的常用扩展字段，删掉不需要的字段即可。", note: "cache_prompt 对应 runtime 的 keep_history，false 时清空该 Slot 的 KV Cache（相当于重置会话）。" },
  { group: "推理", id: "chat-image", title: "图像理解 / OCR", method: "POST", path: CHAT, media: "image", body: chat({}, [{ type: "image_url", image_url: { url: "{{image}}" } }, { type: "text", text: "请描述这张图片。" }]), desc: "image_url 内容块传入 base64 图片。", note: "需要 --model2 视觉模型。选择图片后发送时替换 {{image}}。" },
  { group: "推理", id: "chat-audio", title: "音频输入", method: "POST", path: CHAT, media: "audio", body: chat({}, [{ type: "input_audio", input_audio: { data: "{{audio}}", format: "wav" } }, { type: "text", text: "请概括这段音频。" }]), desc: "input_audio 内容块传入 WAV（纯 base64，不带 data: 前缀）。", note: "需要 --model3 音频模型。" },
  { group: "推理", id: "chat-video", title: "视频帧理解", method: "POST", path: CHAT, media: "frames", body: chat({}, [{ type: "video_frames", video_frames: { frames: "{{frames}}" } }, { type: "text", text: "请描述视频内容。" }]), desc: "video_frames.frames 传入按顺序的图片帧。", note: "Qwen3-VL deepstack 管线，需要 --video-* 启动参数。帧按文件名排序。" },
  { group: "推理", id: "chat-kv", title: "对话 · 结束后保存 KV", method: "POST", path: CHAT, body: chat({ save_kvcache_path: "/data/kvcache/demo.kv" }), desc: "生成结束后把 Slot 的 KV Cache 写入板端文件。", note: "父目录必须存在；save 与 load 不能出现在同一请求。" },
  { group: "推理", id: "chat-kv-load", title: "对话 · 先加载 KV", method: "POST", path: CHAT, body: chat({ load_kvcache_path: "/data/kvcache/demo.kv" }, "我们刚才聊到哪了？"), desc: "生成前从板端文件加载 KV Cache，再处理 messages。", note: "优先级打断后恢复时，messages 要与被打断的请求完全相同。" },
  { group: "推理", id: "chat-checkpoint", title: "对话 · KV 检查点", method: "POST", path: CHAT, body: chat({ checkpoint_start_pos: 128, checkpoint_interval: 128, max_checkpoint_count: 2, checkpoint_tail_overwrite: 1 }), desc: "按 token 位置保存 KV 快照，减少多轮 prefill。", note: "仅线性/滑动注意力模型（Qwen3.5、Gemma4）生效，位置按 128 对齐。" },
  { group: "推理", id: "embeddings", title: "文本向量", method: "POST", path: "/v1/embeddings", body: { model: MODEL, input: "需要编码的文本", encoding_format: "float" }, desc: "返回文本的向量表示。", note: "需要以 --embedding 启动的向量模型。相似度比较可用「向量实验室」。" },
  { group: "Slot", id: "pause", title: "暂停推理", method: "POST", path: "/slots/{slot_id}/pause", body: { model: MODEL }, desc: "暂停正在推理的 Slot，保留 KV Cache。", note: "要求 --n-session ≥ 2，Slot 必须正在推理。" },
  { group: "Slot", id: "resume", title: "继续推理", method: "POST", path: "/slots/{slot_id}/resume", body: { model: MODEL }, desc: "从暂停处继续。", note: "要求 --n-session ≥ 2，Slot 必须处于暂停。" },
  { group: "Slot", id: "interrupt", title: "打断推理", method: "POST", path: "/slots/{slot_id}/interrupt", body: { model: MODEL, save_kvcache_path: "" }, desc: "终止推理并回到 idle，可顺带保存 KV Cache。", note: "save_kvcache_path 留空字符串或删除即不保存；保存时会同时写 xxx.kv.json 状态文件。" },
  { group: "KV Cache", id: "kv-save", title: "保存 KV Cache", method: "POST", path: "/slots/{slot_id}/kvcache/save", body: { model: MODEL, path: "/data/kvcache/backup.kv" }, desc: "把空闲 Slot 的 KV Cache 写入板端文件。", note: "Slot 必须 idle，父目录必须存在，同名文件会被覆盖。" },
  { group: "KV Cache", id: "kv-load", title: "加载 KV Cache", method: "POST", path: "/slots/{slot_id}/kvcache/load", body: { model: MODEL, path: "/data/kvcache/backup.kv" }, desc: "从板端文件恢复 KV Cache，可跨 Slot 迁移。", note: "Slot 必须 idle，会覆盖该 Slot 当前上下文。" },
  { group: "LoRA", id: "lora-get", title: "查询 LoRA", method: "GET", path: "/lora-adapters", body: { model: MODEL, id_slot: "{{slot}}" }, desc: "返回适配器名称与当前 scale。", note: "官方接口是 GET 带 JSON body；浏览器无法发送，经本项目 nginx 的 /api/toolkit/lora-query 转成 GET 转发，API 地址需为同源 /v1。" },
  { group: "LoRA", id: "lora-set", title: "设置 LoRA 比例", method: "POST", path: "/lora-adapters", body: { model: MODEL, id_slot: "{{slot}}", lora: [{ name: "lora0_pattern0", scale: 0.5 }] }, desc: "为指定 Slot 设置适配器 scale。", note: "名称来自查询结果；之后聊天请求里的 lora 字段会覆盖这里的设置。" },
];

let current = ENDPOINTS[0];
let media = null;        // { kind, values: [dataUrl...], label }
let controller = null;
let activeCall = null;   // 正在流式的聊天请求，用于暂停/继续/打断

function fillTemplate(value, slot) {
  if (value === MODEL) return studio()?.activeModel() || "";
  if (value === "{{slot}}") return slot;
  if (Array.isArray(value)) return value.map(v => fillTemplate(v, slot));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTemplate(v, slot)]));
  return value;
}

function substituteMedia(value) {
  if (typeof value === "string" && /^\{\{(image|audio|frames)\}\}$/.test(value)) {
    const kind = value.slice(2, -2);
    if (!media || media.kind !== kind) throw new Error(`请先选择${{ image: "图片", audio: "WAV 音频", frames: "视频帧图片" }[kind]}`);
    if (kind === "image") return media.values[0];
    if (kind === "audio") return media.values[0].split(",")[1];
    return media.values;
  }
  if (Array.isArray(value)) return value.map(substituteMedia);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteMedia(v)]));
  return value;
}

function slotValue() {
  const raw = $("consoleSlot").value.trim();
  const slot = Number(raw);
  if (!raw || !Number.isSafeInteger(slot) || slot < 0) throw new Error("Slot 必须是非负整数");
  return slot;
}

function usesSlot(item) {
  return item.path.includes("{slot_id}") || (item.body && "id_slot" in item.body);
}

function prepare() {
  const slot = slotValue();
  let body;
  if (current.body) {
    try { body = JSON.parse($("consoleBody").value); } catch (e) { throw new Error(`请求体不是有效 JSON：${e.message}`); }
    body = substituteMedia(body);
    if (current.id === "interrupt" && body.save_kvcache_path === "") delete body.save_kvcache_path;
  }
  const request = buildToolkitRequest(current, body, slot, studio().apiBase(), location.href, studio().apiKey());
  return { slot, body, request };
}

function shorten(key, value) {
  return typeof value === "string" && value.length > 300 ? `${value.slice(0, 60)}…（${value.length} 字符）` : value;
}

function curlFor(call) {
  const q = (t) => "'" + t.replace(/'/g, "'\"'\"'") + "'";
  // LoRA 查询在浏览器侧走 nginx 适配路由，命令行里直接对板端发 GET 带 body
  const url = call.request.upstreamMethod !== call.request.options.method ? new URL(current.path, location.href).href : call.request.url;
  const parts = [`curl -N -X ${call.request.upstreamMethod} ${q(url)}`];
  if (studio().apiKey()) parts.push(`-H ${q("Authorization: Bearer " + studio().apiKey())}`);
  if (call.body !== undefined) parts.push(`-H 'Content-Type: application/json'`, `--data-raw ${q(JSON.stringify(call.body, shorten))}`);
  return parts.join(" \\\n  ");
}

function updatePreview() {
  if (controller) return;
  try {
    const call = prepare();
    $("consoleUrl").textContent = `${call.request.options.method} ${call.request.url}${call.request.upstreamMethod !== call.request.options.method ? `  →  板端 ${call.request.upstreamMethod} ${current.path}` : ""}`;
    $("consoleUrl").classList.remove("error");
    const impact = toolkitImpact(current, call.body, call.slot);
    $("consoleImpact").textContent = impact ? `⚠ ${impact}` : "";
    $("consoleImpact").hidden = !impact;
  } catch (error) {
    $("consoleUrl").textContent = error.message;
    $("consoleUrl").classList.add("error");
    $("consoleImpact").hidden = true;
  }
}

function renderList() {
  const q = $("endpointSearch").value.trim().toLowerCase();
  const list = $("endpointList");
  list.replaceChildren();
  let group = null;
  for (const item of ENDPOINTS) {
    if (q && !JSON.stringify(item).toLowerCase().includes(q)) continue;
    if (item.group !== group) {
      group = item.group;
      const h = document.createElement("div");
      h.className = "endpoint-group";
      h.textContent = group;
      list.append(h);
    }
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "endpoint-item" + (item === current ? " active" : "");
    const m = document.createElement("span");
    m.className = `method-badge ${item.method.toLowerCase()}`;
    m.textContent = item.method;
    const t = document.createElement("span");
    t.className = "endpoint-title";
    t.textContent = item.title;
    const p = document.createElement("code");
    p.textContent = item.path;
    btn.append(m, t, p);
    btn.addEventListener("click", () => select(item));
    list.append(btn);
  }
  if (!list.children.length) list.append(Object.assign(document.createElement("p"), { className: "empty-note", textContent: "没有匹配的接口" }));
}

function resetBody() {
  let slot = 0;
  try { slot = slotValue(); } catch { /* 保持 0 */ }
  $("consoleBody").value = current.body ? JSON.stringify(fillTemplate(current.body, slot), null, 2) : "";
  updatePreview();
}

function select(item) {
  if (controller) { studio().toast("请求进行中，请先断开"); return; }
  current = item;
  media = null;
  $("consoleMethod").textContent = item.method;
  $("consoleMethod").className = `method-badge ${item.method.toLowerCase()}`;
  $("consolePath").textContent = item.path;
  $("consoleTitle").textContent = item.title;
  $("consoleDesc").textContent = item.desc;
  $("consoleNote").textContent = item.note;
  $("consoleSlotWrap").hidden = !usesSlot(item);
  if (usesSlot(item)) $("consoleSlot").value = String(studio()?.activeSlot() ?? 0);
  $("consoleBody").hidden = !item.body;
  $("consoleResetBody").hidden = !item.body;
  $("consoleMediaWrap").hidden = !item.media;
  $("consoleFiles").value = "";
  $("consoleFiles").multiple = item.media === "frames";
  $("consoleFiles").accept = item.media === "audio" ? ".wav,audio/wav" : "image/jpeg,image/png,image/webp";
  $("consoleMediaBtn").textContent = { image: "选择图片", audio: "选择 WAV", frames: "选择帧图片（可多选）" }[item.media] || "选择文件";
  $("consoleMediaInfo").textContent = "未选择";
  $("consoleRun").textContent = item.method === "GET" ? "发送 GET" : "发送请求";
  $("consoleResponse").textContent = "";
  $("consoleAnswerWrap").hidden = true;
  setStatus("尚未发送");
  resetBody();
  renderList();
  try { localStorage.setItem("rkllm_studio_console_endpoint", item.id); } catch { /* 忽略 */ }
}

function readFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function pickMedia() {
  const files = [...$("consoleFiles").files].sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  if (!files.length) return;
  const total = files.reduce((s, f) => s + f.size, 0);
  try {
    if (total > 24 * 1024 * 1024) throw new Error("文件总计不能超过 24 MB");
    if (files.length > 32) throw new Error("最多 32 帧");
    if (current.media === "audio" && !/\.wav$/i.test(files[0].name)) throw new Error("请选择 WAV 文件");
    if (current.media !== "audio" && files.some(f => !["image/jpeg", "image/png", "image/webp"].includes(f.type))) throw new Error("请选择 JPG / PNG / WebP 图片");
    const values = [];
    for (const f of files) values.push(await readFile(f));
    media = { kind: current.media, values };
    $("consoleMediaInfo").textContent = `${files.map(f => f.name).join("、")} · ${(total / 1024 / 1024).toFixed(2)} MB`;
  } catch (error) {
    media = null;
    $("consoleMediaInfo").textContent = error.message;
  }
  updatePreview();
}

function setStatus(text, kind = "") {
  $("consoleStatus").textContent = text;
  $("consoleStatus").className = `console-status ${kind}`.trim();
}

function splitAnswer(content, reasoning) {
  const open = content.match(/^\s*<think>/);
  const end = content.indexOf("</think>");
  if (open || (end >= 0 && !content.slice(0, end).includes("<think>"))) {
    const start = open ? open[0].length : 0;
    return { thinking: reasoning + content.slice(start, end >= 0 ? end : undefined), answer: end >= 0 ? content.slice(end + 8).trim() : "" };
  }
  return { thinking: reasoning, answer: content };
}

async function send(event) {
  event.preventDefault();
  if (controller) return;
  let call;
  try { call = prepare(); } catch (error) { setStatus(error.message, "error"); return; }
  const impact = toolkitImpact(current, call.body, call.slot);
  if (impact && !(await studio().confirm(`${impact}\n确定发送？`))) return;
  if (studio().isChatBusy() && call.request.path === CHAT) studio().toast("对话视图正在生成，若使用同一 Slot 可能互相干扰");

  controller = new AbortController();
  const local = controller;
  const timer = setTimeout(() => local.abort(), 600000);
  const started = performance.now();
  const isStream = call.request.path === CHAT && call.body?.stream;
  activeCall = isStream ? call : null;
  $("consoleRun").disabled = true;
  $("consoleCancel").hidden = false;
  $("consoleStreamControls").hidden = !isStream;
  $("consoleResponse").textContent = "";
  $("consoleAnswerWrap").hidden = true;
  setStatus("请求中…", "pending");

  let content = "", reasoning = "", raw = "", events = 0, firstAt = null, usage = null, finish = null;
  const showAnswer = () => {
    const parts = splitAnswer(content, reasoning);
    $("consoleAnswerWrap").hidden = !(parts.answer || parts.thinking);
    $("consoleAnswer").textContent = parts.answer || (parts.thinking ? "（思考中 / 未给出正式回答）" : "");
    $("consoleReasoning").textContent = parts.thinking;
    $("consoleReasoningWrap").hidden = !parts.thinking.trim();
  };
  try {
    const response = await fetch(call.request.url, { ...call.request.options, signal: local.signal });
    setStatus(`HTTP ${response.status} · 接收中…`, "pending");
    await readToolkitResponse(response, ({ kind, data }) => {
      if (kind === "sse") {
        events++;
        if (firstAt === null) firstAt = performance.now();
        const delta = data.choices?.[0]?.delta || {};
        content += delta.content || "";
        reasoning += delta.reasoning_content || "";
        if (data.usage) usage = data.usage;
        if (data.choices?.[0]?.finish_reason) finish = data.choices[0].finish_reason;
        raw = (raw + "data: " + JSON.stringify(data) + "\n").slice(-60000);
        $("consoleResponse").textContent = raw;
      } else {
        $("consoleResponse").textContent = typeof data === "string" ? data : JSON.stringify(data, shorten, 2);
        const message = data?.choices?.[0]?.message;
        if (message) { content = message.content || ""; reasoning = message.reasoning_content || ""; usage = data.usage; finish = data.choices[0].finish_reason; }
      }
      showAnswer();
    });
    const secs = ((performance.now() - started) / 1000).toFixed(2);
    const extra = [
      isStream ? `${events} 个 SSE 事件` : null,
      firstAt ? `首包 ${Math.round(firstAt - started)} ms` : null,
      usage ? `输入 ${usage.prompt_tokens ?? "?"} / 输出 ${usage.completion_tokens ?? "?"} tokens` : null,
      finish ? `finish_reason: ${finish}` : null,
    ].filter(Boolean).join(" · ");
    setStatus(`HTTP ${response.status} · ${secs} s${extra ? " · " + extra : ""}`, "ok");
  } catch (error) {
    setStatus(error.name === "AbortError" ? "已断开连接（或超过 10 分钟）；板端是否停止取决于服务，需要时请用「打断」。" : error.message, "error");
  } finally {
    clearTimeout(timer);
    controller = null;
    activeCall = null;
    $("consoleRun").disabled = false;
    $("consoleCancel").hidden = true;
    $("consoleStreamControls").hidden = true;
    updatePreview();
  }
}

async function slotAction(action) {
  const call = activeCall;
  if (!call) return;
  const slot = call.body.id_slot ?? call.slot;
  try {
    const request = buildToolkitRequest({ method: "POST", path: `/slots/{slot_id}/${action}` }, { model: call.body.model }, slot, studio().apiBase(), location.href, studio().apiKey());
    const response = await fetch(request.url, { ...request.options, signal: AbortSignal.timeout(10000) });
    let result;
    await readToolkitResponse(response, (e) => { result = e.data; });
    studio().toast(`Slot ${slot}：${result?.state || action} 成功`);
  } catch (error) {
    studio().toast(`${action} 失败：${error.message}`);
  }
}

window.addEventListener("DOMContentLoaded", () => {
  let saved = null;
  try { saved = localStorage.getItem("rkllm_studio_console_endpoint"); } catch { /* 忽略 */ }
  current = ENDPOINTS.find(e => e.id === saved) || ENDPOINTS[0];
  $("endpointSearch").addEventListener("input", renderList);
  $("consoleBody").addEventListener("input", updatePreview);
  $("consoleBody").addEventListener("keydown", (e) => {
    if (e.key === "Tab") { e.preventDefault(); document.execCommand("insertText", false, "  "); }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) $("consoleForm").requestSubmit();
  });
  $("consoleSlot").addEventListener("input", () => {
    // Slot 改动同步到请求体中的 id_slot
    try {
      const body = JSON.parse($("consoleBody").value);
      if (body && "id_slot" in body) { body.id_slot = slotValue(); $("consoleBody").value = JSON.stringify(body, null, 2); }
    } catch { /* 请求体无效时保持原样 */ }
    updatePreview();
  });
  $("consoleResetBody").addEventListener("click", resetBody);
  $("consoleMediaBtn").addEventListener("click", () => $("consoleFiles").click());
  $("consoleFiles").addEventListener("change", pickMedia);
  $("consoleForm").addEventListener("submit", send);
  $("consoleCancel").addEventListener("click", () => controller?.abort());
  $("consoleCopyCurl").addEventListener("click", async () => {
    try {
      const ok = await studio().copyText(curlFor(prepare()));
      studio().toast(ok ? "已复制 cURL（媒体数据已省略）" : "复制失败");
    } catch (error) { studio().toast(error.message); }
  });
  document.querySelectorAll("[data-slot-action]").forEach(btn => btn.addEventListener("click", () => slotAction(btn.dataset.slotAction)));
  // 模型列表到达后，若请求体里的 model 还是空的就补上
  window.addEventListener("studio:models", () => {
    if (controller || !current.body) return;
    try {
      const body = JSON.parse($("consoleBody").value);
      if (body && body.model === "" && studio().activeModel()) { body.model = studio().activeModel(); $("consoleBody").value = JSON.stringify(body, null, 2); updatePreview(); }
    } catch { /* 忽略 */ }
  });
  select(current);
});
