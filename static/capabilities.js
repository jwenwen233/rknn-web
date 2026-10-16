import { buildToolkitRequest, toolkitImpact, readToolkitResponse } from "./toolkit-client.js";
// 基于本地 rknn3-toolkit 2136cc54 的文档和示例核查；目录状态不是运行时能力探测。
const CHAT = "/v1/chat/completions";
const sourceBase = "https://github.com/airockchip/rknn3-toolkit/blob/2136cc54fa79ad289c43e56ed9cf7e63ef56439b/";
const httpDoc = "rknn3-runtime/rkllm3-server/README_CN.md";
const chatBody = (extra = {}) => ({ model: "<已加载的模型 ID>", messages: [{ role: "user", content: "你好" }], stream: true, ...extra });
const capabilities = [
  { title: "模型信息", method: "GET", path: "/v1/models", status: "已接入", desc: "读取已加载模型的 ID 与元信息。", note: "页面顶部模型名称由此获取。返回的元信息不等于当前上下文容量或采样配置。", line: 1146 },
  { title: "服务健康", method: "GET", path: "/health", status: "已接入", desc: "检查模型服务是否就绪。", note: "就绪返回 200；模型加载中可返回 503。页面顶部支持重新检测。", line: 544 },
  { title: "文本对话与流式回复", method: "POST", path: CHAT, status: "已接入", desc: "发送 messages，获取完整回复或逐段 SSE 输出。", note: "当前聊天只发送 model、messages、stream，推理配置采用服务端默认值。", body: chatBody(), line: 1178 },
  { title: "图像理解与 OCR", method: "POST", path: CHAT, status: "已接入", desc: "通过 image_url 传入图片，再用提示词要求描述、识字或分析。", note: "需要视觉模型与视觉编码器。OCR 是模型任务，不是独立识别接口；当前模型能力需实测。", body: chatBody({messages:[{role:"user",content:[{type:"image_url",image_url:{url:"data:image/jpeg;base64,<图片数据>"}},{type:"text",text:"请识别图片中的文字。"}]}]}), line: 1231 },
  { title: "音频输入", method: "POST", path: CHAT, status: "文档支持", desc: "通过 input_audio 传入音频，结合文字提出问题。", note: "需要支持音频的模型、音频编码器及启动配置；不是语音合成接口。调用时可上传 WAV 文件。", body: chatBody({messages:[{role:"user",content:[{type:"input_audio",input_audio:{data:"<音频 base64>",format:"wav"}},{type:"text",text:"请概括音频内容。"}]}]}), line: 1247 },
  { title: "视频帧理解", method: "POST", path: CHAT, status: "文档支持", desc: "通过 video_frames.frames 提交 base64 图片帧序列。", note: "文档针对 Qwen3-VL deepstack 管线，需要匹配模型与视频标记配置；不是直接上传视频文件。", body: chatBody({messages:[{role:"user",content:[{type:"video_frames",video_frames:{frames:["data:image/jpeg;base64,<第1帧>","data:image/jpeg;base64,<第2帧>"]}},{type:"text",text:"请描述视频内容。"}]}]}), line: 1346 },
  { title: "文本向量 Embeddings", method: "POST", path: "/v1/embeddings", status: "文档支持", desc: "将文字编码为向量，用于相似度比较、检索和 RAG。", note: "需要单独加载支持 embedding 的模型并启用相应模式。接口本身不提供向量数据库或知识库管理。", body:{model:"<已加载的 Embedding 模型 ID>",input:"需要检索的文字",encoding_format:"float"},line:1411 },
  { title: "思考模式开关", method: "POST", path: CHAT, status: "文档支持", desc: "用 chat_template_kwargs.enable_thinking 控制支持此开关的聊天模板。", note: "2026-10-14 已在当前 Qwen3.5-4B 验证关闭思考后直接返回答案。其他模型需匹配模板；聊天中的折叠展示不会关闭思考。", body:chatBody({chat_template_kwargs:{enable_thinking:false}}),line:1314 },
  { title: "Slot 选择与独立上下文", method: "POST", path: CHAT, status: "文档支持", desc: "用 id_slot 选择服务启动时已经创建的推理会话。", note: "slot 数由 n-session 决定。请求不能新建 slot；当前网页会话是浏览器记录，尚未绑定独占 slot。", body:chatBody({id_slot:0}),line:420 },
  { title: "暂停推理", method: "POST", path: "/slots/{slot_id}/pause", status: "文档支持", desc: "暂停正在执行的 slot，保留 KV Cache。", note: "要求 n-session ≥ 2，且 slot 处于可暂停状态。会改变板端运行状态。", body:{model:"<已加载的模型 ID>"},line:609 },
  { title: "继续推理", method: "POST", path: "/slots/{slot_id}/resume", status: "文档支持", desc: "让暂停的 slot 从原位置恢复推理。", note: "要求 n-session ≥ 2，且目标 slot 已暂停。",body:{model:"<已加载的模型 ID>"},line:647 },
  { title: "打断推理", method: "POST", path: "/slots/{slot_id}/interrupt", status: "文档支持", desc: "终止指定 slot 的生成，并将其置为 IDLE。", note: "目标必须正在推理。可选 save_kvcache_path 在打断时保存状态；打断不等于完整清空上下文。",body:{model:"<已加载的模型 ID>"},line:678 },
  { title: "保存 KV Cache", method: "POST", path: "/slots/{slot_id}/kvcache/save", status: "文档支持", desc: "将 slot 的上下文缓存保存为板端文件。", note: "slot 必须空闲，目标目录必须已存在。path 是开发板路径。也可在聊天请求中用 save_kvcache_path。", body:{model:"<已加载的模型 ID>",path:"/data/kvcache/session.kv"},line:914 },
  { title: "加载 KV Cache", method: "POST", path: "/slots/{slot_id}/kvcache/load", status: "文档支持", desc: "从板端文件恢复上下文，可用于续接或跨 slot 迁移。", note: "slot 必须空闲，文件必须存在。加载会覆盖该 slot 当前缓存；聊天请求的保存与加载字段不能同时使用。", body:{model:"<已加载的模型 ID>",path:"/data/kvcache/session.kv"},line:956 },
  { title: "上下文重置与复用", method: "POST", path: CHAT, status: "示例支持", desc: "Toolkit 聊天示例用 cache_prompt:false 重置缓存，后续轮次用 true 复用。", note: "重置随下一次聊天请求发生。当前板端效果待验证；全部历史重放与缓存追加模式需要统一设计。", body:chatBody({id_slot:0,cache_prompt:false}),source:"rknn3-runtime/rkllm3-server/test.py",line:4 },
  { title: "KV Cache 检查点", method: "POST", path: CHAT, status: "文档支持", desc: "按 token 位置保存缓存快照，供后续恢复并减少重复计算。", note: "适用于 Qwen3.5、Gemma4 等线性/滑动注意力模型；位置与间隔按 128 对齐，数量受上下文容量限制。不会自动摘要历史。", body:chatBody({checkpoint_start_pos:128,checkpoint_interval:128,max_checkpoint_count:2,checkpoint_tail_overwrite:1}),line:1023 },
  { title: "查询 LoRA 适配器", method: "GET", path: "/lora-adapters", status: "文档支持", desc: "获取已加载适配器名称与 scale。", note: "需要启动时加载 LoRA。文档示例为 GET 携带 JSON body；本页面通过 nginx 将 POST 适配为 GET 并保留 JSON body。", body:{model:"<已加载的模型 ID>",id_slot:0},line:555 },
  { title: "调整 LoRA 权重", method: "POST", path: "/lora-adapters", status: "文档支持", desc: "为指定 slot 设置已经加载的 LoRA 适配器 scale。", note: "不会上传或加载新权重。名称需来自查询接口；每次聊天的 lora 字段可能覆盖设置。", body:{model:"<已加载的模型 ID>",id_slot:0,lora:[{name:"<已加载的适配器名>",scale:0.5}]},line:586 },
  { title: "单次请求的采样与长度", method: "POST", path: CHAT, status: "效果待验证", desc: "文档列出 n_predict、temperature、top_k、top_p 及重复/频率/存在惩罚字段。", note: "此前板端测试未观察到采样变化，较大生成上限仍在约 513 tokens 结束。文档支持不代表当前运行版本已生效；可在控制台发送参数对比，普通聊天仍采用默认值。",body:chatBody({n_predict:256,temperature:0.8,top_k:40,top_p:0.9,repeat_penalty:1.1,frequency_penalty:0,presence_penalty:0}),line:1310 },
  { title: "共享词嵌入切换", method: "POST", path: CHAT, status: "文档支持", desc: "通过 tie_word_embedding 选择共享输入/输出 embedding 的模式。", note: "模型必须在转换时支持；按请求切换还要求启动时启用该模式并提供 embed 文件。不是任意模型都能打开的节省内存开关。", body:chatBody({tie_word_embedding:0}),line:1474 },
  { title: "立即清理与查询运行状态", method: "SDK", path: "rknn3_session_clear_kvcache / query_state", status: "仅底层 SDK", desc: "C API 可立即清空 KV Cache，支持保留系统提示词；还可查询 session 运行状态。", note: "Python Lite 有相应能力。当前 HTTP 文档未给出等价的独立清理/状态查询端点，需要板端封装后才能给网页调用。", source:"rknn3-runtime/rknn3-api/include/rknn3_api.h",line:1593 },
  { title: "模型转换、部署与性能评估", method: "SDK", path: "RKNN3 Toolkit / Runtime / Toolkit Lite", status: "仅工具或 SDK", desc: "PC 端支持模型转换、推理与性能评估；板端提供 C/C++ 和 Python 推理能力。", note: "这些能力不等于 rkllm3-server HTTP 接口。模型加载、上下文容量和 slot 数量属于部署配置。", source:"README_CN.md",line:3 },
  { title: "自动摘要压缩与参数查询", method: "—", path: "当前未发现对应 HTTP 接口", status: "未发现接口", desc: "未找到自动将长对话压缩成摘要，或查询当前采样值、上下文容量、slot 数量的专用接口。", note: "当前板端 GET /props、GET /slots 实测 404（2026-10-14）。应用可自行做摘要；不能从模型名称推断上述运行参数。",line:542 }
];

const dialog = document.getElementById("capabilitiesDialog");
const search = document.getElementById("capabilitySearch");
const list = document.getElementById("capabilityList");
const count = document.getElementById("capabilityCount");
const make = (tag, cls, text) => {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
};

function exampleText(item) {
  return `${item.method} ${item.path}${item.body ? "\nContent-Type: application/json\n\n" + JSON.stringify(item.body, null, 2) : ""}`;
}

function renderCapabilities() {
  const query = search.value.trim().toLowerCase();
  const matches = capabilities.filter(item => JSON.stringify(item).toLowerCase().includes(query));
  list.replaceChildren();
  count.textContent = `${matches.length} / ${capabilities.length} 项能力`;
  for (const item of matches) {
    const card = make("article", "capability-card");
    const head = make("div", "capability-card-head");
    head.append(make("h3", "", item.title), make("span", "capability-status" + (["GET", "POST"].includes(item.method) ? " connected" : ""), ["GET", "POST"].includes(item.method) ? "可调用" : item.status));
    const endpoint = make("div", "capability-endpoint");
    endpoint.append(make("span", "capability-method", item.method), make("code", "", item.path));
    card.append(head, endpoint, make("p", "capability-desc", item.desc), make("p", "capability-note", item.note));
    if (item.method === "GET" || item.method === "POST") {
      const invoke = make("button", "toolkit-invoke", "配置并调用");
      invoke.type = "button";
      invoke.addEventListener("click", () => selectCapability(item));
      card.append(invoke);
      const details = make("details", "capability-example");
      details.append(make("summary", "", "查看调用示例"));
      const route = "点击“配置并调用”填写模型与参数，通过当前连接地址向后端发送。";
      details.append(make("p", "capability-note", route), make("pre", "", exampleText(item)));
      const copy = make("button", "copy-code-btn", "复制示例");
      copy.type = "button";
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(exampleText(item));
          copy.textContent = "已复制";
        } catch { copy.textContent = "请选中示例文本复制"; }
      });
      details.append(copy);
      card.append(details);
    }
    const source = make("a", "capability-source", `源码依据 · ${item.source || "HTTP 文档"}:${item.line}`);
    source.href = sourceBase + (item.source || httpDoc) + `#L${item.line}`;
    source.target = "_blank";
    source.rel = "noopener noreferrer";
    card.append(source);
    list.append(card);
  }
  if (!matches.length) list.append(make("p", "capability-empty", "未找到匹配能力，试试“缓存”“音频”或接口路径。"));
}

document.getElementById("btnCapabilities").addEventListener("click", () => {
  if (!selectedCapability) showCapabilityList();
  dialog.showModal();
  if (!selectedCapability) search.focus();
});
document.getElementById("btnCloseCapabilities").addEventListener("click", () => dialog.close());
search.addEventListener("input", renderCapabilities);
document.getElementById("btnClearCapabilitySearch").addEventListener("click", () => {
  search.value = "";
  renderCapabilities();
  search.focus();
});

const ui = id => document.getElementById(id);
let selectedCapability = null;
let currentController = null;
let inputs = {};
let uploaded = [];
let uploadPending = false;
let selectionVersion = 0;

function showCapabilityList() {
  if (currentController) return;
  selectedCapability = null;
  selectionVersion++;
  ui('toolkitRunner').hidden = true;
  ui('capabilityList').hidden = false;
  ui('capabilityToolbar').hidden = false;
  ui('capabilitiesIntro').hidden = false;
  renderCapabilities();
  search.focus();
}

function addField(key, label, value, type = 'text', options = null) {
  const wrap = make('label', 'toolkit-field');
  wrap.append(make('span', '', label));
  const input = make(options ? 'select' : type === 'textarea' ? 'textarea' : 'input', 'form-control');
  if (options) for (const [v, text] of options) { const option = make('option', '', text); option.value = v; input.append(option); }
  else if (type !== 'textarea') input.type = type;
  else input.rows = 4;
  input.id = `toolkitField-${key}`;
  input.value = String(value ?? '');
  if (type === 'number') input.step = 'any';
  input.addEventListener('input', updateToolkitPreview);
  wrap.append(input);
  inputs[key] = input;
  ui('toolkitFields').append(wrap);
  return input;
}

function selectCapability(item) {
  if (currentController) return;
  selectedCapability = item;
  selectionVersion++;
  inputs = {}; uploaded = []; uploadPending = false;
  ui('capabilityList').hidden = true;
  ui('capabilityToolbar').hidden = true;
  ui('capabilitiesIntro').hidden = true;
  ui('toolkitRunner').hidden = false;
  ui('toolkitFields').replaceChildren();
  ui('toolkitTitle').textContent = item.title;
  ui('toolkitConditions').textContent = item.note;
  ui('toolkitStatus').textContent = '填写参数后发送';
  ui('toolkitResponse').textContent = '';
  ui('toolkitAnswer').textContent = '';
  ui('toolkitReasoning').textContent = '';
  ui('toolkitReasoningWrap').hidden = true;
  ui('toolkitControlStatus').textContent = '';
  ui('toolkitRun').disabled = false;
  ui('toolkitConsent').checked = false;
  ui('toolkitFiles').value = '';
  ui('toolkitFileNames').textContent = '';
  const body = item.body || {};
  const current = ui('activeModelLabel').textContent;
  if (item.body) addField('model', '模型 ID', ui('currentModelTag').classList.contains('unknown') ? '' : current);
  if (item.path.includes('{slot_id}') || 'id_slot' in body || body.messages) {
    const slot = addField('slot', 'Slot 编号（必须已在板端创建）', 0, 'number'); slot.min = '0'; slot.step = '1';
  }
  if (body.messages) {
    const content = body.messages[0].content;
    addField('prompt', '发送内容', typeof content === 'string' ? content : content.find(x => x.type === 'text')?.text, 'textarea');
    addField('stream', '输出方式', 'true', 'text', [['true', '流式输出'], ['false', '一次性返回']]);
  }
  if (body.input) addField('input', '需要生成向量的文本', body.input, 'textarea');
  if (body.path) addField('path', '板端缓存文件绝对路径', body.path);
  if (item.path.endsWith('/interrupt')) addField('savePath', '打断时保存缓存（可留空）', '');
  const labels = {n_predict:'本次生成上限',temperature:'Temperature',top_k:'Top K',top_p:'Top P',repeat_penalty:'重复惩罚',frequency_penalty:'频率惩罚',presence_penalty:'存在惩罚',checkpoint_start_pos:'检查点起始 token',checkpoint_interval:'检查点间隔 token',max_checkpoint_count:'检查点最大数量',checkpoint_tail_overwrite:'尾部检查点覆盖（0/1）',tie_word_embedding:'共享词嵌入（0/1）'};
  for (const [key, label] of Object.entries(labels)) if (key in body) addField(key, label, body[key], 'number');
  if (body.chat_template_kwargs) addField('thinking', '模型思考模式', 'false', 'text', [['false','关闭思考'],['true','开启思考']]);
  if ('cache_prompt' in body) addField('cache', '上下文处理', 'false', 'text', [['false','重置后发送本轮消息'],['true','复用缓存并追加本轮消息']]);
  if (body.lora) addField('lora', '适配器列表 JSON（名称从 LoRA 查询结果获取）', JSON.stringify([{name:'',scale:0.5}],null,2), 'textarea');
  const media = Array.isArray(body.messages?.[0]?.content) ? body.messages[0].content.find(x=>x.type !== 'text')?.type : null;
  ui('toolkitMedia').hidden = !media;
  ui('toolkitFiles').multiple = media === 'video_frames';
  ui('toolkitFiles').accept = media === 'input_audio' ? '.wav,audio/wav' : 'image/jpeg,image/png,image/webp';
  ui('toolkitMediaLabel').textContent = media === 'input_audio' ? '选择 WAV 音频（最大 24 MB）' : media === 'video_frames' ? '选择视频帧图片（按文件名排序，总计最大 24 MB）' : '选择图片（JPG / PNG / WebP，最大 10 MB）';
  updateToolkitPreview();
  ui('toolkitRunner').scrollTop = 0;
  ui('toolkitBack').focus();
}

function buildFormBody() {
  if (!selectedCapability.body) return undefined;
  const body = JSON.parse(JSON.stringify(selectedCapability.body));
  body.model = inputs.model.value.trim();
  if (inputs.slot && ('id_slot' in body || body.messages)) body.id_slot = Number(inputs.slot.value);
  if (body.messages) {
    const text = inputs.prompt.value.trim();
    if (!text) throw new Error('请填写发送内容');
    const content = body.messages[0].content;
    if (typeof content === 'string') body.messages[0].content = text;
    else {
      content.find(x => x.type === 'text').text = text;
      const media = content.find(x => x.type !== 'text');
      if (!uploaded.length) throw new Error('请先选择媒体文件');
      if (media.type === 'image_url') media.image_url.url = uploaded[0].url;
      if (media.type === 'input_audio') media.input_audio = {data: uploaded[0].url.split(',')[1], format:'wav'};
      if (media.type === 'video_frames') media.video_frames.frames = uploaded.map(x=>x.url);
    }
    body.stream = inputs.stream.value === 'true';
  }
  if (inputs.input) { body.input = inputs.input.value.trim(); if (!body.input) throw new Error('请填写文本'); }
  if (inputs.path) { body.path = inputs.path.value.trim(); if (!body.path.startsWith('/')) throw new Error('缓存路径应为开发板上的绝对路径'); }
  if (inputs.savePath?.value.trim()) {
    body.save_kvcache_path = inputs.savePath.value.trim();
    if (!body.save_kvcache_path.startsWith('/')) throw new Error('保存路径应为开发板上的绝对路径');
  }
  for (const key of Object.keys(body)) if (typeof body[key] === 'number' && inputs[key]) {
    if (!inputs[key].value.trim()) throw new Error(`${key} 不能为空`);
    body[key] = Number(inputs[key].value);
    if (!Number.isFinite(body[key])) throw new Error(`${key} 必须为数值`);
    if (['n_predict','top_k','checkpoint_start_pos','checkpoint_interval','max_checkpoint_count','checkpoint_tail_overwrite','tie_word_embedding'].includes(key) && !Number.isInteger(body[key])) throw new Error(`${key} 必须为整数`);
  }
  if (body.chat_template_kwargs) body.chat_template_kwargs.enable_thinking = inputs.thinking.value === 'true';
  if ('cache_prompt' in body) body.cache_prompt = inputs.cache.value === 'true';
  if (inputs.lora) {
    try { body.lora = JSON.parse(inputs.lora.value); } catch { throw new Error('LoRA 列表不是有效 JSON'); }
    if (!Array.isArray(body.lora) || body.lora.some(x=>!x || typeof x.name !== 'string' || !x.name.trim() || !Number.isFinite(x.scale))) throw new Error('LoRA 必须是包含有效 name 和数值 scale 的数组');
  }
  return body;
}

function prepareToolkitCall() {
  if (inputs.slot && !inputs.slot.value.trim()) throw new Error('请填写 Slot 编号');
  const slot = Number(inputs.slot?.value ?? 0);
  const body = buildFormBody();
  const base = ui('baseUrlInput').value.trim() || '/v1';
  const request = buildToolkitRequest(selectedCapability, body, slot, base, location.href, ui('apiKeyInput').value.trim());
  return { body, slot, request, base };
}

function updateToolkitPreview() {
  if (!selectedCapability || currentController) return;
  ui('toolkitConsent').checked = false;
  try {
    const { body, slot, request } = prepareToolkitCall();
    ui('toolkitEndpoint').textContent = `${request.upstreamMethod} ${request.path}`;
    const preview = body === undefined ? '此查询没有请求体。' : JSON.stringify(body, (k,v)=> typeof v === 'string' && v.length > 500 ? `${v.slice(0,80)}…（${v.length} 字符，实际请求发送完整内容）` : v, 2);
    ui('toolkitPreview').textContent = `${request.options.method} ${request.url}\n\n${preview}`;
    const impact = toolkitImpact(selectedCapability, body, slot);
    ui('toolkitImpact').textContent = impact;
    ui('toolkitConsentWrap').hidden = !impact;
  } catch (error) {
    ui('toolkitEndpoint').textContent = `${selectedCapability.method} ${selectedCapability.path}`;
    ui('toolkitPreview').textContent = error.message;
    ui('toolkitConsentWrap').hidden = true;
  }
}

ui('toolkitFiles').addEventListener('change', async () => {
  const version = selectionVersion;
  uploaded = []; uploadPending = true;
  ui('toolkitRun').disabled = true;
  try {
    const files = [...ui('toolkitFiles').files].sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true}));
    const total = files.reduce((sum,file)=>sum+file.size,0);
    if (total > 24 * 1024 * 1024 || (selectedCapability.title === '图像理解与 OCR' && total > 10 * 1024 * 1024)) throw new Error('文件超过大小限制');
    if (files.length > 32) throw new Error('一次最多选择 32 帧');
    if (!ui('toolkitFiles').multiple && files.length > 1) throw new Error('此能力只接受一个文件');
    const audio = selectedCapability.title === '音频输入';
    const result = [];
    for (const file of files) {
      if (audio ? !/\.wav$/i.test(file.name) : !['image/jpeg','image/png','image/webp'].includes(file.type)) throw new Error('文件格式不符合要求');
      const url = await new Promise((resolve,reject)=>{
        const reader = new FileReader(); reader.onload = ()=>resolve(reader.result); reader.onerror = ()=>reject(new Error('读取文件失败')); reader.readAsDataURL(file);
      });
      result.push({name:file.name,url});
    }
    if (version !== selectionVersion) return;
    uploaded = result;
    ui('toolkitFileNames').textContent = `${files.map(x=>x.name).join('、')} · ${(total/1024/1024).toFixed(2)} MB`;
  } catch(error) { if (version === selectionVersion) ui('toolkitFileNames').textContent = error.message; }
  finally { if (version === selectionVersion) { uploadPending = false; ui('toolkitRun').disabled = false; updateToolkitPreview(); } }
});

ui('toolkitForm').addEventListener('submit', async event => {
  event.preventDefault();
  if (currentController || uploadPending) return;
  let call;
  try {
    call = prepareToolkitCall();
    if (toolkitImpact(selectedCapability, call.body, call.slot) && !ui('toolkitConsent').checked) throw new Error('请先勾选确认执行此板端操作');
  } catch(error) { ui('toolkitStatus').textContent = error.message; return; }
  currentController = new AbortController();
  const controller = currentController;
  const started = performance.now();
  const deadline = setTimeout(()=>controller.abort(),600000);
  const item = selectedCapability;
  const snapshot = call;
  ui('toolkitRun').disabled = true;
  ui('toolkitBack').disabled = true;
  ui('toolkitFormFields').disabled = true;
  ui('toolkitCancel').hidden = false;
  ui('toolkitStreamControls').hidden = item.path !== CHAT || !call.body?.stream;
  ui('toolkitStatus').textContent = '正在请求后端…';
  ui('toolkitResponse').textContent = '';
  ui('toolkitAnswer').textContent = '';
  ui('toolkitReasoning').textContent = '';
  ui('toolkitReasoningWrap').hidden = true;
  let content = '', reasoning = '', raw = '', httpStatus = null;
  const showText = () => {
    const open = content.match(/^\s*<think>/);
    const end = content.indexOf('</think>');
    let answer = content, thought = reasoning;
    if (open) { thought += content.slice(open[0].length,end >= 0 ? end : undefined); answer = end >= 0 ? content.slice(end+8).trim() : ''; }
    ui('toolkitAnswer').textContent = answer || (thought.trim() ? '等待正式回答…' : '');
    ui('toolkitReasoning').textContent = thought;
    ui('toolkitReasoningWrap').hidden = !thought.trim();
  };
  activeStreamCall = snapshot;
  try {
    const response = await fetch(call.request.url,{...call.request.options,signal:controller.signal});
    httpStatus = response.status;
    ui('toolkitStatus').textContent = `HTTP ${httpStatus} · 接收数据中…`;
    await readToolkitResponse(response, event => {
      const data = event.data;
      if (event.kind === 'sse') {
        const delta = data.choices?.[0]?.delta;
        content = (content + (delta?.content || '')).slice(-1000000);
        reasoning = (reasoning + (delta?.reasoning_content || '')).slice(-1000000);
        raw = (raw + JSON.stringify(data) + '\n').slice(-64000);
        ui('toolkitResponse').textContent = raw;
      } else {
        ui('toolkitResponse').textContent = (typeof data === 'string' ? data : JSON.stringify(data,null,2)).slice(0,1000000);
        content = data?.choices?.[0]?.message?.content || '';
        reasoning = data?.choices?.[0]?.message?.reasoning_content || '';
      }
      showText();
    });
    ui('toolkitStatus').textContent = `HTTP ${httpStatus} · 已完成 · ${((performance.now()-started)/1000).toFixed(2)} 秒`;
    if (ui('toolkitAnswer').textContent === '等待正式回答…') ui('toolkitAnswer').textContent = '服务已结束，未返回正式回答。';
  } catch(error) {
    ui('toolkitStatus').textContent = error.name === 'AbortError' ? '已断开本次请求（或超过 10 分钟），板端是否停止由服务决定。' : `请求失败：${error.message}`;
    if (ui('toolkitAnswer').textContent === '等待正式回答…') ui('toolkitAnswer').textContent = '生成未完成。';
  } finally {
    clearTimeout(deadline); currentController = null; activeStreamCall = null;
    ui('toolkitRun').disabled = false; ui('toolkitBack').disabled = false;
    ui('toolkitFormFields').disabled = false; ui('toolkitCancel').hidden = true;
    ui('toolkitStreamControls').hidden = true; ui('toolkitConsent').checked = false;
  }
});

let activeStreamCall = null;
let controlBusy = false;
for (const action of ['pause','resume','interrupt']) {
  ui(`toolkit-${action}`).addEventListener('click', async () => {
    if (!activeStreamCall || controlBusy) return;
    const call = activeStreamCall;
    const slot = call.body.id_slot ?? call.slot;
    if (!confirm(`${action === 'pause' ? '暂停' : action === 'resume' ? '恢复' : '打断'} ${call.body.model} 的 Slot ${slot} 推理？`)) return;
    if (activeStreamCall !== call) return;
    controlBusy = true;
    try {
      const request = buildToolkitRequest({method:'POST',path:`/slots/{slot_id}/${action}`},{model:call.body.model},slot,call.base,location.href,ui('apiKeyInput').value.trim());
      const response = await fetch(request.url,{...request.options,signal:AbortSignal.timeout(10000)});
      await readToolkitResponse(response,event=>{ui('toolkitControlStatus').textContent=JSON.stringify(event.data);});
    } catch(error) { ui('toolkitControlStatus').textContent = `控制请求失败：${error.message}`; }
    finally { controlBusy = false; }
  });
}
ui('toolkitBack').addEventListener('click', showCapabilityList);
ui('toolkitCancel').addEventListener('click',()=>currentController?.abort());
