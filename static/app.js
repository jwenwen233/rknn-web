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
const PANEL_KEY = "rkllm_studio_side_panel";
const THEME_KEY = "rkllm_studio_theme";
const VIEWS = ["chat", "embed", "console"];

function showView(view, updateHash = true) {
  if (!VIEWS.includes(view)) view = "chat";
  document.querySelectorAll(".view-tab").forEach(tab => {
    const on = tab.dataset.view === view;
    tab.classList.toggle("active", on);
    tab.setAttribute("aria-selected", String(on));
  });
  document.querySelectorAll("[data-view-panel]").forEach(panel => {
    const on = panel.dataset.viewPanel === view;
    panel.hidden = !on;
    panel.classList.toggle("active", on);
  });
  document.body.dataset.view = view;
  if (updateHash && location.hash.slice(1) !== view) history.replaceState(null, "", view === "chat" ? location.pathname + location.search : `#${view}`);
  window.dispatchEvent(new CustomEvent("studio:view", { detail: view }));
}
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
  nKeep: "",
  samplingEnabled: false,
  sampling: { temperature: 0.8, top_p: 0.9, top_k: 40, repeat_penalty: 1.1, frequency_penalty: 0, presence_penalty: 0 },
  checkpointEnabled: false,
  checkpoint: { checkpoint_start_pos: 128, checkpoint_interval: 128, max_checkpoint_count: 2, checkpoint_tail_overwrite: 1 },
  tieEmbedding: "auto",
  embeddingModel: "",
  model: "",
  resumeDir: "/data/kvcache",
  systemPrompt: "你是一个由 RKLLM 驱动的高性能智能助手，擅长视觉理解与文字对话，回答清晰、准确且富于条理。"
};

// 全局状态
const state = {
  sessions: [], // { id, title, createdAt, updatedAt, messages: [{ role, text, imageBase64?, model?, metrics?, error?, stopped? }] }
  activeSessionId: null,
  generatingSessionId: null,
  attachments: [], // 待发送附件，每种 kind 最多一个：{ kind: image|audio|video, base64?, frames?, name, size }
  isGenerating: false,
  autoFollow: true, // 消息列表是否跟随新内容滚到底部
  abortController: null,
  actionBusy: false,
  uploadPending: false,
  controlBusy: false,
  requestContext: null,
  paused: false,
  slotOwners: new Map(),
  loraAdapters: [],
  models: [], // 来自 /v1/models 的 id 列表
  modelList: [],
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
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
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
    console.warn("读取本地配置失败", e);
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

// 多模型加载（--params-file）时由用户选择；单模型时就是唯一的那个
function activeModel() {
  return state.models.includes(state.config.model) ? state.config.model : state.models[0] || null;
}

function selectModel(id) {
  if (id === activeModel() || !state.models.includes(id)) return;
  if (guardGenerating()) { renderModelInfo(); return; }
  state.config.model = id;
  saveConfig();
  state.slotOwners.clear(); // 每个模型有独立的 Slot，切换后需重建上下文
  state.modelMeta = state.modelList.find(m => m?.id === id)?.meta || null;
  renderModelInfo();
  renderSessionList();
  updateInspectorPreviews();
  window.dispatchEvent(new CustomEvent("studio:models", { detail: state.models }));
  toast(`后续请求使用模型 ${id}`);
}

async function fetchModels() {
  try {
    const res = await fetch(`${apiBase()}/models`, { headers: authHeaders(), signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : [];
    const nextModels = list.map(m => m?.id).filter(Boolean).map(String);
    const previous = activeModel();
    state.models = nextModels;
    state.modelList = list;
    if (activeModel() !== previous) state.slotOwners.clear();
    state.modelMeta = list.find(m => m?.id === activeModel())?.meta || null;
  } catch (err) {
    console.warn("获取模型列表失败", err);
    state.models = [];
    state.modelList = [];
    state.modelMeta = null;
  }
  renderModelInfo();
  updateInspectorPreviews();
  window.dispatchEvent(new CustomEvent("studio:models", { detail: state.models }));
  return state.models;
}

function renderModelInfo() {
  const model = activeModel();
  $("activeModelLabel").textContent = model || "未获取到模型";
  $("currentModelTag").classList.toggle("unknown", !model);
  const select = $("modelSelect");
  select.replaceChildren(...state.models.map(id => new Option(id, id, false, id === model)));
  select.hidden = state.models.length < 2;
  $("activeModelLabel").hidden = state.models.length >= 2;

  renderModelMeta();
  const list = $("modelList");
  list.replaceChildren();
  if (!state.models.length) {
    const empty = document.createElement("span");
    empty.className = "model-empty";
    empty.textContent = "未获取到模型，请检查服务连接";
    list.appendChild(empty);
    return;
  }
  state.models.forEach(id => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = id === model ? "model-chip active" : "model-chip";
    chip.textContent = id;
    chip.title = id === model ? "请求将使用此模型" : "切换到此模型（多模型加载时 model 字段必填）";
    chip.setAttribute("aria-pressed", String(id === model));
    chip.addEventListener("click", () => selectModel(id));
    list.appendChild(chip);
  });
}

function formatCount(n) {
  if (!Number.isFinite(n)) return null;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}K`;
  return String(n);
}

// /v1/models 的 meta 只描述模型文件，不代表板端 ctx-size 或采样配置
function renderModelMeta() {
  const box = $("modelMeta");
  const meta = state.modelMeta;
  box.replaceChildren();
  const rows = meta ? [
    ["参数量", formatCount(meta.n_params)],
    ["文件大小", Number.isFinite(meta.size) ? formatSize(meta.size) : null],
    ["训练上下文", formatCount(meta.n_ctx_train)],
    ["嵌入维度", meta.n_embd],
    ["词表", formatCount(meta.n_vocab)],
  ].filter(([, v]) => v != null && v !== "") : [];
  box.hidden = !rows.length;
  for (const [k, v] of rows) {
    const dt = document.createElement("dt"); dt.textContent = k;
    const dd = document.createElement("dd"); dd.textContent = v;
    box.append(dt, dd);
  }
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
  renderMessages({ follow: true });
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
  renderMessages({ follow: true });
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
  // interrupt 保存时官方会额外生成 xxx.kv.json 状态文件
  const resumePath = session.messages.at(-1)?.resume?.path;
  const boardFiles = [session.cacheSource === 'archive' && session.cacheFile, resumePath, resumePath && `${resumePath}.json`].filter(Boolean);
  const fileNote = boardFiles.length ? `\n板端文件不会被删除（官方没有删除接口），需要时请在开发板上手动清理：\n${boardFiles.join('\n')}` : '';
  if (!(await askWorkspace(`确定删除会话「${session.title}」吗？删除后无法恢复。${fileNote}`))) return;

  state.sessions = state.sessions.filter(s => s.id !== id);
  sessionStore.remove(id).catch(err => toast(`删除失败：${err?.message || err}`));

  if (id === state.activeSessionId) {
    const next = [...state.sessions].sort((a, b) => b.updatedAt - a.updatedAt)[0] || createSession();
    setActiveSession(next.id);
    clearAttachment();
    renderMessages({ follow: true });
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
    meta.textContent = `${session.slotId === null ? (session.cacheFile ? "已归档 · KV" : "已归档") : "Slot " + session.slotId} · ${turns} 轮 · ${formatTime(session.updatedAt)}`;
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
  renderMessages({ follow: true });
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

const ATTACHMENT_ORDER = { image: 0, video: 1, audio: 2 };
const ATTACHMENT_LABEL = { image: "图片", audio: "音频", video: "视频帧" };

// 旧记录兼容：imageBase64 字符串 / 单个附件对象 / 附件数组
function attachmentList(value) {
  if (!value) return [];
  if (typeof value === "string") return [{ kind: "image", base64: value }];
  return (Array.isArray(value) ? value : [value]).filter(Boolean)
    .sort((a, b) => (ATTACHMENT_ORDER[a.kind] ?? 9) - (ATTACHMENT_ORDER[b.kind] ?? 9));
}

// 官方 Omni 示例在同一条消息里同时放 image_url 与 input_audio，每种类型保留一个
function addAttachment(attachment) {
  state.attachments = [...state.attachments.filter(a => a.kind !== attachment.kind), attachment];
  renderAttachmentBar();
}

function setAttachment(base64, name = "image.jpg", size = "") {
  addAttachment({ kind: "image", base64, name, size });
}

function removeAttachment(kind) {
  state.attachments = state.attachments.filter(a => a.kind !== kind);
  renderAttachmentBar();
}

function clearAttachment() {
  state.attachments = [];
  $("filePicker").value = "";
  $("audioPicker").value = ""; $("videoPicker").value = "";
  renderAttachmentBar();
}

function renderAttachmentBar() {
  const bar = $("attachmentBar");
  bar.replaceChildren();
  for (const attachment of attachmentList(state.attachments)) {
    const chip = document.createElement("div");
    chip.className = "attachment-chip";
    const preview = attachment.kind === "image" ? attachment.base64 : attachment.kind === "video" ? attachment.frames[0] : null;
    if (preview) {
      const img = document.createElement("img");
      img.className = "attachment-thumb";
      img.src = preview;
      img.alt = attachment.name || "";
      chip.append(img);
    } else {
      const icon = document.createElement("span");
      icon.className = "attachment-icon";
      icon.textContent = "WAV";
      chip.append(icon);
    }
    const info = document.createElement("div");
    info.className = "attachment-info";
    const name = document.createElement("span");
    name.className = "attachment-name";
    name.textContent = attachment.name || ATTACHMENT_LABEL[attachment.kind];
    const meta = document.createElement("span");
    meta.className = "attachment-meta";
    meta.textContent = [ATTACHMENT_LABEL[attachment.kind], attachment.size].filter(Boolean).join(" · ");
    info.append(name, meta);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.title = `移除${ATTACHMENT_LABEL[attachment.kind]}`;
    remove.setAttribute("aria-label", remove.title);
    remove.textContent = "×";
    remove.addEventListener("click", () => removeAttachment(attachment.kind));
    chip.append(info, remove);
    bar.append(chip);
  }
  bar.hidden = !state.attachments.length;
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
  const list = attachmentList(attachment);
  if (!list.length) return { role, content: text };
  const content = list.map(a => a.kind === "audio" ? { type: "input_audio", input_audio: { data: a.base64.split(",")[1], format: "wav" } }
    : a.kind === "video" ? { type: "video_frames", video_frames: { frames: a.frames } }
    : { type: "image_url", image_url: { url: a.base64 } });
  content.push({ type: "text", text });
  return { role, content };
}

// 官方 test.py 的多轮写法：Slot 已持有本会话上下文时只发送新消息并 cache_prompt:true（keep_history）；
// 否则（首轮、刷新页面后、出错或停止后）用 cache_prompt:false 清空 Slot，再按本会话记录重建一次。
function slotHoldsSession(session) {
  return !!session?.id && Number.isSafeInteger(session.slotId) && state.slotOwners.get(session.slotId) === session.id;
}

function buildOpenAIPayload(userText, attachment = null, history = currentMessages(), session = activeSession()) {
  if (slotHoldsSession(session)) {
    return { model: activeModel() || "", messages: [toApiMessage("user", userText, attachment)], stream: state.config.stream, ...chatOptions(session, true) };
  }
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
  const payload = buildOpenAIPayload(currentText, state.attachments);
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

// 轻量 Markdown 渲染：先整体转义，再生成有限的标签集合，模型输出不会变成可执行 HTML
function escapeHtml(text) {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatInline(text) {
  const codes = [];
  let html = text.replace(/`([^`\n]+)`/g, (m, code) => `\u0000${codes.push(code) - 1}\u0000`);
  html = html
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*])\*([^*\s][^*\n]*)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  return html.replace(/\u0000(\d+)\u0000/g, (m, i) => `<code>${codes[i]}</code>`);
}

function formatMarkdown(text) {
  if (!text) return "";
  const blocks = [];
  // 未闭合的代码块（流式中）也按代码显示
  let src = escapeHtml(text).replace(/```([\w+-]*)[^\n]*\n([\s\S]*?)(?:```|$)/g, (m, lang, code) =>
    `\n\u0001${blocks.push({ lang, code: code.replace(/\n$/, "") }) - 1}\u0001\n`);
  const out = [];
  let list = null, para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.map(formatInline).join("<br>")}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map(i => `<li>${formatInline(i)}</li>`).join("")}</${list.tag}>`); list = null; } };
  for (const line of src.split("\n")) {
    const block = line.match(/^\u0001(\d+)\u0001$/);
    const heading = line.match(/^(#{1,6})\s+(.*)$/);
    const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
    const ordered = line.match(/^\s*\d+[.)]\s+(.*)$/);
    const quote = line.match(/^&gt;\s?(.*)$/);
    if (block) {
      flushPara(); flushList();
      const { lang, code } = blocks[Number(block[1])];
      out.push(`<div class="code-block-wrap"><div class="code-head"><span>${lang || "code"}</span><button type="button" class="code-copy">复制</button></div><pre><code>${code}</code></pre></div>`);
    } else if (!line.trim()) { flushPara(); flushList(); }
    else if (heading) { flushPara(); flushList(); const n = Math.min(6, heading[1].length + 2); out.push(`<h${n}>${formatInline(heading[2])}</h${n}>`); }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); flushList(); out.push("<hr>"); }
    else if (bullet || ordered) {
      flushPara();
      const tag = bullet ? "ul" : "ol";
      if (list?.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((bullet || ordered)[1]);
    } else if (quote) { flushPara(); flushList(); out.push(`<blockquote>${formatInline(quote[1])}</blockquote>`); }
    else if (list && /^\s{2,}\S/.test(line)) list.items[list.items.length - 1] += " " + line.trim();
    else { flushList(); para.push(line); }
  }
  flushPara(); flushList();
  return out.join("");
}

function metricPill(text, title, extraClass = "") {
  const pill = document.createElement("span");
  pill.className = `metric-pill ${extraClass}`.trim();
  pill.textContent = text;
  pill.title = title;
  return pill;
}

function renderMetrics(msg) {
  const m = msg.metrics || {};
  const row = document.createElement("div");
  row.className = "response-metrics";

  if (m.ttft) row.appendChild(metricPill(`首字 ${m.ttft} ms`, "首字延迟"));
  if (m.elapsed) row.appendChild(metricPill(`${m.elapsed} s`, "总耗时"));
  if (m.speed) row.appendChild(metricPill(`${m.speed} tok/s`, "生成速度（前端按输出 tokens 与耗时估算）"));
  if (m.tokens) row.appendChild(metricPill(`${m.tokens} tokens`, m.promptTokens ? `输入 ${m.promptTokens} / 输出 ${m.tokens} tokens` : "输出 tokens"));
  if (m.finishReason === "length") row.appendChild(metricPill("达到长度上限", "finish_reason: length，结果可能不完整", "warn"));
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
  const session = activeSession();
  const isLast = session && msg === session.messages[session.messages.length - 1];
  if (isLast && msg.resume && msg.stopped) {
    const cont = document.createElement("button");
    cont.className = "msg-act-btn primary";
    cont.textContent = "继续生成";
    cont.title = `用相同请求加 load_kvcache_path=${msg.resume.path} 从停止处继续`;
    cont.addEventListener("click", () => sendMessage("chat", msg));
    actions.appendChild(cont);
  }
  if (isLast && !msg.embedding) {
    const regen = document.createElement("button");
    regen.className = "msg-act-btn";
    regen.textContent = "重新生成";
    regen.title = "删除这一轮问答，用相同的问题再次请求";
    regen.addEventListener("click", regenerateLast);
    actions.appendChild(regen);
  }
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
      ? "正在思考…"
      : !parts.thinkingDone ? "思考过程（未完成）" : "思考过程";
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

// 助手头像状态：历史消息静止；流式中先“思考”，出现正式回答后切到“生成”
function avatarState(msg) {
  if (!msg.streaming) return "idle";
  return splitThinking(msg).answer ? "gen" : "think";
}

// 自动跟随：按用户意图判断而不是只看位置。任何向上滚动立即停止跟随（哪怕仍在底部附近），
// 只有向下滚回底部附近才恢复；否则小幅上滑会被下一个 token 拉回底部
const FOLLOW_THRESHOLD = 80;
let lastScrollTop = 0;

function syncFollowFromScroll(container) {
  const top = container.scrollTop;
  const distance = container.scrollHeight - top - container.clientHeight;
  // 内容变短时 scrollTop 被夹到最底部也会变小，此时 distance 为 0，不算用户上滑
  if (top < lastScrollTop - 1 && distance > 1) state.autoFollow = false;
  else if (top > lastScrollTop && distance <= FOLLOW_THRESHOLD) state.autoFollow = true;
  lastScrollTop = top;
}

function scrollToLatest(container) {
  container.scrollTop = container.scrollHeight;
  lastScrollTop = container.scrollTop;
}

function stopFollow() {
  if (!state.autoFollow) return;
  state.autoFollow = false;
  updateJumpButton();
}

function followOutput() {
  const container = $("messagesContainer");
  // scroll 事件按帧派发，token 可能先到：先核对位置，避免把用户刚滚上去的视图拉回
  syncFollowFromScroll(container);
  if (state.autoFollow) scrollToLatest(container);
  updateJumpButton();
}

function updateJumpButton() {
  const container = $("messagesContainer");
  $("btnJumpBottom").hidden = state.autoFollow || container.scrollHeight <= container.clientHeight;
}

function renderMessages({ follow = false } = {}) {
  const container = $("messagesContainer");
  const welcomeCard = $("welcomeCard");
  const messages = currentMessages();
  const previousTop = container.scrollTop;
  if (follow) state.autoFollow = true;

  Array.from(container.children).forEach(child => {
    if (child.id !== "welcomeCard") child.remove();
  });

  welcomeCard.hidden = messages.length > 0;
  renderContextUsage();
  if (!messages.length) return;

  messages.forEach((msg, idx) => {
    const row = document.createElement("div");
    row.className = `message-row ${msg.role}`;
    row.id = `msg-${idx}`;

    const avatar = document.createElement(msg.role === "assistant" ? "spark-avatar" : "div");
    avatar.className = "message-avatar";
    if (msg.role === "assistant") avatar.setAttribute("state", avatarState(msg));

    const bubbleWrap = document.createElement("div");
    bubbleWrap.className = "message-bubble-wrap";

    const meta = document.createElement("div");
    meta.className = "message-meta";
    meta.textContent = msg.role === "user" ? "我" : (msg.model || activeModel() || "模型");

    const bubble = document.createElement("div");
    bubble.className = "message-bubble";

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
      note.textContent = msg.resume ? `（已停止，进度已保存到板端 ${msg.resume.path}）` : "（生成已主动停止）";
      bubble.appendChild(note);
    }

    bubbleWrap.appendChild(meta);
    bubbleWrap.appendChild(bubble);
    if (msg.role === "assistant" && (msg.metrics || (msg.error && idx === messages.length - 1))) bubbleWrap.appendChild(renderMetrics(msg));

    row.appendChild(avatar);
    row.appendChild(bubbleWrap);
    container.appendChild(row);
  });

  if (state.autoFollow) scrollToLatest(container);
  else lastScrollTop = container.scrollTop = previousTop;
  updateJumpButton();
}

// 最近一次成功回复的 usage：prompt + completion 近似为当前 Slot 已占用的上下文
function renderContextUsage() {
  const el = $("contextUsage");
  const last = [...currentMessages()].reverse().find(m => m.role === "assistant" && m.metrics?.promptTokens);
  el.hidden = !last;
  if (!last) return;
  const used = last.metrics.promptTokens + (Number(last.metrics.tokens) || 0);
  const train = state.modelMeta?.n_ctx_train;
  el.textContent = `上下文 ≈ ${used} tokens`;
  el.title = `最近一轮：输入 ${last.metrics.promptTokens} + 输出 ${last.metrics.tokens || 0} tokens。板端 ctx-size 无法通过接口查询${train ? `；模型训练上下文 ${train}` : ""}。`;
}

function regenerateLast() {
  if (guardGenerating()) return;
  const session = activeSession();
  const msgs = session?.messages || [];
  const reply = msgs[msgs.length - 1], question = msgs[msgs.length - 2];
  if (reply?.role !== "assistant" || question?.role !== "user" || reply.embedding) return;
  if (!Number.isSafeInteger(session.slotId)) { toast("此会话已归档，请先激活"); return; }
  msgs.splice(-2, 2);
  state.slotOwners.delete(session.slotId); // Slot 里已有被删除的这一轮，需重建
  persistSession(session);
  renderMessages();
  state.attachments = attachmentList(question.attachment || question.imageBase64);
  renderAttachmentBar();
  $("promptInput").value = question.text;
  sendMessage();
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

// resumeMsg：继续一条「保存并停止」的回答——按官方优先级打断流程，用完全相同的请求加 load_kvcache_path 重发
async function sendMessage(kind = "chat", resumeMsg = null) {
  if (state.isGenerating || state.actionBusy || state.uploadPending) return;
  if (!readFeatureSettings()) return;
  saveConfig();
  if (resumeMsg) return continueGeneration(resumeMsg);

  const input = $("promptInput");
  const text = input.value.trim();
  const attachment = state.attachments.length ? attachmentList(state.attachments) : null;
  const kinds = (attachment || []).map(a => a.kind);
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
  if (session.cacheFile && session.cacheSource === 'archive' && (session.cacheModel !== activeModel() || session.cacheEndpoint !== apiBase())) {
    // 归档快照来自本会话自己的问答，换了模型或地址就不用快照，改为按完整记录重建
    dropArchiveCache(session, `KV Cache 属于 ${session.cacheModel}，已改为按完整记录重建`);
  }
  if (session.cacheFile && (session.cacheModel !== activeModel() || session.cacheEndpoint !== apiBase())) { toast("已加载的 KV Cache 属于其他模型或地址，请先重置上下文或重新恢复"); return; }
  const promptText = text || (kinds.length > 1 ? "请结合这些输入进行回答。" : kinds[0] === "audio" ? "请理解这段音频。" : kinds[0] === "video" ? "请描述这些视频帧。" : "请分析这张图片。");

  // 先构建请求，再把当前消息写入历史，避免重复
  const payload = kind === "embedding" ? { model: state.config.embeddingModel || activeModel(), input: promptText, encoding_format: "float" } : buildOpenAIPayload(promptText, attachment, session.messages, session);
  if (new TextEncoder().encode(JSON.stringify(payload)).length > 48 * 1024 * 1024) { toast("对话与媒体总计超过 48 MB，请清理历史或减少附件"); return; }
  updateInspectorPreviews();

  if (!session.messages.length && session.title === DEFAULT_TITLE) {
    session.title = makeTitle(text || kinds.map(k => ATTACHMENT_LABEL[k]).join(" + ") + (kinds.length ? "对话" : ""), !!attachment);
  }
  session.messages.push({ role: "user", text: promptText, attachment });
  const assistantMsg = { role: "assistant", text: "", reasoning: "", streaming: true, model: payload.model, metrics: null };
  session.messages.push(assistantMsg);
  session.updatedAt = Date.now();
  persistSession(session);

  input.value = "";
  input.style.height = "auto";
  $("tokenEstimate").textContent = "0 tokens";
  clearAttachment();

  return runGeneration({ kind, session, payload, assistantMsg, originalPayload: payload });
}

async function continueGeneration(msg) {
  const session = activeSession();
  const info = msg.resume;
  if (!session || !info || session.messages[session.messages.length - 1] !== msg) return;
  if (info.model !== activeModel() || info.base !== apiBase() || info.slot !== session.slotId) { toast("模型、地址或 Slot 已变化，无法继续，请重新生成"); return; }
  const payload = { ...info.payload, load_kvcache_path: info.path };
  delete payload.save_kvcache_path; // 官方：save 与 load 不能同时使用
  Object.assign(msg, { streaming: true, stopped: false, error: false, errorMessage: undefined });
  persistSession(session);
  return runGeneration({ kind: "chat", session, payload, assistantMsg: msg, originalPayload: info.payload });
}

async function runGeneration({ kind, session, payload, assistantMsg, originalPayload }) {
  const assistantMsgIdx = session.messages.indexOf(assistantMsg);
  state.isGenerating = true;
  state.paused = false;
  const ctx = { model: payload.model, slot: session.slotId, base: apiBase(), key: state.config.apiKey, kind, sessionId: session.id, interrupted: false, savedPath: null };
  state.requestContext = ctx;
  state.generatingSessionId = session.id;
  state.abortController = new AbortController();
  $("btnSend").hidden = true;
  $("btnStopGen").hidden = false;
  const textBefore = assistantMsg.text, reasoningBefore = assistantMsg.reasoning || "";

  renderSessionList();
  renderMessages({ follow: true });
  const latestBubble = $(`msg-${assistantMsgIdx}`)?.querySelector(".message-bubble");
  if (latestBubble) latestBubble.classList.add("typing-cursor");

  const startTime = performance.now();
  let firstTokenTime = null;
  let receivedChunks = 0;
  let finishReason = null;
  let usage = null;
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
          const row = $(`msg-${assistantMsgIdx}`);
          const bubble = row?.querySelector(".message-bubble");
          if (bubble) renderMessageContent(bubble, assistantMsg);
          row?.querySelector("spark-avatar")?.setAttribute("state", avatarState(assistantMsg));
          followOutput();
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
      } else assistantMsg.text = textBefore + (typeof choice?.message?.content === "string" ? choice.message.content : "");
      assistantMsg.reasoning = reasoningBefore + (typeof choice?.message?.reasoning_content === "string" ? choice.message.reasoning_content : "");
      if (!assistantMsg.text && !assistantMsg.reasoning) throw new Error("模型返回了空回复");
      finishReason = choice?.finish_reason || null;
      usage = data.usage || null;
    }
  } catch (err) {
    if (err.name === "AbortError") {
      assistantMsg.stopped = true;
    } else {
      assistantMsg.error = true;
      assistantMsg.errorMessage = err.message;
      // 归档快照加载失败（文件被删、服务重启换了目录等）：放弃快照，点「重新生成」即按完整记录重建
      if (payload.load_kvcache_path && session.cacheSource === 'archive' && session.cacheFile === payload.load_kvcache_path && /kvcache|load/i.test(err.message)) {
        dropArchiveCache(session);
        assistantMsg.errorMessage += '。已放弃该 KV Cache 文件，点「重新生成」将按完整记录重建上下文';
      }
    }
  } finally {
    if (ctx.stopPromise) await ctx.stopPromise;
    assistantMsg.streaming = false;
    // interrupt 后服务端可能正常收尾（finish_reason: stop），这一轮仍按被打断处理
    if (ctx.interrupted && !assistantMsg.error) assistantMsg.stopped = true;
    if (ctx.savedPath && assistantMsg.stopped) {
      assistantMsg.resume = { path: ctx.savedPath, payload: originalPayload, model: ctx.model, base: ctx.base, slot: ctx.slot };
    } else if (!assistantMsg.stopped) delete assistantMsg.resume;
    if (!assistantMsg.error) {
      const totalSec = (performance.now() - startTime) / 1000;
      const tokens = usage?.completion_tokens || receivedChunks || null;
      const genSec = firstTokenTime ? (performance.now() - firstTokenTime) / 1000 : totalSec;
      assistantMsg.metrics = {
        elapsed: totalSec.toFixed(2),
        ttft: firstTokenTime ? Math.round(firstTokenTime - startTime) : null,
        tokens,
        promptTokens: usage?.prompt_tokens || null,
        speed: tokens && genSec > 0 ? (tokens / genSec).toFixed(1) : null,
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
  $("btnStopGen").addEventListener("click", () => stopGeneration(false));
  $("btnStopSave").addEventListener("click", () => stopGeneration(true));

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
  // 宽屏下右侧面板常驻在布局中，窄屏下为浮层；同一时间只显示一个
  const setPanel = (name) => {
    settingsDrawer.classList.toggle("open", name === "settings");
    inspectorDrawer.classList.toggle("open", name === "inspector");
    $("btnToggleSettings").classList.toggle("active", name === "settings");
    $("btnToggleInspector").classList.toggle("active", name === "inspector");
    if (name === "inspector") updateInspectorPreviews();
    try { localStorage.setItem(PANEL_KEY, name || "none"); } catch (e) { /* 忽略 */ }
  };
  const currentPanel = () => settingsDrawer.classList.contains("open") ? "settings" : inspectorDrawer.classList.contains("open") ? "inspector" : null;
  $("btnToggleSettings").addEventListener("click", () => { showView("chat"); setPanel(currentPanel() === "settings" ? null : "settings"); });
  $("btnCloseSettings").addEventListener("click", () => setPanel(null));
  $("btnToggleInspector").addEventListener("click", () => { showView("chat"); setPanel(currentPanel() === "inspector" ? null : "inspector"); });
  $("btnCloseInspector").addEventListener("click", () => setPanel(null));
  let savedPanel = null;
  try { savedPanel = localStorage.getItem(PANEL_KEY); } catch (e) { /* 忽略 */ }
  if (window.matchMedia("(min-width: 1281px)").matches) setPanel(savedPanel === "none" || savedPanel === "inspector" ? (savedPanel === "none" ? null : "inspector") : "settings");

  // 视图切换：对话 / 向量实验室 / 接口调试
  document.querySelectorAll(".view-tab").forEach(tab => tab.addEventListener("click", () => showView(tab.dataset.view)));
  window.addEventListener("hashchange", () => showView(location.hash.slice(1), false));
  showView(location.hash.slice(1) || "chat", false);

  // 主题：跟随系统 → 浅色 → 深色
  $("btnTheme").addEventListener("click", () => {
    const order = ["auto", "light", "dark"];
    const next = order[(order.indexOf(document.documentElement.dataset.theme || "auto") + 1) % 3];
    if (next === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
    try { localStorage.setItem(THEME_KEY, next); } catch (e) { /* 忽略 */ }
    toast({ auto: "主题：跟随系统", light: "主题：浅色", dark: "主题：深色" }[next]);
  });

  // 用户滚动决定是否继续跟随：向上滚动即停止，向下回到底部附近才恢复
  const messagesContainer = $("messagesContainer");
  messagesContainer.addEventListener("scroll", () => {
    syncFollowFromScroll(messagesContainer);
    updateJumpButton();
  }, { passive: true });
  // 滚轮/触摸在页面真正滚动前就触发，借此在下一个 token 之前停止跟随
  messagesContainer.addEventListener("wheel", e => {
    if (e.deltaY < 0 && !e.ctrlKey) stopFollow();
  }, { passive: true });
  let touchY = null;
  messagesContainer.addEventListener("touchstart", e => { touchY = e.touches[0].clientY; }, { passive: true });
  messagesContainer.addEventListener("touchmove", e => {
    const y = e.touches[0].clientY;
    if (touchY !== null && y > touchY + 2) stopFollow(); // 手指下移 = 内容向上翻
    touchY = y;
  }, { passive: true });
  $("btnJumpBottom").addEventListener("click", () => {
    state.autoFollow = true;
    scrollToLatest(messagesContainer); // 平滑滚动途中的 scroll 事件会误判为用户上滑
    updateJumpButton();
  });

  // 代码块复制（事件委托，消息会被反复重绘）
  $("messagesContainer").addEventListener("click", async (e) => {
    const btn = e.target.closest(".code-copy");
    if (!btn) return;
    const ok = await copyText(btn.closest(".code-block-wrap").querySelector("code").textContent);
    btn.textContent = ok ? "已复制" : "复制失败";
    setTimeout(() => (btn.textContent = "复制"), 1400);
  });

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
  $("modelSelect").addEventListener("change", e => selectModel(e.target.value));

  // 图片上传 (点击、拖拽、剪贴板粘贴)
  const filePicker = $("filePicker");
  $("btnAttachImage").addEventListener("click", () => filePicker.click());
  filePicker.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (file) attachImage(file, file.name);
  });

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

  $("welcomeCard").addEventListener("orbit-click", () => $("promptInput").focus());

  document.querySelectorAll(".chip-btn[data-insert]").forEach(btn => {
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

// 供向量实验室与接口调试台共享连接配置和通用工具
window.studio = {
  apiBase: () => apiBase(),
  apiKey: () => state.config.apiKey,
  authHeaders: () => authHeaders(),
  activeModel: () => activeModel(),
  activeSlot: () => activeSession()?.slotId ?? 0,
  isChatBusy: () => state.isGenerating,
  toast: (message) => toast(message),
  copyText: (text) => copyText(text),
  readErrorMessage: (response) => readErrorMessage(response),
  confirm: (message) => askWorkspace(message).then(Boolean),
};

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
function chatOptions(session, incremental = false) {
  const c = state.config;
  const options = { id_slot: Number.isSafeInteger(session?.slotId) ? session.slotId : 0, cache_prompt: incremental || !!session?.cacheFile };
  // 重建已恢复缓存的会话：先加载快照，再追加恢复之后的对话（官方：加载后 messages 仍会被处理）
  if (!incremental && session?.cacheFile) options.load_kvcache_path = session.cacheFile;
  if (c.thinkingMode === 'on' || c.thinkingMode === 'off') options.chat_template_kwargs = { enable_thinking: c.thinkingMode === 'on' };
  if (c.generationLimit !== '' && c.generationLimit != null) options.n_predict = Number(c.generationLimit);
  if (c.nKeep !== '' && c.nKeep != null) options.n_keep = Number(c.nKeep);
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
  $('nKeepInput').value = c.nKeep ?? '';
  $('resumeDirInput').value = c.resumeDir || DEFAULT_CONFIG.resumeDir;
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
    const nKeep = $('nKeepInput').value.trim();
    if (nKeep && (!Number.isSafeInteger(Number(nKeep)) || Number(nKeep) < 0)) throw new Error('n_keep 应为非负整数，留空不发送');
    const resumeDir = $('resumeDirInput').value.trim() || DEFAULT_CONFIG.resumeDir;
    if (!resumeDir.startsWith('/')) throw new Error('KV Cache 目录应为开发板上的绝对路径');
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
      thinkingMode: $('thinkingModeSelect').value, generationLimit: limit, nKeep, resumeDir, registeredSlots: slots.join(','),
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
  $('contextModeLabel').textContent = slotHoldsSession(session) ? '续接 Slot 上下文' : session?.cacheFile ? `下次从快照重建：${session.cacheFile}` : '下次发送将重建上下文';
  $('contextModeLabel').title = slotHoldsSession(session) ? '只发送新消息，cache_prompt:true，由 Slot 保留历史（官方 test.py 写法）' : session?.cacheFile ? '先 load_kvcache_path 加载快照，再附加恢复后的对话，cache_prompt:true' : 'cache_prompt:false 清空 Slot，再发送系统提示词与本会话的完整问答';
  const busy = state.isGenerating || state.actionBusy || state.uploadPending;
  $('btnNewSession').disabled = busy || freeSlot() === null;
  $('btnNewSession').title = freeSlot() === null ? '已登记的 Slot 已占满，请归档会话或登记板端已有的其他 Slot' : '创建会话并绑定空闲 Slot';
  $('btnArchiveSession').disabled = busy || !bound;
  $('btnActivateSession').hidden = bound;
  $('btnActivateSession').disabled = busy || !registeredSlotList().length;
  $('btnActivateSession').title = freeSlot() === null ? '没有空闲 Slot：将复用空白会话的 Slot，或归档占用 Slot 的会话（先保存其 KV Cache）' : '绑定空闲 Slot';
  for (const id of ['btnSaveCache','btnLoadCache','btnResetContext']) $(id).disabled = busy || !bound;
  $('btnPauseGen').hidden = !state.isGenerating || state.requestContext?.kind !== 'chat';
  $('btnPauseGen').textContent = state.paused ? '继续' : '暂停';
  $('btnPauseGen').disabled = state.controlBusy;
  $('btnStopSave').hidden = !state.isGenerating || state.requestContext?.kind !== 'chat';
  $('btnStopSave').disabled = state.controlBusy;
  $('btnStopGen').disabled = state.controlBusy;
  for (const el of document.querySelectorAll('#settingsDrawer input, #settingsDrawer select, #settingsDrawer textarea')) el.disabled = state.isGenerating || state.actionBusy;
  if (!state.isGenerating && !state.actionBusy) {
    $('samplingFields').disabled = !state.config.samplingEnabled;
    $('checkpointFields').disabled = !state.config.checkpointEnabled;
  }
  for (const el of document.querySelectorAll('#cacheOperationForm input, #cacheOperationForm button')) el.disabled = busy;
  for (const id of ['btnRefreshLora','btnApplyLora']) $(id).disabled = busy || !bound;
  $('sessionStorageHint').textContent = `活跃 ${state.sessions.filter(s=>Number.isSafeInteger(s.slotId)).length} / 已登记 ${registeredSlotList().length} 个 Slot · 其余为历史记录`;
}
// 归档：Slot 里是该会话的上下文时，先用 /slots/{id}/kvcache/save 存到板端，激活后用 load_kvcache_path 续接
async function archiveSession(session) {
  let note = '';
  if (slotHoldsSession(session)) {
    const path = archiveCachePath(session.id);
    const target = { model: activeModel(), slot: session.slotId, base: apiBase(), key: state.config.apiKey };
    state.actionBusy = true; renderSessionTools(); showSessionStatus(`正在保存「${session.title}」的 KV Cache 到 ${path}…`);
    try {
      await callBackend('POST', '/slots/{slot_id}/kvcache/save', { model: target.model, path }, target);
      Object.assign(session, { cacheFile: path, cacheBoundary: session.messages.length, cacheModel: target.model, cacheEndpoint: target.base, cacheSource: 'archive' });
      note = `已保存 KV Cache 到 ${path}，激活后从此续接`;
    } catch (error) {
      state.actionBusy = false; renderSessionTools();
      if (!(await askWorkspace(`保存「${session.title}」的 KV Cache 失败：${error.message}\n仍然归档？激活后将重发全部问答重建上下文。`))) { showSessionStatus('已取消归档', true); return null; }
      note = '未保存 KV Cache，激活后将重建上下文';
    } finally { state.actionBusy = false; renderSessionTools(); }
    if (!Number.isSafeInteger(session.slotId)) return null;
  } else if (session.cacheFile) note = `激活后从 ${session.cacheFile} 续接`;
  else if (session.messages.length) note = 'Slot 中不是本会话的上下文，未保存 KV Cache，激活后将重建';
  state.slotOwners.delete(session.slotId);
  session.slotId = null;
  persistSession(session);
  return note;
}
async function archiveCurrentSession() {
  if (guardGenerating()) return;
  const session = activeSession();
  if (!session || !Number.isSafeInteger(session.slotId)) return;
  const note = await archiveSession(session);
  if (note === null) return;
  newSession();
  showSessionStatus(`已归档「${session.title}」${note ? '：' + note : ''}`);
}
// 激活归档会话：优先用空闲 Slot；没有时复用空白会话的 Slot，或在确认后归档（并保存 KV Cache）占用 Slot 的会话
async function activateCurrentSession() {
  if (guardGenerating()) return;
  const session = activeSession();
  if (!session || Number.isSafeInteger(session.slotId)) return;
  let slot = freeSlot(), extra = '';
  if (slot === null) {
    const bound = state.sessions.filter(s => s !== session && Number.isSafeInteger(s.slotId));
    const empty = bound.find(s => !s.messages.length);
    if (empty) {
      slot = empty.slotId;
      state.sessions = state.sessions.filter(s => s !== empty);
      sessionStore.remove(empty.id).catch(() => {});
    } else {
      const victim = [...bound].sort((a, b) => a.updatedAt - b.updatedAt)[0];
      if (!victim) { toast('没有已登记的 Slot'); return; }
      if (!(await askWorkspace(`没有空闲 Slot。归档「${victim.title}」（先保存其 KV Cache），把 Slot ${victim.slotId} 给当前会话？`))) return;
      slot = victim.slotId;
      const note = await archiveSession(victim);
      if (note === null) return;
      extra = `；「${victim.title}」已归档${note ? '，' + note : ''}`;
    }
  }
  if (activeSession() !== session || Number.isSafeInteger(session.slotId)) return;
  session.slotId = slot;
  session.updatedAt = Date.now();
  persistSession(session); renderSessionList(); updateInspectorPreviews();
  showSessionStatus((session.cacheFile ? `已绑定 Slot ${slot}，下一次发送先加载 ${session.cacheFile}` : `已绑定 Slot ${slot}，下一次发送将重建上下文`) + extra);
}
function dropArchiveCache(session, message) {
  Object.assign(session, { cacheFile: null, cacheBoundary: 0, cacheSource: null });
  persistSession(session);
  if (message) showSessionStatus(message);
}
function archiveCachePath(sessionId) {
  return `${(state.config.resumeDir || DEFAULT_CONFIG.resumeDir).replace(/\/+$/, '')}/rkllm-studio-${sessionId}-archive.kv`;
}
async function callBackend(method, path, body, target = null) {
  const session = activeSession();
  const context = target || { model: activeModel(), slot: session?.slotId, base: apiBase(), key: state.config.apiKey };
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
    showSessionStatus('请先在当前会话完成一次对话或加载 KV Cache，再保存该会话的 KV Cache。',true); return;
  }
  if (requestedPath === null) {
    state.pendingCacheOperation = {action,sessionId:session.id,model:activeModel(),base:apiBase()};
    $('cacheFileInput').value = session.cacheFile || `/data/kvcache/${session.id}.kv`;
    $('cacheOperationSubmit').textContent = action === 'save' ? '保存到板端文件' : '加载此 KV Cache';
    $('cacheOperationNote').textContent = action === 'save' ? '请填写板端绝对路径，目录需存在；同名文件可能被覆盖。' : `将覆盖 ${activeModel()} 的 Slot ${session.slotId} 上下文；旧页面记录会保留，后续对话从快照继续。`;
    $('cacheOperationForm').hidden = false;
    $('cacheFileInput').focus();
    return;
  }
  const pending = state.pendingCacheOperation;
  if (!pending || pending.sessionId !== session.id || pending.model !== activeModel() || pending.base !== apiBase()) { showSessionStatus('会话或连接已变更，请重新选择 KV Cache 操作。',true); return; }
  const path = requestedPath.trim();
  if (!path.startsWith('/')) { showSessionStatus('请填写开发板上的绝对路径。',true); return; }
  state.actionBusy = true; renderSessionTools(); showSessionStatus('正在请求板端 KV Cache 操作…');
  try {
    await callBackend('POST',`/slots/{slot_id}/kvcache/${action}`,{model:activeModel(),path});
    if (action === 'load') {
      session.cacheFile = path; session.cacheBoundary = session.messages.length;
      session.cacheModel = activeModel(); session.cacheEndpoint = apiBase(); session.cacheSource = 'manual';
      state.slotOwners.set(session.slotId,session.id); persistSession(session); updateInspectorPreviews();
    }
    $('cacheOperationForm').hidden = true;
    state.pendingCacheOperation = null;
    showSessionStatus(action === 'save' ? `KV Cache 已保存到 ${path}` : `已加载 KV Cache ${path}，后续对话从此继续`);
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
  clearAttachment(); renderMessages({ follow: true }); renderSessionList(); updateInspectorPreviews();
  showSessionStatus('页面消息已清空；板端 KV Cache 将在下一次发送时清空（cache_prompt:false）。');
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
// 官方：interrupt 终止推理；带 save_kvcache_path 时一步完成打断 + 保存 KV 与推理状态（xxx.kv.json），随后断开连接
async function stopGeneration(save = false) {
  const target = state.requestContext, controller = state.abortController;
  if (!target || state.controlBusy) return;
  state.controlBusy = true; renderSessionTools();
  // 服务端可能在 interrupt 返回前就结束数据流，生成流程会等这个 Promise 拿到保存结果再收尾
  target.stopPromise = (async () => {
    try {
      if (target.kind === 'chat') {
        const body = { model: target.model };
        if (save) body.save_kvcache_path = resumeCachePath(target.sessionId);
        target.interrupted = true;
        const result = await callBackend('POST','/slots/{slot_id}/interrupt',body,target);
        if (save && result?.kvcache_saved) target.savedPath = result.kvcache_path || body.save_kvcache_path;
        if (save && !target.savedPath) throw new Error('板端未确认保存 KV Cache（响应中没有 kvcache_saved）');
      }
      showSessionStatus(target.savedPath ? `已停止，进度保存到 ${target.savedPath}，可点击「继续生成」` : '已停止当前请求');
    } catch(error) { showSessionStatus(`已断开请求；板端打断返回：${error.message}`,true); }
    finally { controller?.abort(); state.controlBusy = false; renderSessionTools(); }
  })();
  await target.stopPromise;
}
function resumeCachePath(sessionId) {
  return `${(state.config.resumeDir || DEFAULT_CONFIG.resumeDir).replace(/\/+$/, '')}/rkllm-studio-${sessionId}.kv`;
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
    addAttachment({kind:'audio',base64,name:file.name,size:formatSize(file.size)});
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
    addAttachment({kind:'video',frames,name:`${frames.length} 帧视频图像`,size:'按文件名排序',frameNames:sorted.map(f=>f.name)});
  } catch(error) { toast(error.message); }
  finally { state.uploadPending = false; renderSessionTools(); }
}
function fileDataUrl(file) { return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(new Error('文件读取失败'));reader.readAsDataURL(file);}); }
function renderMediaMessage(bubble, msg) {
  for (const attachment of attachmentList(msg.attachment || msg.imageBase64)) {
    if (attachment.kind === 'image') {
      const wrap = document.createElement('div'); wrap.className = 'message-image-thumb';
      const img = document.createElement('img'); img.src = attachment.base64; img.alt = '输入图片';
      img.addEventListener('click', () => showImageModal(attachment.base64));
      wrap.append(img); bubble.append(wrap);
    }
    if (attachment.kind === 'audio') {
      const audio = document.createElement('audio'); audio.controls = true; audio.src = attachment.base64; audio.className = 'message-audio'; bubble.append(audio);
    }
    if (attachment.kind === 'video') {
      const strip = document.createElement('div'); strip.className = 'frame-strip';
      attachment.frames.forEach((src,index)=>{const image=document.createElement('img');image.src=src;image.alt=attachment.frameNames?.[index] || `第 ${index+1} 帧`;image.addEventListener('click',()=>showImageModal(src));strip.append(image);});
      bubble.append(strip);
    }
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
  $('workspaceConfirmInput').addEventListener('keydown',event=>{if(event.key === 'Enter'){event.preventDefault();$('workspaceConfirmYes').click();}});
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
  for (const id of ['thinkingModeSelect','generationLimitInput','nKeepInput','resumeDirInput','registeredSlotsInput','samplingToggle','checkpointToggle','tieEmbeddingSelect','embeddingModelInput',...samplingFields.map(k=>'option-'+k),...checkpointFields.map(k=>'option-'+k)]) {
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
    // 按钮直接结算；close 事件只兜底 Esc 关闭（部分内嵌浏览器不派发 close）
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(ok ? (initialValue === undefined ? true : $('workspaceConfirmInput').value) : null);
      if (dialog.open) dialog.close(ok ? 'ok' : 'cancel');
    };
    dialog.onclose = ()=>finish(dialog.returnValue === 'ok');
    $('workspaceConfirmYes').onclick = ()=>finish(true);
    $('workspaceConfirmNo').onclick = ()=>finish(false);
    dialog.oncancel = ()=>finish(false);
    dialog.showModal();
    (initialValue === undefined ? $('workspaceConfirmNo') : $('workspaceConfirmInput')).focus();
  });
}
