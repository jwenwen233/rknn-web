import { buildToolkitRequest, readToolkitResponse } from "./toolkit-client.js";
/**
 * RKLLM3 Studio · VL & LLM 统一测试工作台
 * 纯静态前端：由 nginx 托管，/v1 与 /health 同源转发到开发板 RKLLM 服务
 */

// DOM 选择器辅助
const $ = (id) => document.getElementById(id);

const CONFIG_KEY = "rkllm_studio_config_v2";
const ACTIVE_SESSION_KEY = "rkllm_studio_active_session";
const SIDEBAR_KEY = "rkllm_studio_sidebar_collapsed";
const DEFAULT_TITLE = "新会话";
const ACCEPTED_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_SIDE = 2048;

// Slot 随会话绑定；生成参数默认继承板端，仅发送用户启用的覆盖项。
const DEFAULT_CONFIG = {
  baseUrl: "/v1",
  apiKey: "",
  stream: true,
  thinkingMode: "auto",
  registeredSlots: "0",
  generationLimit: "",
  samplingEnabled: false,
  sampling: { temperature: 0.8, top_p: 0.9, top_k: 40, repeat_penalty: 1.1, frequency_penalty: 0, presence_penalty: 0 },
  checkpointEnabled: false,
  checkpoint: { checkpoint_start_pos: 128, checkpoint_interval: 128, max_checkpoint_count: 2, checkpoint_tail_overwrite: 1 },
  tieEmbedding: "auto",
  embeddingModel: "",
  systemPrompt: "你是一个由 RKLLM 驱动的高性能智能助手，擅长视觉理解与文字对话，回答清晰、准确且富于条理。"
};

// 全局状态
const state = {
  sessions: [], // { id, title, createdAt, updatedAt, messages: [{ role, text, imageBase64?, model?, metrics?, error?, stopped? }] }
  activeSessionId: null,
  generatingSessionId: null,
  currentAttachment: null, // { base64, name, size }
  isGenerating: false,
  abortController: null,
  actionBusy: false,
  uploadPending: false,
  controlBusy: false,
  requestContext: null,
  paused: false,
  slotOwners: new Map(),
  loraAdapters: [],
  models: [], // 来自 /v1/models
  config: { ...DEFAULT_CONFIG },
};

let streamLog = "";

// ---------- 通用工具 ----------

function toast(message) {
  const el = $("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 2800);
}

function newId() {
  if (window.crypto?.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function formatSize(bytes) {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatTime(ts) {
  const d = new Date(ts);
  const now = new Date();
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return hm;
  return `${d.getMonth() + 1}-${d.getDate()} ${hm}`;
}

// 局域网 IP 访问（非安全上下文）时 navigator.clipboard 不可用，退回 execCommand
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

function bindCopyButton(id, getText, label) {
  $(id).addEventListener("click", async () => {
    const ok = await copyText(getText());
    $(id).textContent = ok ? "已复制!" : "复制失败";
    setTimeout(() => ($(id).textContent = label), 1500);
  });
}

// ---------- 配置持久化 ----------

function loadStoredConfig() {
  try {
    const saved = JSON.parse(localStorage.getItem(CONFIG_KEY) || "null");
    if (saved && typeof saved === "object") {
      for (const key of Object.keys(DEFAULT_CONFIG)) {
        if (key in saved) state.config[key] = saved[key];
      }
    }
  } catch (e) {
    console.warn("读取本地缓存配置失败", e);
  }
}

function saveConfig() {
  try {
    localStorage.setItem(CONFIG_KEY, JSON.stringify(state.config));
  } catch (e) {
    // 忽略异常
  }
}

// 同步 UI 控件与 state.config
function syncUIFromConfig() {
  const c = state.config;
  $("baseUrlInput").value = c.baseUrl;
  $("apiKeyInput").value = c.apiKey;

  $("streamToggle").checked = c.stream;
  $("systemPromptInput").value = c.systemPrompt;
  syncFeatureSettings();
}

// 从 UI 同步到 state.config
function syncConfigFromUI() {
  const c = state.config;
  if (!readFeatureSettings()) return;
  c.baseUrl = $("baseUrlInput").value.trim() || DEFAULT_CONFIG.baseUrl;
  c.apiKey = $("apiKeyInput").value.trim();
  c.stream = $("streamToggle").checked;
  c.systemPrompt = $("systemPromptInput").value;

  saveConfig();
  updateInspectorPreviews();
}

// ---------- 服务地址、健康检查与模型 ----------

function apiBase() {
  return (state.config.baseUrl || DEFAULT_CONFIG.baseUrl).trim().replace(/\/+$/, "");
}

// /v1 → /health；http://IP:8080/v1 → http://IP:8080/health
function healthUrl() {
  const base = apiBase();
  return (base.endsWith("/v1") ? base.slice(0, -3) : base) + "/health";
}

// 生成 Python / cURL 示例时需要完整地址
function absoluteApiBase() {
  try {
    return new URL(apiBase(), location.href).href.replace(/\/+$/, "");
  } catch (e) {
    return apiBase();
  }
}

function authHeaders() {
  return state.config.apiKey ? { Authorization: `Bearer ${state.config.apiKey}` } : {};
}

function activeModel() {
  return state.models[0] || null;
}

async function fetchModels() {
  try {
    const res = await fetch(`${apiBase()}/models`, { headers: authHeaders(), signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    const nextModels = list.map(m => m?.id).filter(Boolean).map(String);
    if (state.models[0] !== nextModels[0]) state.slotOwners.clear();
    state.models = nextModels;
  } catch (err) {
    console.warn("获取模型列表失败", err);
    state.models = [];
  }
  renderModelInfo();
  updateInspectorPreviews();
  return state.models;
}

function renderModelInfo() {
  const model = activeModel();
  $("activeModelLabel").textContent = model || "未获取到模型";
  $("currentModelTag").classList.toggle("unknown", !model);

  const list = $("modelList");
  list.replaceChildren();
  if (!state.models.length) {
    const empty = document.createElement("span");
    empty.className = "model-empty";
    empty.textContent = "未获取到模型，请检查服务连接";
    list.appendChild(empty);
    return;
  }
  state.models.forEach((id, i) => {
    const chip = document.createElement("span");
    chip.className = i === 0 ? "model-chip active" : "model-chip";
    chip.textContent = id;
    chip.title = i === 0 ? "请求将使用此模型" : "板端同时提供的其他模型";
    list.appendChild(chip);
  });
}

async function checkServerHealth() {
  const pill = $("healthPill");
  const text = $("healthText");
  const latencyBadge = $("latencyBadge");

  pill.className = "status-pill checking";
  text.textContent = "探测中...";
  latencyBadge.hidden = true;

  try {
    const t0 = performance.now();
    const res = await fetch(healthUrl(), { headers: authHeaders(), signal: AbortSignal.timeout(6000) });
    const latency = Math.round(performance.now() - t0);
    const data = await res.json().catch(() => ({}));

    if (res.ok && data.status === "ok") {
      pill.className = "status-pill online";
      pill.title = "点击重新探测服务";
      text.textContent = "服务已就绪";
      latencyBadge.textContent = `${latency}ms`;
      latencyBadge.hidden = false;
    } else if (res.status === 503) {
      pill.className = "status-pill checking";
      pill.title = data.error?.message || "模型加载中";
      text.textContent = "模型加载中";
    } else {
      throw new Error(data.error?.message || `HTTP ${res.status}`);
    }
  } catch (err) {
    pill.className = "status-pill offline";
    pill.title = `探测失败：${err.message}`;
    text.textContent = "未连接开发板";
  }

  await fetchModels();
}

// ---------- 会话存储 (IndexedDB) ----------

const sessionStore = {
  db: null,

  async open() {
    this.db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("rkllm-studio", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("sessions", { keyPath: "id" });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  },

  run(mode, fn) {
    if (!this.db) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction("sessions", mode);
      const req = fn(tx.objectStore("sessions"));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  },

  getAll() {
    return this.run("readonly", store => store.getAll());
  },

  put(session) {
    return this.run("readwrite", store => store.put(session));
  },

  remove(id) {
    return this.run("readwrite", store => store.delete(id));
  },
};

function persistSession(session) {
  sessionStore.put(session).catch(err => toast(`会话保存失败：${err?.message || err}`));
}

function activeSession() {
  return state.sessions.find(s => s.id === state.activeSessionId) || null;
}

function currentMessages() {
  return activeSession()?.messages || [];
}

function createSession() {
  const now = Date.now();
  const session = { id: newId(), title: DEFAULT_TITLE, createdAt: now, updatedAt: now, messages: [], slotId: freeSlot(), cacheFile: null, cacheBoundary: 0 };
  state.sessions.push(session);
  persistSession(session);
  return session;
}

function setActiveSession(id) {
  state.activeSessionId = id;
  try {
    localStorage.setItem(ACTIVE_SESSION_KEY, id);
  } catch (e) {
    // 忽略异常
  }
}

function makeTitle(text, hasImage) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  if (!clean) return hasImage ? "图片对话" : DEFAULT_TITLE;
  return clean.length > 24 ? clean.slice(0, 24) + "…" : clean;
}

function guardGenerating() {
  if (!state.isGenerating && !state.actionBusy && !state.uploadPending) return false;
  toast("当前操作尚未完成，请稍后再试");
  return true;
}

function switchSession(id) {
  if (id === state.activeSessionId) return;
  if (guardGenerating()) return;
  setActiveSession(id);
  clearAttachment();
  renderMessages();
  renderSessionList();
  updateInspectorPreviews();
  closeSidebarOnMobile();
}

function newSession() {
  if (guardGenerating()) return;
  const current = activeSession();
  if ((!current || current.messages.length || current.slotId === null) && freeSlot() === null) { toast("已登记的 Slot 均已占用，请先归档当前会话释放 Slot"); return; }
  // 当前会话还是空的就直接复用，避免堆积空会话
  if (!current || current.messages.length || current.slotId === null) {
    setActiveSession(createSession().id);
  }
  clearAttachment();
  renderMessages();
  renderSessionList();
  updateInspectorPreviews();
  closeSidebarOnMobile();
  $("promptInput").focus();
}

async function renameSession(id) {
  const session = state.sessions.find(s => s.id === id);
  if (!session) return;
  const title = await askWorkspace("重命名会话", session.title);
  if (title === null) return;
  session.title = title.trim() || DEFAULT_TITLE;
  session.updatedAt = Date.now();
  persistSession(session);
  renderSessionList();
}

async function deleteSession(id) {
  if (guardGenerating()) return;
  const session = state.sessions.find(s => s.id === id);
  if (!session) return;
  if (!(await askWorkspace(`确定删除会话「${session.title}」吗？删除后无法恢复。`))) return;

  state.sessions = state.sessions.filter(s => s.id !== id);
  sessionStore.remove(id).catch(err => toast(`删除失败：${err?.message || err}`));

  if (id === state.activeSessionId) {
    const next = [...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] || createSession();
    setActiveSession(next.id);
    clearAttachment();
    renderMessages();
    updateInspectorPreviews();
  }
  renderSessionList();
}

function clearCurrentSession() { resetSessionContext(); }

function renderSessionList() {
  renderSessionTools();
  const list = $("sessionList");
  list.replaceChildren();

  const sorted = [...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const session of sorted) {
    const item = document.createElement("div");
    item.className = "session-item";
    if (session.id === state.activeSessionId) item.classList.add("active");
    if (session.id === state.generatingSessionId) item.classList.add("generating");
    item.tabIndex = 0;
    item.setAttribute("role", "button");

    const main = document.createElement("div");
    main.className = "session-main";
    const title = document.createElement("span");
    title.className = "session-title";
    title.textContent = session.title;
    title.title = session.title;
    const meta = document.createElement("span");
    meta.className = "session-meta";
    const turns = session.messages.filter(m => m.role === "user").length;
    meta.textContent = `${session.slotId === null ? "已归档" : "Slot " + session.slotId} · ${turns} 轮 · ${formatTime(session.updatedAt)}`;
    main.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "session-actions";
    const renameBtn = document.createElement("button");
    renameBtn.type = "button";
    renameBtn.className = "session-act-btn";
    renameBtn.title = "重命名";
    renameBtn.textContent = "✎";
    renameBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      renameSession(session.id);
    });
    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "session-act-btn danger";
    deleteBtn.title = "删除";
    deleteBtn.textContent = "×";
    deleteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      deleteSession(session.id);
    });
    actions.append(renameBtn, deleteBtn);

    item.append(main, actions);
    item.addEventListener("click", () => switchSession(session.id));
    item.addEventListener("dblclick", () => renameSession(session.id));
    item.addEventListener("keydown", (e) => {
      if (e.key === "Enter") switchSession(session.id);
    });
    list.appendChild(item);
  }
}

async function initSessions() {
  try {
    await sessionStore.open();
    const saved = await sessionStore.getAll();
    state.sessions = Array.isArray(saved) ? saved : [];
    // 页面关闭时尚在生成的消息不是完整问答，恢复后也不纳入上下文。
    for (const session of state.sessions) {
      for (const msg of session.messages) {
        if (msg.streaming) { msg.streaming = false; msg.stopped = true; }
      }
    }
  } catch (err) {
    console.warn("IndexedDB 不可用，会话仅保存在内存中", err);
    $("sessionStorageHint").textContent = "浏览器存储不可用，刷新后会话会丢失";
  }

  let savedId = null;
  try {
    savedId = localStorage.getItem(ACTIVE_SESSION_KEY);
  } catch (e) {
    // 忽略异常
  }
  if (savedId && state.sessions.some(s => s.id === savedId)) {
    setActiveSession(savedId);
  } else if (state.sessions.length) {
    setActiveSession([...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0].id);
  } else {
    setActiveSession(createSession().id);
  }

  const legacy = state.sessions.filter(session => session.slotId === undefined);
  if (legacy.length) {
    for (const session of legacy) session.slotId = null;
    const current = activeSession();
    if (current && current.slotId === null && freeSlot() !== null) current.slotId = freeSlot();
    for (const session of legacy) persistSession(session);
  }
  renderSessionList();
  renderMessages();
}

// 侧栏：桌面端折叠，移动端浮层
const mobileQuery = window.matchMedia("(max-width: 860px)");

function toggleSidebar() {
  const sidebar = $("sessionSidebar");
  if (mobileQuery.matches) {
    sidebar.classList.toggle("open");
    return;
  }
  sidebar.classList.toggle("collapsed");
  try {
    localStorage.setItem(SIDEBAR_KEY, sidebar.classList.contains("collapsed") ? "1" : "0");
  } catch (e) {
    // 忽略异常
  }
}

function closeSidebarOnMobile() {
  if (mobileQuery.matches) $("sessionSidebar").classList.remove("open");
}

// ---------- 图片附件 ----------

async function decodeImage(blob) {
  try {
    return await createImageBitmap(blob, { imageOrientation: "from-image" });
  } catch (e) {
    return await createImageBitmap(blob);
  }
}

// 校验并统一转成最长边不超过 2048 的 JPEG（透明背景填白，按 EXIF 方向摆正）
async function prepareImage(blob) {
  if (blob.type && !ACCEPTED_IMAGE_TYPES.includes(blob.type)) {
    throw new Error("请上传 JPG、PNG 或 WebP 图片");
  }
  if (blob.size > MAX_IMAGE_BYTES) {
    throw new Error("图片不能超过 10 MB");
  }
  let bitmap;
  try {
    bitmap = await decodeImage(blob);
  } catch (e) {
    throw new Error("图片无法读取，请换一张有效的 JPG、PNG 或 WebP 图片");
  }
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  return { dataUrl: canvas.toDataURL("image/jpeg", 0.9), width, height };
}

async function attachImage(blob, name) {
  if (guardGenerating()) return;
  state.uploadPending = true; renderSessionTools();
  try {
    const { dataUrl, width, height } = await prepareImage(blob);
    setAttachment(dataUrl, name, `${formatSize(blob.size)} → ${width}×${height} JPEG`);
  } catch (err) {
    toast(err.message);
  } finally { state.uploadPending = false; renderSessionTools(); }
}

function setAttachment(base64, name = "image.jpg", size = "未知大小") {
  state.currentAttachment = { kind: "image", base64, name, size };
  $("attachmentThumb").hidden = false;
  $("attachmentThumb").src = base64;
  $("attachmentName").textContent = name;
  $("attachmentMeta").textContent = `${size} · 多模态消息已就绪`;
  $("attachmentBar").hidden = false;
  updateInspectorPreviews();
}

function clearAttachment() {
  state.currentAttachment = null;
  $("attachmentThumb").src = "";
  $("attachmentBar").hidden = true;
  $("filePicker").value = "";
  $("audioPicker").value = ""; $("videoPicker").value = "";
  updateInspectorPreviews();
}

// ---------- 请求构建 ----------

// 拆分思考过程与正式回答。
// 支持三种情况：服务端单独返回 reasoning_content；正文以 <think>…</think> 包裹；
// 聊天模板已在提示词里插入 <think>，正文只有 </think>。没有思考标签的模型原样返回。
function splitThinking(msg) {
  let text = msg.text || "";
  const reasoning = msg.reasoning || "";
  // 流式分片可能停在 <thi 或 </thi，暂不显示尚未收齐的协议标签。
  if (msg.streaming) text = text.replace(/<(?:\/?(?:t(?:h(?:i(?:n(?:k)?)?)?)?)?)?$/, "");
  const leading = text.match(/^\s*<think>/);
  const open = leading ? leading[0].length : -1;
  const close = text.indexOf("</think>");

  // 正常答案里讨论或展示 <think> 的例子，不当成思考协议。
  const implicitClose = open === -1 && close !== -1 && !text.slice(0, close).includes("<think>") && !text.slice(0, close).includes("`");
  if (open === -1 && !implicitClose) {
    return { hasThinking: !!reasoning, thinking: reasoning, answer: text, thinkingDone: !!text || !msg.streaming };
  }
  if (close === -1) {
    return {
      hasThinking: true,
      thinking: reasoning + text.slice(open),
      answer: "",
      thinkingDone: false
    };
  }
  const start = open !== -1 ? open : 0;
  return {
    hasThinking: !!(reasoning + text.slice(start, close)).trim(),
    thinking: reasoning + text.slice(start, close),
    answer: text.slice(close + 8).trim(),
    thinkingDone: true
  };
}

function toApiMessage(role, text, attachment) {
  if (!attachment) return { role, content: text };
  if (typeof attachment === "string") attachment = { kind: "image", base64: attachment };
  let media;
  if (attachment.kind === "audio") media = { type: "input_audio", input_audio: { data: attachment.base64.split(",")[1], format: "wav" } };
  else if (attachment.kind === "video") media = { type: "video_frames", video_frames: { frames: attachment.frames } };
  else media = { type: "image_url", image_url: { url: attachment.base64 } };
  return { role, content: [media, { type: "text", text }] };
}

function buildOpenAIPayload(userText, attachment = null, history = currentMessages(), session = activeSession()) {
  const messages = [];
  const sys = state.config.systemPrompt.trim();
  if (sys && !session?.cacheFile) messages.push({ role: "system", content: sys });
  const start = session?.cacheFile ? Math.max(0, session.cacheBoundary || 0) : 0;
  for (let i = start; i < history.length; i++) {
    const msg = history[i], reply = history[i + 1];
    if (msg.role !== "user" || !reply || reply.role !== "assistant" || reply.error || reply.stopped || reply.streaming || reply.embedding) continue;
    const answer = splitThinking(reply).answer;
    if (!answer) continue;
    messages.push(toApiMessage("user", msg.text, msg.attachment || msg.imageBase64));
    messages.push({ role: "assistant", content: answer });
    i++;
  }
  messages.push(toApiMessage("user", userText, attachment));
  return { model: activeModel() || "", messages, stream: state.config.stream, ...chatOptions(session) };
}

// 协议调试器 Inspector 更新
function updateInspectorPreviews() {
  const currentText = $("promptInput").value.trim() || "请根据图片或文本要求进行回答。";
  const payload = buildOpenAIPayload(currentText, state.currentAttachment);
  const baseUrl = absoluteApiBase();

  // 展示时省略超长 base64
  const displayPayload = JSON.parse(JSON.stringify(payload, (key, value) =>
    typeof value === "string" && value.length > 1000 ? value.slice(0, 80) + `… [省略 ${value.length} 字符]` : value));
  $("codePayload").textContent = JSON.stringify(displayPayload, null, 2);
  const { model, messages, stream, ...extra } = displayPayload;
  $("codePython").textContent = `import json
from openai import OpenAI

client = OpenAI(base_url=${JSON.stringify(baseUrl)}, api_key="<你的 API Key 或占位值>")
payload = json.loads(${JSON.stringify(JSON.stringify(displayPayload))})
extra = {k: v for k, v in payload.items() if k not in ("model", "messages", "stream")}
response = client.chat.completions.create(
    model=payload["model"], messages=payload["messages"], stream=payload["stream"], extra_body=extra
)
if payload["stream"]:
    for chunk in response:
        if chunk.choices and chunk.choices[0].delta.content:
            print(chunk.choices[0].delta.content, end="", flush=True)
else:
    print(response.choices[0].message.content)
`;
  const quote = text => "'" + text.replace(/'/g, "'\"'\"'") + "'";
  $("codeCurl").textContent = `curl -N ${quote(baseUrl + "/chat/completions")} -H 'Content-Type: application/json' --data-raw ${quote(JSON.stringify(displayPayload))}`;
}

// ---------- 渲染 ----------

// 简单轻量的 Markdown 转 HTML 解析器
function formatMarkdown(text) {
  if (!text) return "";
  let html = text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

  html = html.replace(/```([\w-]*)\n([\s\S]*?)```/g, (match, lang, code) => {
    return `<pre><code class="language-${lang}">${code.trim()}</code></pre>`;
  });
  html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");

  html = html.split("\n\n").map(p => {
    if (p.startsWith("<pre>")) return p;
    return `<p>${p.replace(/\n/g, "<br>")}</p>`;
  }).join("");

  return html;
}

function metricPill(text, title, extraClass = "") {
  const pill = document.createElement("span");
  pill.className = `metric-pill ${extraClass}`.trim();
  pill.textContent = text;
  pill.title = title;
  return pill;
}

function renderMetrics(msg) {
  const m = msg.metrics;
  const row = document.createElement("div");
  row.className = "response-metrics";

  if (m.ttft) row.appendChild(metricPill(`⚡ 首字 ${m.ttft}ms`, "首字延迟"));
  if (m.elapsed) row.appendChild(metricPill(`⏱️ ${m.elapsed}s`, "总耗时"));
  if (m.speed) row.appendChild(metricPill(`🚀 ${m.speed} tok/s`, m.speedFromServer ? "生成速度（服务端 timings）" : "生成速度（前端估算）"));
  if (m.tokens) row.appendChild(metricPill(`📊 ${m.tokens} tokens`, m.promptTokens ? `输入 ${m.promptTokens} / 输出 ${m.tokens} tokens` : "输出 tokens"));
  if (m.finishReason === "length") row.appendChild(metricPill("✂️ 达到长度上限", "finish_reason: length，结果可能不完整", "warn"));
  const actions = document.createElement("div");
  actions.className = "msg-actions";
  const copyBtn = document.createElement("button");
  copyBtn.className = "msg-act-btn";
  copyBtn.textContent = "复制回答";
  copyBtn.disabled = !splitThinking(msg).answer;
  copyBtn.onclick = async () => {
    const ok = await copyText(splitThinking(msg).answer);
    copyBtn.textContent = ok ? "已复制!" : "复制失败";
    setTimeout(() => (copyBtn.textContent = "复制回答"), 1500);
  };
  actions.appendChild(copyBtn);
  row.appendChild(actions);
  return row;
}

const thinkingExpanded = new WeakMap();

function renderMessageContent(bubble, msg) {
  const parts = msg.role === "assistant" ? splitThinking(msg) : { answer: msg.text };
  let details = bubble.querySelector(".thinking-details");
  if (parts.hasThinking) {
    if (!details) {
      details = document.createElement("details");
      details.className = "thinking-details";
      details.open = thinkingExpanded.get(msg) || false;
      details.append(document.createElement("summary"), document.createElement("div"));
      details.lastElementChild.className = "thinking-content";
      details.addEventListener("toggle", () => thinkingExpanded.set(msg, details.open));
      bubble.prepend(details);
    }
    details.firstElementChild.textContent = msg.streaming && !parts.thinkingDone
      ? "正在思考…（点击展开）"
      : !parts.thinkingDone ? "思考过程（未完成，点击展开）" : "思考过程（点击展开）";
    // 纯文本展示模型思考，避免模型输出变成可执行 HTML。
    details.lastElementChild.textContent = parts.thinking || "等待思考内容…";
  } else {
    details?.remove();
  }
  let content = bubble.querySelector(".msg-content-text");
  if (!content) {
    content = document.createElement("div");
    content.className = "msg-content-text";
    bubble.appendChild(content);
  }
  content.innerHTML = formatMarkdown(parts.answer);
  content.hidden = !parts.answer;
  let status = bubble.querySelector(".answer-status");
  if (!status) {
    status = document.createElement("div");
    status.className = "answer-status";
    bubble.appendChild(status);
  }
  status.hidden = !!parts.answer || msg.role !== "assistant";
  status.textContent = msg.streaming ? (parts.hasThinking ? "等待正式回答…" : "等待模型响应…")
    : msg.stopped ? "已停止，尚未生成正式回答。"
    : msg.error ? "未收到正式回答。"
    : msg.metrics?.finishReason === "length" ? "已达到生成长度上限，尚未生成正式回答。请检查板端生成长度和上下文配置。"
    : "模型未返回正式回答。";
}

function renderMessages() {
  const container = $("messagesContainer");
  const welcomeCard = $("welcomeCard");
  const messages = currentMessages();

  Array.from(container.children).forEach(child => {
    if (child.id !== "welcomeCard") child.remove();
  });

  welcomeCard.hidden = messages.length > 0;
  if (!messages.length) return;

  messages.forEach((msg, idx) => {
    const row = document.createElement("div");
    row.className = `message-row ${msg.role}`;
    row.id = `msg-${idx}`;

    const avatar = document.createElement("div");
    avatar.className = "message-avatar";
    avatar.textContent = msg.role === "user" ? "👤" : "⚡";

    const bubbleWrap = document.createElement("div");
    bubbleWrap.className = "message-bubble-wrap";

    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = msg.role === "user" ? "我" : (msg.model || activeModel() || "模型");

    const bubble = document.createElement("div");
    bubble.className = "message-bubble";

    if (msg.imageBase64 || msg.attachment?.kind === "image") {
      const imgThumb = document.createElement("div");
      imgThumb.className = "message-image-thumb";
      const img = document.createElement("img");
      const imageUrl = msg.imageBase64 || msg.attachment.base64;
      img.src = imageUrl;
      img.alt = "输入图片";
      img.addEventListener("click", () => showImageModal(imageUrl));
      imgThumb.appendChild(img);
      bubble.appendChild(imgThumb);
    }

    renderMediaMessage(bubble, msg);
    renderMessageContent(bubble, msg);

    if (msg.errorMessage) {
      const error = document.createElement("div");
      error.className = "message-error";
      error.textContent = `请求失败：${msg.errorMessage}`;
      bubble.appendChild(error);
    }

    if (msg.stopped) {
      const note = document.createElement("div");
      note.className = "msg-stopped-note";
      note.textContent = "（生成已主动停止）";
      bubble.appendChild(note);
    }

    bubbleWrap.appendChild(meta);
    bubbleWrap.appendChild(bubble);
    if (msg.role === "assistant" && msg.metrics) bubbleWrap.appendChild(renderMetrics(msg));

    row.appendChild(avatar);
    row.appendChild(bubbleWrap);
    container.appendChild(row);
  });

  container.scrollTop = container.scrollHeight;
}

function showImageModal(src) {
  $("modalImage").src = src;
  $("imageModal").hidden = false;
}

// ---------- 发送与流式读取 ----------

async function consumeOpenAIStream(response, onData, onLine = () => {}) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventLines = [];
  let finished = false;
  let finishReason = null;
  function dispatch() {
    if (!eventLines.length) return;
    const raw = eventLines.join("\n");
    eventLines = [];
    if (raw.trim() === "[DONE]") { finished = true; return; }
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new Error("模型返回了无效的流式数据"); }
    if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
    if (data.choices?.[0]?.finish_reason) finishReason = data.choices[0].finish_reason;
    onData(data);
  }
  function line(text) {
    text = text.replace(/\r$/, "");
    if (!text) dispatch();
    else if (text.startsWith("data:")) {
      onLine(text);
      eventLines.push(text.slice(5).replace(/^ /, ""));
    }
  }
  try {
    while (!finished) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let end;
      while (!finished && (end = buffer.indexOf("\n")) !== -1) {
        line(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
      }
      if (done) {
        if (!finished) { if (buffer) line(buffer); dispatch(); }
        break;
      }
    }
    if (!finished && !finishReason) throw new Error("数据流意外中断，回复可能不完整");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function readErrorMessage(response) {
  const raw = await response.text().catch(() => "");
  try {
    const json = JSON.parse(raw);
    const message = json.error?.message || json.detail || json.message;
    if (message) return String(message);
  } catch (e) {
    // 非 JSON，多半是 nginx 的错误页
  }
  if (response.status === 413) return "请求体过大（图片或历史消息太多），可新建会话后重试";
  if (response.status === 502) return "nginx 无法连接开发板，请检查 nginx.conf 中的板端地址与 rkllm 服务状态";
  if (response.status === 504) return "等待开发板响应超时";
  const text = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return `HTTP ${response.status}${text ? " · " + text.slice(0, 200) : ""}`;
}

async function sendMessage(kind = "chat") {
  if (state.isGenerating || state.actionBusy || state.uploadPending) return;
  if (!readFeatureSettings()) return;
  saveConfig();

  const input = $("promptInput");
  const text = input.value.trim();
  const attachment = state.currentAttachment;
  if (!text && !attachment) return;
  if (kind === "embedding" && attachment) { toast("生成文本向量时请先移除媒体附件"); return; }

  if (!activeModel()) {
    await fetchModels();
    if (!activeModel()) {
      toast("未从 /v1/models 获取到模型，请检查服务连接后重试");
      return;
    }
  }

  let session = activeSession();
  if (!session) {
    session = createSession();
    setActiveSession(session.id);
  }

  if (kind === "chat" && !Number.isSafeInteger(session.slotId)) { toast("此会话已归档，请先为它分配一个空闲 Slot"); return; }
  if (session.cacheFile && (session.cacheModel !== activeModel() || session.cacheEndpoint !== apiBase())) { toast("已恢复缓存属于其他模型或地址，请先重置上下文或重新恢复"); return; }
  const promptText = text || (attachment?.kind === "audio" ? "请理解这段音频。" : attachment?.kind === "video" ? "请描述这些视频帧。" : "请分析这张图片。");

  // 先构建请求，再把当前消息写入历史，避免重复
  const payload = kind === "embedding" ? { model: state.config.embeddingModel || activeModel(), input: promptText, encoding_format: "float" } : buildOpenAIPayload(promptText, attachment, session.messages, session);
  if (new TextEncoder().encode(JSON.stringify(payload)).length > 48 * 1024 * 1024) { toast("对话与媒体总计超过 48 MB，请清理历史或减少附件"); return; }
  updateInspectorPreviews();

  if (!session.messages.length && session.title === DEFAULT_TITLE) {
    session.title = makeTitle(text || (attachment?.kind === "audio" ? "音频对话" : attachment?.kind === "video" ? "视频帧对话" : ""), !!attachment);
  }
  session.messages.push({ role: "user", text: promptText, attachment });
  const assistantMsg = { role: "assistant", text: "", reasoning: "", streaming: true, model: payload.model, metrics: null };
  session.messages.push(assistantMsg);
  const assistantMsgIdx = session.messages.length - 1;
  session.updatedAt = Date.now();
  persistSession(session);

  input.value = "";
  input.style.height = "auto";
  $("tokenEstimate").textContent = "0 tokens";
  clearAttachment();

  state.isGenerating = true;
  state.paused = false;
  state.requestContext = { model: payload.model, slot: session.slotId, base: apiBase(), key: state.config.apiKey, kind, sessionId: session.id };
  state.generatingSessionId = session.id;
  state.abortController = new AbortController();
  $("btnSend").hidden = true;
  $("btnStopGen").hidden = false;

  renderSessionList();
  renderMessages();
  const latestBubble = $(`msg-${assistantMsgIdx}`)?.querySelector(".message-bubble");
  if (latestBubble) latestBubble.classList.add("typing-cursor");

  const startTime = performance.now();
  let firstTokenTime = null;
  let receivedChunks = 0;
  let finishReason = null;
  let usage = null;
  let timings = null;
  streamLog = "";

  try {
    const response = await fetch(`${state.requestContext.base}/${kind === "embedding" ? "embeddings" : "chat/completions"}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders() },
      body: JSON.stringify(payload),
      signal: state.abortController.signal
    });

    if (!response.ok) throw new Error(await readErrorMessage(response));

    if (payload.stream) {
      await consumeOpenAIStream(response, data => {
        if (data.usage) usage = data.usage;
        if (data.timings) timings = data.timings;
        const choice = data.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        const delta = choice?.delta || {};
        const content = typeof delta.content === "string" ? delta.content : "";
        const reasoning = typeof delta.reasoning_content === "string" ? delta.reasoning_content : "";
        if (content || reasoning) {
          if (firstTokenTime === null) firstTokenTime = performance.now();
          assistantMsg.text += content;
          assistantMsg.reasoning += reasoning;
          receivedChunks++;
          const bubble = $(`msg-${assistantMsgIdx}`)?.querySelector(".message-bubble");
          if (bubble) renderMessageContent(bubble, assistantMsg);
          const container = $("messagesContainer");
          container.scrollTop = container.scrollHeight;
        }
      }, line => {
        streamLog += line + "\n";
        $("codeStream").textContent = streamLog.slice(-3000);
      });
      if (!assistantMsg.text && !assistantMsg.reasoning) throw new Error("模型返回了空回复");
    } else {
      const data = await response.json();
      const choice = data.choices?.[0];
      if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
      if (kind === "embedding") {
        const vector = data.data?.[0]?.embedding;
        if (!Array.isArray(vector) || !vector.length || vector.some(x => !Number.isFinite(x))) throw new Error("服务未返回有效文本向量，请确认加载了 Embedding 模型");
        assistantMsg.embedding = vector;
        assistantMsg.text = `已生成 ${vector.length} 维文本向量。`;
      } else assistantMsg.text = typeof choice?.message?.content === "string" ? choice.message.content : "";
      assistantMsg.reasoning = typeof choice?.message?.reasoning_content === "string" ? choice.message.reasoning_content : "";
      if (!assistantMsg.text && !assistantMsg.reasoning) throw new Error("模型返回了空回复");
      finishReason = choice?.finish_reason || null;
      usage = data.usage || null;
      timings = data.timings || null;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      assistantMsg.stopped = true;
    } else {
      assistantMsg.error = true;
      assistantMsg.errorMessage = err.message;
    }
  } finally {
    assistantMsg.streaming = false;
    if (!assistantMsg.error) {
      const totalSec = (performance.now() - startTime) / 1000;
      const tokens = usage?.completion_tokens || receivedChunks || null;
      const genSec = firstTokenTime ? (performance.now() - firstTokenTime) / 1000 : totalSec;
      const serverSpeed = timings?.predicted_per_second;
      assistantMsg.metrics = {
        elapsed: totalSec.toFixed(2),
        ttft: firstTokenTime ? Math.round(firstTokenTime - startTime) : null,
        tokens,
        promptTokens: usage?.prompt_tokens || null,
        speed: serverSpeed ? serverSpeed.toFixed(1) : (tokens && genSec > 0 ? (tokens / genSec).toFixed(1) : null),
        speedFromServer: !!serverSpeed,
        finishReason
      };
    }

    if (kind === "chat" && !assistantMsg.error && !assistantMsg.stopped) state.slotOwners.set(session.slotId, session.id);
    else if (kind === "chat") state.slotOwners.delete(session.slotId);
    state.isGenerating = false;
    state.requestContext = null;
    state.paused = false;
    state.generatingSessionId = null;
    state.abortController = null;
    $("btnSend").hidden = false;
    $("btnStopGen").hidden = true;

    session.updatedAt = Date.now();
    persistSession(session);
    renderSessionList();
    renderMessages();
  }
}

// ---------- 初始化 ----------

async function initApp() {
  loadStoredConfig();
  syncUIFromConfig();

  try {
    if (localStorage.getItem(SIDEBAR_KEY) === "1") $("sessionSidebar").classList.add("collapsed");
  } catch (e) {
    // 忽略异常
  }

  await initSessions();
  updateInspectorPreviews();
  checkServerHealth();

  // 会话管理
  $("btnNewSession").addEventListener("click", newSession);
  $("btnToggleSessions").addEventListener("click", toggleSidebar);
  $("btnClearHistory").addEventListener("click", clearCurrentSession);

  // 发送 / 停止
  initWorkbenchFeatures();
  $("chatForm").addEventListener("submit", (e) => {
    e.preventDefault();
    sendMessage();
  });
  $("btnStopGen").addEventListener("click", stopGeneration);

  // 输入框自适应高度与 Enter 发送
  const promptInput = $("promptInput");
  promptInput.addEventListener("input", () => {
    promptInput.style.height = "auto";
    promptInput.style.height = Math.min(promptInput.scrollHeight, 160) + "px";
    $("tokenEstimate").textContent = `~${Math.round(promptInput.value.length * 0.7)} tokens`;
    updateInspectorPreviews();
  });
  promptInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  // 抽屉打开/关闭
  const settingsDrawer = $("settingsDrawer");
  const inspectorDrawer = $("inspectorDrawer");
  $("btnToggleSettings").addEventListener("click", () => {
    settingsDrawer.classList.toggle("open");
    inspectorDrawer.classList.remove("open");
  });
  $("btnCloseSettings").addEventListener("click", () => settingsDrawer.classList.remove("open"));
  $("btnToggleInspector").addEventListener("click", () => {
    inspectorDrawer.classList.toggle("open");
    settingsDrawer.classList.remove("open");
    updateInspectorPreviews();
  });
  $("btnCloseInspector").addEventListener("click", () => inspectorDrawer.classList.remove("open"));

  // 设置表单改动同步
  [
    "apiKeyInput", "streamToggle", "systemPromptInput"
  ].forEach(id => {
    $(id).addEventListener("input", syncConfigFromUI);
    $(id).addEventListener("change", syncConfigFromUI);
  });
  // 地址改动后重新探测并拉取模型
  $("baseUrlInput").addEventListener("input", syncConfigFromUI);
  $("baseUrlInput").addEventListener("change", () => {
    syncConfigFromUI();
    state.slotOwners.clear();
    $("baseUrlInput").value = state.config.baseUrl;
    checkServerHealth();
  });
  $("apiKeyInput").addEventListener("change", fetchModels);

  $("btnTestConn").addEventListener("click", checkServerHealth);
  $("healthPill").addEventListener("click", checkServerHealth);
  $("btnRefreshModels").addEventListener("click", fetchModels);

  // 图片上传 (点击、拖拽、剪贴板粘贴)
  const filePicker = $("filePicker");
  $("btnAttachImage").addEventListener("click", () => filePicker.click());
  filePicker.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) attachImage(file, file.name);
  });
  $("btnRemoveAttachment").addEventListener("click", clearAttachment);

  window.addEventListener("dragover", (e) => e.preventDefault());
  window.addEventListener("drop", (e) => {
    e.preventDefault();
    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith("image/")) attachImage(file, file.name);
  });

  window.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.type.startsWith("image/")) {
        attachImage(item.getAsFile(), "剪贴板截图.png");
        break;
      }
    }
  });

  // 快速载入 demo.jpg 示例图（nginx 映射到项目根目录）
  async function loadDemoImage(promptText = "请详细分析这张图片的内容。") {
    try {
      const res = await fetch("demo.jpg");
      if (!res.ok) throw new Error("无法获取 demo.jpg");
      await attachImage(await res.blob(), "demo.jpg");
      $("promptInput").value = promptText;
      $("promptInput").focus();
      updateInspectorPreviews();
    } catch (e) {
      toast("未找到示例图片 demo.jpg，请自行上传图片");
    }
  }

  $("btnQuickDemo").addEventListener("click", () => loadDemoImage());
  $("btnLoadDemoVl").addEventListener("click", () => loadDemoImage("请用中文全面描述这张画面的主要内容、构图和光影细节。"));
  $("btnLoadDemoOcr").addEventListener("click", () => loadDemoImage("请精确提取并按顺序列出图片中的所有文字，保持排版格式。"));
  $("btnLoadDemoDetail").addEventListener("click", () => loadDemoImage("分析画面中存在哪些主要物体，以及它们各自的相对空间几何位置。"));

  document.querySelectorAll(".starter-btn[data-text], .chip-btn[data-insert]").forEach(btn => {
    btn.addEventListener("click", () => {
      $("promptInput").value = btn.dataset.text || btn.dataset.insert;
      $("promptInput").focus();
      updateInspectorPreviews();
    });
  });

  // API Inspector 子 Tab 切换
  document.querySelectorAll(".subtab-btn").forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".subtab-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".subtab-content").forEach(c => c.classList.remove("active"));
      btn.classList.add("active");
      const targetPane = $(`pane${btn.dataset.subtab.charAt(0).toUpperCase() + btn.dataset.subtab.slice(1)}`);
      if (targetPane) targetPane.classList.add("active");
    });
  });

  bindCopyButton("btnCopyPayload", () => $("codePayload").textContent, "复制 JSON");
  bindCopyButton("btnCopyPython", () => $("codePython").textContent, "复制代码");
  bindCopyButton("btnCopyCurl", () => $("codeCurl").textContent, "复制 cURL");
  $("btnClearStreamLog").addEventListener("click", () => {
    streamLog = "";
    $("codeStream").textContent = "// 已清空原始流记录";
  });

  $("btnCloseModal").addEventListener("click", () => ($("imageModal").hidden = true));
}

window.addEventListener("DOMContentLoaded", initApp);

// ---------- 集成到聊天工作台的模型能力 ----------
function parseSlotIds(value) {
  const values = String(value).split(/[,，\s]+/).filter(Boolean);
  if (!values.length || values.some(x=>!/^\d+$/.test(x) || !Number.isSafeInteger(Number(x)))) throw new Error("Slot 列表请填写非负整数，例如 0,1");
  return [...new Set(values.map(Number))].sort((a,b)=>a-b);
}
function registeredSlotList() {
  try { return parseSlotIds(state.config.registeredSlots); } catch { return [0]; }
}
function freeSlot() {
  return registeredSlotList().find(slot=>!state.sessions.some(session=>session.slotId === slot)) ?? null;
}
function chatOptions(session) {
  const c = state.config;
  const options = { id_slot: Number.isSafeInteger(session?.slotId) ? session.slotId : 0, cache_prompt: !!session?.cacheFile };
  if (session?.cacheFile) options.load_kvcache_path = session.cacheFile;
  if (c.thinkingMode === 'on' || c.thinkingMode === 'off') options.chat_template_kwargs = { enable_thinking: c.thinkingMode === 'on' };
  if (c.generationLimit !== '' && c.generationLimit != null) options.n_predict = Number(c.generationLimit);
  if (c.samplingEnabled) Object.assign(options, c.sampling);
  if (c.checkpointEnabled) Object.assign(options, c.checkpoint);
  if (c.tieEmbedding === '0' || c.tieEmbedding === '1') options.tie_word_embedding = Number(c.tieEmbedding);
  if (Array.isArray(session?.lora) && session.loraModel === activeModel() && session.loraEndpoint === apiBase()) options.lora = session.lora;
  return options;
}
const samplingFields = ['temperature','top_p','top_k','repeat_penalty','frequency_penalty','presence_penalty'];
const checkpointFields = ['checkpoint_start_pos','checkpoint_interval','max_checkpoint_count','checkpoint_tail_overwrite'];
function syncFeatureSettings() {
  const c = state.config;
  $('thinkingModeSelect').value = ['auto','off','on'].includes(c.thinkingMode) ? c.thinkingMode : 'auto';
  $('generationLimitInput').value = c.generationLimit ?? '';
  $('registeredSlotsInput').value = registeredSlotList().join(',');
  $('samplingToggle').checked = !!c.samplingEnabled;
  $('checkpointToggle').checked = !!c.checkpointEnabled;
  $('tieEmbeddingSelect').value = c.tieEmbedding || 'auto';
  $('embeddingModelInput').value = c.embeddingModel || '';
  for (const key of samplingFields) $(`option-${key}`).value = c.sampling?.[key] ?? DEFAULT_CONFIG.sampling[key];
  for (const key of checkpointFields) $(`option-${key}`).value = c.checkpoint?.[key] ?? DEFAULT_CONFIG.checkpoint[key];
  $('samplingFields').disabled = !c.samplingEnabled;
  $('checkpointFields').disabled = !c.checkpointEnabled;
}
function readFeatureSettings() {
  try {
    const slots = parseSlotIds($('registeredSlotsInput').value);
    if (state.sessions.some(session=>Number.isSafeInteger(session.slotId) && !slots.includes(session.slotId))) throw new Error('要移除的 Slot 仍绑定会话，请先归档该会话');
    const limit = $('generationLimitInput').value.trim();
    if (limit && (!Number.isSafeInteger(Number(limit)) || Number(limit) < 1)) throw new Error('生成上限应为正整数，留空使用板端默认');
    const sampling = {}, checkpoint = {};
    for (const key of samplingFields) {
      const value = Number($(`option-${key}`).value);
      if (!Number.isFinite(value) || !$(`option-${key}`).value.trim()) throw new Error(`${key} 必须是数值`);
      sampling[key] = value;
    }
    for (const key of checkpointFields) {
      const value = Number($(`option-${key}`).value);
      if (!Number.isSafeInteger(value) || value < 0 || !$(`option-${key}`).value.trim()) throw new Error(`${key} 必须是非负整数`);
      checkpoint[key] = value;
    }
    if (![0,1].includes(checkpoint.checkpoint_tail_overwrite)) throw new Error('尾部检查点覆盖只能是 0 或 1');
    Object.assign(state.config, {
      thinkingMode: $('thinkingModeSelect').value, generationLimit: limit, registeredSlots: slots.join(','),
      samplingEnabled: $('samplingToggle').checked, sampling,
      checkpointEnabled: $('checkpointToggle').checked, checkpoint,
      tieEmbedding: $('tieEmbeddingSelect').value, embeddingModel: $('embeddingModelInput').value.trim()
    });
    $('samplingFields').disabled = !state.config.samplingEnabled;
    $('checkpointFields').disabled = !state.config.checkpointEnabled;
    renderSessionTools();
    return true;
  } catch(error) { toast(error.message); return false; }
}
function renderSessionTools() {
  const session = activeSession();
  if (state.pendingCacheOperation && state.pendingCacheOperation.sessionId !== session?.id) { $('cacheOperationForm').hidden = true; state.pendingCacheOperation = null; }
  const bound = Number.isSafeInteger(session?.slotId);
  $('sessionTitle').textContent = session?.title || DEFAULT_TITLE;
  $('sessionSlotBadge').textContent = bound ? `Slot ${session.slotId}` : '已归档';
  $('contextModeLabel').textContent = session?.cacheFile ? `已恢复：${session.cacheFile}` : '使用本会话历史';
  $('contextModeLabel').title = session?.cacheFile ? '后续请求从此快照恢复，并附加恢复后发生的对话' : '每次按本会话历史重建上下文，避免不同会话互相影响';
  const busy = state.isGenerating || state.actionBusy || state.uploadPending;
  $('btnNewSession').disabled = busy || freeSlot() === null;
  $('btnNewSession').title = freeSlot() === null ? '已登记的 Slot 已占满，请归档会话或登记板端已有的其他 Slot' : '创建会话并绑定空闲 Slot';
  $('btnArchiveSession').disabled = busy || !bound;
  $('btnActivateSession').hidden = bound;
  $('btnActivateSession').disabled = busy || freeSlot() === null;
  for (const id of ['btnSaveCache','btnLoadCache','btnResetContext']) $(id).disabled = busy || !bound;
  $('btnPauseGen').hidden = !state.isGenerating || state.requestContext?.kind !== 'chat';
  $('btnPauseGen').textContent = state.paused ? '继续' : '暂停';
  $('btnPauseGen').disabled = state.controlBusy;
  $('btnStopGen').disabled = state.controlBusy;
  $('btnEmbedding').disabled = busy;
  for (const el of document.querySelectorAll('#settingsDrawer input, #settingsDrawer select, #settingsDrawer textarea')) el.disabled = state.isGenerating || state.actionBusy;
  if (!state.isGenerating && !state.actionBusy) {
    $('samplingFields').disabled = !state.config.samplingEnabled;
    $('checkpointFields').disabled = !state.config.checkpointEnabled;
  }
  for (const el of document.querySelectorAll('#cacheOperationForm input, #cacheOperationForm button')) el.disabled = busy;
  for (const id of ['btnRefreshLora','btnApplyLora']) $(id).disabled = busy || !bound;
  $('sessionStorageHint').textContent = `活跃 ${state.sessions.filter(s=>Number.isSafeInteger(s.slotId)).length} / 已登记 ${registeredSlotList().length} 个 Slot · 其余为历史记录`;
}
function archiveCurrentSession() {
  if (guardGenerating()) return;
  const session = activeSession();
  if (!session || !Number.isSafeInteger(session.slotId)) return;
  state.slotOwners.delete(session.slotId);
  session.slotId = null;
  persistSession(session);
  newSession();
  toast('已归档旧记录，并为新会话分配空闲 Slot');
}
function activateCurrentSession() {
  if (guardGenerating()) return;
  const session = activeSession(), slot = freeSlot();
  if (!session || slot === null) { toast('没有空闲 Slot'); return; }
  session.slotId = slot;
  persistSession(session); renderSessionList(); updateInspectorPreviews();
}
async function callBackend(method, path, body, target = null) {
  const session = activeSession();
  const context = target || { model: activeModel(), slot: session?.slotId, base: apiBase(), key: state.config.apiKey };
  if (!context.model) throw new Error('尚未获取到模型，请先检查连接');
  if (!Number.isSafeInteger(context.slot)) throw new Error('当前会话未绑定 Slot');
  const request = buildToolkitRequest({method,path},body,context.slot,context.base,location.href,context.key);
  const response = await fetch(request.url,{...request.options,signal:AbortSignal.timeout(/\/(pause|resume|interrupt)$/.test(path) ? 10000 : 60000)});
  let result;
  await readToolkitResponse(response,event=>{result=event.data;});
  if (result?.success === false) throw new Error(result.error?.message || result.message || '板端操作未成功');
  return result;
}
function showSessionStatus(text, isError = false) {
  $('sessionActionStatus').textContent = text;
  $('sessionActionStatus').classList.toggle('error',isError);
}
async function cacheOperation(action, requestedPath = null) {
  if (guardGenerating()) return;
  const session = activeSession();
  if (!Number.isSafeInteger(session?.slotId)) return;
  if (action === 'save' && state.slotOwners.get(session.slotId) !== session.id) {
    showSessionStatus('请先在当前会话完成一次对话或恢复缓存，再保存该会话的缓存。',true); return;
  }
  if (requestedPath === null) {
    state.pendingCacheOperation = {action,sessionId:session.id,model:activeModel(),base:apiBase()};
    $('cacheFileInput').value = session.cacheFile || `/data/kvcache/${session.id}.kv`;
    $('cacheOperationSubmit').textContent = action === 'save' ? '保存到板端文件' : '恢复此缓存';
    $('cacheOperationNote').textContent = action === 'save' ? '请填写板端绝对路径，目录需存在；同名文件可能被覆盖。' : `将覆盖 ${activeModel()} 的 Slot ${session.slotId} 上下文；旧页面记录会保留，后续对话从快照继续。`;
    $('cacheOperationForm').hidden = false;
    $('cacheFileInput').focus();
    return;
  }
  const pending = state.pendingCacheOperation;
  if (!pending || pending.sessionId !== session.id || pending.model !== activeModel() || pending.base !== apiBase()) { showSessionStatus('会话或连接已变更，请重新选择缓存操作。',true); return; }
  const path = requestedPath.trim();
  if (!path.startsWith('/')) { showSessionStatus('请填写开发板上的绝对路径。',true); return; }
  state.actionBusy = true; renderSessionTools(); showSessionStatus('正在请求板端缓存操作…');
  try {
    await callBackend('POST',`/slots/{slot_id}/kvcache/${action}`,{model:activeModel(),path});
    if (action === 'load') {
      session.cacheFile = path; session.cacheBoundary = session.messages.length;
      session.cacheModel = activeModel(); session.cacheEndpoint = apiBase();
      state.slotOwners.set(session.slotId,session.id); persistSession(session); updateInspectorPreviews();
    }
    $('cacheOperationForm').hidden = true;
    state.pendingCacheOperation = null;
    showSessionStatus(action === 'save' ? `已保存到 ${path}` : `已恢复 ${path}，后续对话将从此快照继续`);
  } catch(error) { showSessionStatus(error.message,true); }
  finally { state.actionBusy = false; renderSessionTools(); }
}
async function resetSessionContext() {
  if (guardGenerating()) return;
  const session = activeSession();
  if (!session || !(await askWorkspace('清空当前会话的页面消息，并在下次发送时重建板端上下文？'))) return;
  if (guardGenerating() || activeSession()?.id !== session.id) return;
  session.messages = []; session.cacheFile = null; session.cacheBoundary = 0;
  state.slotOwners.delete(session.slotId); persistSession(session);
  clearAttachment(); renderMessages(); renderSessionList(); updateInspectorPreviews();
  showSessionStatus('页面消息已清空；板端缓存将在下一次发送时重置。');
}
async function pauseOrResume() {
  const target = state.requestContext;
  if (!target || state.controlBusy || target.kind !== 'chat') return;
  state.controlBusy = true; renderSessionTools();
  const action = state.paused ? 'resume' : 'pause';
  try {
    await callBackend('POST',`/slots/{slot_id}/${action}`,{model:target.model},target);
    if (state.requestContext === target) { state.paused = action === 'pause'; showSessionStatus(state.paused ? '当前生成已暂停' : '当前生成已继续'); }
  } catch(error) { showSessionStatus(`${action === 'pause' ? '暂停' : '继续'}失败：${error.message}（板端暂停/继续要求至少 2 个 Slot）`,true); }
  finally { state.controlBusy = false; renderSessionTools(); }
}
async function stopGeneration() {
  const target = state.requestContext, controller = state.abortController;
  if (!target || state.controlBusy) return;
  state.controlBusy = true; renderSessionTools();
  try {
    if (target.kind === 'chat') await callBackend('POST','/slots/{slot_id}/interrupt',{model:target.model},target);
    showSessionStatus('已停止当前请求');
  } catch(error) { showSessionStatus(`已断开请求；板端打断返回：${error.message}`,true); }
  finally { controller?.abort(); state.controlBusy = false; renderSessionTools(); }
}
async function refreshLora() {
  if (guardGenerating()) return;
  const session = activeSession();
  state.actionBusy = true; renderSessionTools(); $('loraStatus').textContent = '正在查询当前 Slot…';
  try {
    const data = await callBackend('GET','/lora-adapters',{model:activeModel(),id_slot:session.slotId});
    if (!Array.isArray(data)) throw new Error('LoRA 查询返回格式无效');
    state.loraAdapters = data;
    $('loraList').replaceChildren();
    for (const adapter of data) {
      const row = document.createElement('label'); row.className = 'lora-row';
      const name = document.createElement('span'); name.textContent = adapter.name;
      const input = document.createElement('input'); input.type = 'number'; input.step = '0.1'; input.value = adapter.scale ?? 0;
      input.className = 'form-control'; input.dataset.loraName = adapter.name;
      row.append(name,input); $('loraList').append(row);
    }
    $('loraStatus').textContent = data.length ? `已读取 Slot ${session.slotId} 的 ${data.length} 个适配器` : '当前模型没有已加载的 LoRA 适配器';
    $('loraList').dataset.sessionId = session.id;
    $('loraList').dataset.model = activeModel(); $('loraList').dataset.base = apiBase();
  } catch(error) { $('loraStatus').textContent = error.message; $('loraList').replaceChildren(); }
  finally { state.actionBusy = false; renderSessionTools(); }
}
async function applyLora() {
  if (guardGenerating()) return;
  const session = activeSession();
  if ($('loraList').dataset.sessionId !== session?.id || $('loraList').dataset.model !== activeModel() || $('loraList').dataset.base !== apiBase() || !state.loraAdapters.length) { $('loraStatus').textContent = '请先查询当前会话的适配器'; return; }
  const lora = [...$('loraList').querySelectorAll('input')].map(input=>({name:input.dataset.loraName,scale:Number(input.value)}));
  if (lora.some(item=>!Number.isFinite(item.scale))) { $('loraStatus').textContent = '权重比例必须是数值'; return; }
  state.actionBusy = true; renderSessionTools();
  try {
    await callBackend('POST','/lora-adapters',{model:activeModel(),id_slot:session.slotId,lora});
    session.lora = lora; session.loraModel = activeModel(); session.loraEndpoint = apiBase();
    persistSession(session); updateInspectorPreviews();
    $('loraStatus').textContent = '已应用到当前 Slot，后续本会话请求也会使用这些比例';
  } catch(error) { $('loraStatus').textContent = error.message; }
  finally { state.actionBusy = false; renderSessionTools(); }
}
async function attachAudio(file) {
  if (guardGenerating()) return;
  state.uploadPending = true; renderSessionTools();
  try {
    if (!/\.wav$/i.test(file.name) || file.size > 24 * 1024 * 1024) throw new Error('请上传不超过 24 MB 的 WAV 文件');
    const base64 = await fileDataUrl(file);
    state.currentAttachment = {kind:'audio',base64,name:file.name,size:formatSize(file.size)};
    showMediaAttachment();
  } catch(error) { toast(error.message); }
  finally { state.uploadPending = false; renderSessionTools(); }
}
async function attachFrames(files) {
  if (guardGenerating()) return;
  state.uploadPending = true; renderSessionTools();
  try {
    const sorted = [...files].sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));
    if (!sorted.length || sorted.length > 32 || sorted.reduce((s,f)=>s+f.size,0) > 24 * 1024 * 1024) throw new Error('最多 32 帧，总大小不能超过 24 MB');
    const frames = [];
    for (const file of sorted) frames.push((await prepareImage(file)).dataUrl);
    state.currentAttachment = {kind:'video',frames,name:`${frames.length} 帧视频图像`,size:'按文件名排序',frameNames:sorted.map(f=>f.name)};
    showMediaAttachment();
  } catch(error) { toast(error.message); }
  finally { state.uploadPending = false; renderSessionTools(); }
}
function fileDataUrl(file) { return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('文件读取失败'));reader.readAsDataURL(file);}); }
function showMediaAttachment() {
  const attachment = state.currentAttachment;
  $('attachmentThumb').hidden = attachment.kind === 'audio';
  $('attachmentThumb').src = attachment.kind === 'audio' ? '' : attachment.kind === 'video' ? attachment.frames[0] : attachment.base64;
  $('attachmentName').textContent = attachment.name;
  $('attachmentMeta').textContent = attachment.size;
  $('attachmentBar').hidden = false;
  updateInspectorPreviews();
}
function renderMediaMessage(bubble, msg) {
  const attachment = msg.attachment;
  if (attachment?.kind === 'audio') {
    const audio = document.createElement('audio'); audio.controls = true; audio.src = attachment.base64; audio.className = 'message-audio'; bubble.append(audio);
  }
  if (attachment?.kind === 'video') {
    const strip = document.createElement('div'); strip.className = 'frame-strip';
    attachment.frames.forEach((src,index)=>{const image=document.createElement('img');image.src=src;image.alt=attachment.frameNames?.[index] || `第 ${index+1} 帧`;image.addEventListener('click',()=>showImageModal(src));strip.append(image);});
    bubble.append(strip);
  }
  if (msg.embedding) {
    const details = document.createElement('details');
    const title = document.createElement('summary'); title.textContent = '查看向量前 16 维';
    const code = document.createElement('pre'); code.textContent = JSON.stringify(msg.embedding.slice(0,16));
    const copy = document.createElement('button'); copy.type='button';copy.className='btn-sm';copy.textContent='复制完整向量';
    copy.addEventListener('click',async()=>{copy.textContent=await copyText(JSON.stringify(msg.embedding))?'已复制':'复制失败';});
    details.append(title,code); bubble.append(details,copy);
  }
}
function initWorkbenchFeatures() {
  $('workspaceConfirmInput').addEventListener('keydown',event=>{if(event.key === 'Enter'){event.preventDefault();$('workspaceConfirm').close('ok');}});
  $('btnArchiveSession').addEventListener('click',archiveCurrentSession);
  $('btnActivateSession').addEventListener('click',activateCurrentSession);
  $('cacheOperationForm').addEventListener('submit',event=>{event.preventDefault();if(state.pendingCacheOperation) cacheOperation(state.pendingCacheOperation.action,$('cacheFileInput').value);});
  $('cacheOperationCancel').addEventListener('click',()=>{$('cacheOperationForm').hidden=true;state.pendingCacheOperation=null;});
  $('btnSaveCache').addEventListener('click',()=>cacheOperation('save'));
  $('btnLoadCache').addEventListener('click',()=>cacheOperation('load'));
  $('btnResetContext').addEventListener('click',resetSessionContext);
  $('btnPauseGen').addEventListener('click',pauseOrResume);
  $('btnRefreshLora').addEventListener('click',refreshLora);
  $('btnApplyLora').addEventListener('click',applyLora);
  $('btnAttachAudio').addEventListener('click',()=>$('audioPicker').click());
  $('btnAttachFrames').addEventListener('click',()=>$('videoPicker').click());
  $('audioPicker').addEventListener('change',event=>{if(event.target.files[0])attachAudio(event.target.files[0]);});
  $('videoPicker').addEventListener('change',event=>attachFrames(event.target.files));
  $('btnEmbedding').addEventListener('click',()=>sendMessage('embedding'));
  for (const id of ['thinkingModeSelect','generationLimitInput','registeredSlotsInput','samplingToggle','checkpointToggle','tieEmbeddingSelect','embeddingModelInput',...samplingFields.map(k=>'option-'+k),...checkpointFields.map(k=>'option-'+k)]) {
    $(id).addEventListener('input',syncConfigFromUI);
    $(id).addEventListener('change',syncConfigFromUI);
  }
  renderSessionTools();
}

function askWorkspace(message, initialValue = undefined) {
  const dialog = $('workspaceConfirm');
  if (dialog.open) return Promise.resolve(null);
  $('workspaceConfirmText').textContent = message;
  $('workspaceConfirmInput').hidden = initialValue === undefined;
  $('workspaceConfirmInput').value = initialValue ?? '';
  dialog.returnValue = '';
  return new Promise(resolve=>{
    dialog.onclose = ()=>resolve(dialog.returnValue === 'ok' ? (initialValue === undefined ? true : $('workspaceConfirmInput').value) : null);
    $('workspaceConfirmYes').onclick = ()=>dialog.close('ok');
    $('workspaceConfirmNo').onclick = ()=>dialog.close('cancel');
    dialog.showModal();
    (initialValue === undefined ? $('workspaceConfirmNo') : $('workspaceConfirmInput')).focus();
  });
}
