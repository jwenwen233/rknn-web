// 向量实验室：POST /v1/embeddings 逐条生成向量，在浏览器中计算余弦相似度。
const $ = (id) => document.getElementById(id);
const studio = () => window.studio;
const SAMPLE = {
  query: "开发板的 NPU 算力有多少？",
  texts: [
    "RK3588 内置 6 TOPS 算力的 NPU，支持 INT4/INT8/INT16/FP16 混合运算。",
    "RKNN-Toolkit 可以把 PyTorch、ONNX 等模型转换为 RKNN 格式，部署到瑞芯微芯片。",
    "今天下午有雷阵雨，出门记得带伞。",
    "rkllm3-server 提供 OpenAI 兼容接口，可以直接用 openai-python 调用。",
  ],
};
let lastResult = null;
let running = false;

function addText(value = "") {
  const row = document.createElement("div");
  row.className = "embed-text-row";
  const label = document.createElement("span");
  label.className = "embed-index";
  const input = document.createElement("textarea");
  input.className = "form-control";
  input.rows = 2;
  input.value = value;
  input.placeholder = "候选文本";
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "icon-only";
  remove.title = "移除";
  remove.setAttribute("aria-label", "移除");
  remove.textContent = "×";
  remove.addEventListener("click", () => { row.remove(); renumber(); });
  row.append(label, input, remove);
  $("embedTexts").append(row);
  renumber();
  return input;
}

function renumber() {
  [...$("embedTexts").children].forEach((row, i) => (row.firstChild.textContent = `T${i + 1}`));
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

async function embed(text, model) {
  const base = studio().apiBase();
  const t0 = performance.now();
  const response = await fetch(`${base}/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...studio().authHeaders() },
    body: JSON.stringify({ model, input: text, encoding_format: "float" }),
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) throw new Error(await studio().readErrorMessage(response));
  const data = await response.json();
  if (data.error) throw new Error(data.error.message || JSON.stringify(data.error));
  const vector = data.data?.[0]?.embedding;
  if (!Array.isArray(vector) || !vector.length || vector.some(x => !Number.isFinite(x))) {
    throw new Error("未返回有效向量，请确认板端以 --embedding 启动了向量模型");
  }
  return { vector, ms: Math.round(performance.now() - t0), tokens: data.usage?.prompt_tokens ?? null };
}

// 相似度 → 背景色深浅（-1..1 映射到 0..1）
function heat(value) {
  const t = Math.max(0, Math.min(1, (value + 1) / 2));
  return `color-mix(in oklab, var(--accent) ${Math.round(t * t * 85)}%, transparent)`;
}

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function renderResults({ query, items }) {
  const box = $("embedResults");
  box.replaceChildren();
  const dims = items[0].vector.length;
  const stats = el("div", "stat-row");
  const totalMs = items.reduce((s, x) => s + x.ms, 0) + (query?.ms || 0);
  for (const [k, v] of [["向量维度", dims], ["文本数", items.length], ["总耗时", `${totalMs} ms`], ["平均", `${Math.round(totalMs / (items.length + (query ? 1 : 0)))} ms/条`]]) {
    const tile = el("div", "stat-tile");
    tile.append(el("span", "stat-label", k), el("strong", "stat-value", String(v)));
    stats.append(tile);
  }
  box.append(stats);

  if (query) {
    box.append(el("h3", "result-title", "检索排序（与查询文本的余弦相似度）"));
    const ranked = items.map((item, i) => ({ i, text: item.text, score: cosine(query.vector, item.vector) })).sort((a, b) => b.score - a.score);
    const list = el("ol", "rank-list");
    for (const r of ranked) {
      const li = el("li");
      const bar = el("span", "rank-bar");
      bar.style.width = `${Math.max(2, ((r.score + 1) / 2) * 100)}%`;
      li.append(el("span", "rank-score", r.score.toFixed(4)), el("span", "rank-tag", `T${r.i + 1}`), el("span", "rank-text", r.text), bar);
      list.append(li);
    }
    box.append(list);
  }

  if (items.length > 1) {
    box.append(el("h3", "result-title", "相似度矩阵"));
    const wrap = el("div", "matrix-wrap");
    const table = el("table", "sim-matrix");
    const head = el("tr");
    head.append(el("th"));
    items.forEach((_, i) => head.append(el("th", "", `T${i + 1}`)));
    table.append(head);
    items.forEach((a, i) => {
      const tr = el("tr");
      const th = el("th", "", `T${i + 1}`);
      th.title = a.text;
      tr.append(th);
      items.forEach((b, j) => {
        const v = i === j ? 1 : cosine(a.vector, b.vector);
        const td = el("td", "", v.toFixed(3));
        td.style.background = heat(v);
        td.title = `T${i + 1} · T${j + 1}：${v.toFixed(6)}`;
        tr.append(td);
      });
      table.append(tr);
    });
    wrap.append(table);
    box.append(wrap);
  }

  const details = el("details", "vector-peek");
  details.append(el("summary", "", "查看各向量前 8 维"));
  const pre = el("pre", "code-block");
  pre.textContent = items.map((x, i) => `T${i + 1}  ‖v‖=${Math.hypot(...x.vector).toFixed(4)}  [${x.vector.slice(0, 8).map(v => v.toFixed(4)).join(", ")}, …]`).join("\n");
  details.append(pre);
  box.append(details);
}

async function run() {
  if (running) return;
  const texts = [...$("embedTexts").querySelectorAll("textarea")].map(t => t.value.trim()).filter(Boolean);
  const queryText = $("embedQuery").value.trim();
  if (!texts.length) { $("embedStatus").textContent = "请至少填写一段候选文本"; return; }
  const model = $("embeddingModelInput").value.trim() || studio().activeModel() || "";
  running = true;
  $("btnEmbedRun").disabled = true;
  const status = $("embedStatus");
  status.classList.remove("error");
  try {
    const items = [];
    let query = null;
    if (queryText) {
      status.textContent = "正在编码查询文本…";
      query = { text: queryText, ...(await embed(queryText, model)) };
    }
    for (let i = 0; i < texts.length; i++) {
      status.textContent = `正在编码 T${i + 1} / ${texts.length}…`;
      items.push({ text: texts[i], ...(await embed(texts[i], model)) });
    }
    if ([query, ...items].filter(Boolean).some(x => x.vector.length !== items[0].vector.length)) throw new Error("各条向量维度不一致");
    lastResult = { model, query, items };
    renderResults(lastResult);
    $("btnEmbedCopy").disabled = false;
    status.textContent = `完成 · 模型 ${model || "（默认）"}`;
  } catch (error) {
    status.textContent = `请求失败：${error.message}`;
    status.classList.add("error");
  } finally {
    running = false;
    $("btnEmbedRun").disabled = false;
  }
}

window.addEventListener("DOMContentLoaded", () => {
  for (const text of SAMPLE.texts.slice(0, 2)) addText(text);
  $("btnEmbedAdd").addEventListener("click", () => addText().focus());
  $("btnEmbedSample").addEventListener("click", () => {
    $("embedTexts").replaceChildren();
    SAMPLE.texts.forEach(t => addText(t));
    $("embedQuery").value = SAMPLE.query;
  });
  $("btnEmbedRun").addEventListener("click", run);
  $("btnEmbedCopy").addEventListener("click", async () => {
    if (!lastResult) return;
    const data = { model: lastResult.model, query: lastResult.query && { text: lastResult.query.text, embedding: lastResult.query.vector }, items: lastResult.items.map(x => ({ text: x.text, embedding: x.vector })) };
    const ok = await studio().copyText(JSON.stringify(data));
    studio().toast(ok ? "已复制向量 JSON" : "复制失败");
  });
});
