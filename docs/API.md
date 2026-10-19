# rkllm3-server HTTP 接口文档

> 适用对象：RKLLM3 Studio 前端工作台，以及任何通过 HTTP 调用开发板大模型服务的客户端。
>
> 依据：仅使用瑞芯微官方仓库 [airockchip/rknn3-toolkit](https://github.com/airockchip/rknn3-toolkit) `rknn3-runtime/rkllm3-server/` 下的 `README_CN.md`、`README_EN.md`、`test.py`、`test_multimodal.py`、`note.txt`（`main` 分支，V1.1.0，2026-08-26；README 与 `2136cc54` 版本一致）。
> 官方文档声明兼容 OpenAI 接口，文中标「OpenAI 规范」的字段是按 OpenAI 规范补充的，官方示例中没有直接出现；标「本项目」的是本仓库 nginx / 前端自己的实现，不属于板端接口。
> 服务端只以二进制发布，没有源码；官方文档以外是否还有接口，需要在板端实测。

## 1. 基本约定

| 项目 | 说明 |
| --- | --- |
| 服务 | `rkllm3-server`，基于 llama.cpp server 改造，运行在 RK 开发板上，默认端口 `8080` |
| 前端访问（本项目） | 浏览器访问 nginx（`127.0.0.1:8000`），nginx 同源转发 `/v1/`、`/health`、`/slots/`、`/lora-adapters` 到板端，见 `nginx/conf/nginx.conf` |
| 数据格式 | 请求与响应均为 `application/json`；流式回复为 `text/event-stream`（SSE） |
| 鉴权 | 可选 `Authorization: Bearer <key>`；板端未配置 key 时任意值或不带均可 |
| 超时 | 服务端读写超时由 `--timeout` 控制（默认 600 秒） |
| `model` 字段 | 单模型时可留空或填 `/v1/models` 返回的 `id`；用 `--params-file` 加载多个模型时**必须**指定 |
| 非 OpenAI 字段 | Python SDK 通过 `extra_body={...}` 传入（SDK 会合并到 JSON 顶层）；`note.txt` 的 curl 示例直接写在请求体顶层 |

### 1.1 错误格式

与 OpenAI 一致：

```json
{ "error": { "code": 400, "message": "Invalid slot id: 5", "type": "invalid_request_error" } }
```

官方文档中出现的 `type`：`invalid_request_error`（400）、`authentication_error`（401）、`unavailable_error`（503，模型加载中）、`not_supported_error`（501）。

（本项目）经 nginx 转发时还可能看到 nginx 自身的 HTML 错误页：`502` 板端不可达、`504` 等待超时、`413` 请求体超过 `client_max_body_size`（当前 50 MB）。

### 1.2 Slot（会话）概念

- 板端启动参数 `--n-session N` 创建 N 个 Slot，编号 `0 … N-1`，每个 Slot 拥有独立的 KV Cache 与对话上下文。
- 请求用 `id_slot` 选择 Slot，默认 `0`。**请求不能新建 Slot**，越界返回 `Invalid slot id: N`。
- 每个 Slot 可分别配置 `ctx-size`、`n-predict`、检查点策略（启动参数用 `#` 分隔，如 `-c 4096#2048`）。
- Slot 状态：`idle`（空闲）→ `processing`（推理中）⇄ `paused`（已暂停），`interrupt` 后回到 `idle`。
- 官方文档没有提供查询 Slot 数量或状态的接口，前端需要手动登记板端已有的 Slot。

## 2. 端点总览

| 分类 | 方法 | 路径 | 用途 |
| --- | --- | --- | --- |
| 服务 | GET | `/health` | 健康检查 |
| 服务 | GET | `/v1/models` | 已加载模型列表与元信息 |
| 推理 | POST | `/v1/chat/completions` | 对话补全（文本 / 图像 / 音频 / 视频帧），支持 SSE |
| 推理 | POST | `/v1/embeddings` | 文本向量（需以 `--embedding` 启动的向量模型） |
| Slot | POST | `/slots/{id}/pause` | 暂停推理，保留 KV Cache（需 `n-session ≥ 2`） |
| Slot | POST | `/slots/{id}/resume` | 从暂停处继续（需 `n-session ≥ 2`） |
| Slot | POST | `/slots/{id}/interrupt` | 终止推理并回到 idle，可顺带保存 KV Cache |
| KV Cache | POST | `/slots/{id}/kvcache/save` | 把空闲 Slot 的 KV Cache 写入板端文件 |
| KV Cache | POST | `/slots/{id}/kvcache/load` | 从板端文件加载 KV Cache（覆盖该 Slot） |
| LoRA | GET | `/lora-adapters` | 查询某 Slot 的 LoRA 适配器与比例（**GET 带 JSON body**） |
| LoRA | POST | `/lora-adapters` | 设置某 Slot 的 LoRA 比例 |

---

## 3. 服务类

### 3.1 GET `/health`

| 状态码 | 响应体 | 含义 |
| --- | --- | --- |
| 200 | `{"status": "ok"}` | 模型已加载，服务就绪 |
| 503 | `{"error": {"code": 503, "message": "Loading model", "type": "unavailable_error"}}` | 模型加载中 |

前端：顶栏状态灯，点击重新探测并显示延迟。

### 3.2 GET `/v1/models`

```json
{
  "object": "list",
  "data": [{
    "id": "Qwen2.5-3B",
    "object": "model",
    "created": 1735142223,
    "owned_by": "rknn",
    "meta": { "vocab_type": 2, "n_vocab": 128256, "n_ctx_train": 131072, "n_embd": 4096, "n_params": 8030261312, "size": 4912898304 }
  }]
}
```

- `id` 默认是 `-m` 指定的模型文件路径，可用 `--alias` 改成短名。
- 多模型加载时 `data` 有多项。
- `meta.n_ctx_train` 是训练上下文，**不是**板端实际的 `ctx-size`；采样默认值、Slot 数也无法从这里得到。

前端：顶栏模型标签、模型信息卡片（参数量、文件大小、词表、嵌入维度）。

---

## 4. 推理类

### 4.1 POST `/v1/chat/completions`

#### 4.1.1 标准字段

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `model` | string | 见 §1 |
| `messages` | array | `role` 为 `system` / `user` / `assistant`；`content` 为字符串或内容块数组（§4.1.3） |
| `stream` | bool | `true` 时以 SSE 返回 |
| `max_tokens` | int | OpenAI 字段，官方优先级打断示例中使用；与 `n_predict` 同时出现时的优先级文档未说明 |

#### 4.1.2 扩展字段（`extra_body`）

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `id_slot` | int | `0` | 使用哪个 Slot，需 `< n-session` |
| `cache_prompt` | bool | 未说明 | 对应 runtime 的 `keep_history`；`false` 时清空 KV Cache，相当于重置会话（来源：`test.py` 注释） |
| `n_keep` | int | 未说明 | 超出 context 时保留前 n_keep 个 KV Cache 不被覆盖；官方示例均取 `0`（来源：`test.py` 注释） |
| `n_predict` | int | Slot 的 `n-predict` | 本次最多生成的 token 数，`-1` 为上下文长度 |
| `chat_template_kwargs` | object | — | 当前请求的对话模板参数，如 `{"enable_thinking": false}` 关闭 Qwen3 等 Thinking 类模型的思考输出 |
| `temperature` | float | `--temp`（0.8） | 采样温度 |
| `top_k` | int | `--top-k`（40） | 0 = 禁用 |
| `top_p` | float | `--top-p`（0.9） | 1.0 = 禁用 |
| `repeat_penalty` | float | `--repeat-penalty`（1.0） | 1.0 = 禁用 |
| `frequency_penalty` | float | `--frequency-penalty`（0） | 0 = 禁用 |
| `presence_penalty` | float | `--presence-penalty`（0） | 0 = 禁用 |
| `lora` | array | 全 0 | `[{"name": "lora0_pattern0", "scale": 0.5}]`，未列出的适配器 scale 为 0；会覆盖 `/lora-adapters` 的设置 |
| `save_kvcache_path` | string | — | 本次生成**结束后**把 KV Cache 保存到板端路径（父目录须存在） |
| `load_kvcache_path` | string | — | 本次生成**开始前**从板端文件加载 KV Cache，随后照常处理 messages；与 save 不能同时出现 |
| `tie_word_embedding` | 0/1 | 启动值 | 仅当启动时启用 tie-word 且提供了 embed 文件时可按请求切换 |
| `checkpoint_start_pos` | int | Slot 现值 | 开始保存检查点的 token 位置，自动对齐到 128 |
| `checkpoint_interval` | int | Slot 现值 | 检查点间隔，0 = 禁用，自动对齐到 128 |
| `max_checkpoint_count` | int | Slot 现值 | 最多检查点数，超过 `(ctx - start) / interval` 时自动截断 |
| `checkpoint_tail_overwrite` | 0/1 | Slot 现值 | 1 = 最后一个检查点循环覆盖 |

说明：

- 检查点只对线性注意力 / 滑动窗口注意力模型（Qwen3.5、Gemma4 等）生效；请求不带这些字段时 Slot 保留原设置。
- 官方 README 的检查点、优先级打断的 curl / requests 示例把字段包在 `"extra_body": {...}` 对象里发送，而 `note.txt` 的 curl 示例写在顶层。本前端统一写在顶层（与 Python SDK 实际发出的 JSON 一致）。
- 采样参数的默认值为启动参数（括号内为 CLI 默认值），请求中的值覆盖它们。

#### 4.1.3 内容块类型

| `type` | 结构 | 前提 |
| --- | --- | --- |
| `text` | `{"type": "text", "text": "..."}` | — |
| `image_url` | `{"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,..."}}` | 启动时提供 `--model2` 视觉模型与 `--img-start/--img-end/--img-content` |
| `input_audio` | `{"type": "input_audio", "input_audio": {"data": "<纯 base64，不带 data: 前缀>", "format": "wav"}}` | 提供 `--model3` 音频模型、`--mel-filter`（部分模型）与 `--audio-*` |
| `video_frames` | `{"type": "video_frames", "video_frames": {"frames": ["data:image/jpeg;base64,...", ...]}}` | Qwen3-VL deepstack 管线，启动时提供 `--video-*`；服务端按帧对处理 |

OCR、目标检测等都是用提示词驱动的模型任务，没有独立接口。

#### 4.1.4 非流式响应

```json
{
  "id": "chatcmpl-xxx",
  "object": "chat.completion",
  "model": "Qwen2.5-3B",
  "choices": [{
    "index": 0,
    "finish_reason": "stop",
    "message": { "role": "assistant", "content": "...", "reasoning_content": "..." }
  }],
  "usage": { "prompt_tokens": 20, "completion_tokens": 128, "total_tokens": 148 }
}
```

- `finish_reason`：`stop` 正常结束；`length` 达到 `n_predict` / 上下文上限被截断；`tool_calls` 触发工具调用。
- `finish_reason` 的三种取值来自官方说明；`id`、`object`、`usage` 等为 OpenAI 规范字段，官方示例未展示，前端按可能缺失处理。
- 思考内容：`--reasoning-format none`（默认）时保留在 `message.content` 中（以 `<think>…</think>` 标签包裹，取决于模型模板）；`deepseek` 时放入 `message.reasoning_content`。

#### 4.1.5 流式响应（SSE）

```
data: {"choices":[{"index":0,"delta":{"content":"你"},"finish_reason":null}]}

data: {"choices":[{"index":0,"delta":{"content":"好"},"finish_reason":null}]}

data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{...}}

data: [DONE]
```

- 流式格式按 OpenAI 规范：每个事件为 `data: <JSON>` 加空行，结束时发送 `data: [DONE]`；官方示例以 `finish_reason == "stop"` 判断结束。
- 官方优先级打断流程说明：客户端断开连接后，服务器检测到连接关闭会取消任务、清理残留连接；要立即终止推理用 `interrupt`。

#### 4.1.6 多轮对话（官方 `test.py` 写法）

```python
# 第一轮：cache_prompt=False，清空该 Slot 的 KV Cache（可在此附加 system 提示词）
messages = [{"role": "system", "content": "..."}, {"role": "user", "content": "你好，我叫小明"}]
client.chat.completions.create(model="", messages=messages, stream=True,
    extra_body={"n_keep": 0, "cache_prompt": False, "id_slot": 0, "n_predict": 64})

# 之后每一轮：只发送新的 user 消息，cache_prompt=True，由 Slot 保留历史
client.chat.completions.create(model="", messages=[{"role": "user", "content": "我叫什么名字？"}], stream=True,
    extra_body={"n_keep": 0, "cache_prompt": True, "id_slot": 0, "n_predict": 64})
```

- 上下文保存在 Slot 的 KV Cache 里，客户端**不重复发送历史**；输入 `reset` 时下一轮重新使用 `cache_prompt=False`。
- 多 Session 时每个 Slot 独立维护上下文（`id_slot` 区分），同一 Slot 被其他请求使用后，原上下文即被改变。

本工作台的做法：

- 每个会话绑定一个 Slot。Slot 仍持有本会话上下文时，按官方写法只发新消息 + `cache_prompt:true`。
- 无法确认 Slot 持有本会话（首轮、刷新页面后、请求出错或被停止后、重新生成、切换模型或地址）时，发送 `cache_prompt:false` + 系统提示词 + 本会话已完成的问答 + 新消息，重建一次后再回到增量模式。这一步是依据 `cache_prompt:false` 的语义推出的，官方示例没有直接演示。
- 恢复过 KV Cache 的会话需要重建时，改为 `load_kvcache_path` + 恢复之后的问答 + 新消息（官方：加载后 messages 仍会被处理，可用于追加新消息）。

### 4.2 POST `/v1/embeddings`

请求（官方示例）：

```json
{ "model": "Qwen3-Embedding-4B", "input": "需要编码的文本", "encoding_format": "float" }
```

响应（官方示例只读取 `data[0].embedding`，其余字段按 OpenAI 规范）：

```json
{ "object": "list", "data": [{ "object": "embedding", "index": 0, "embedding": [0.012, -0.034, ...] }], "usage": { "prompt_tokens": 8, "total_tokens": 8 } }
```

- 需要以 `--embedding` 启动的向量模型；普通对话模型调用会失败或返回无意义结果。
- 官方示例的 `input` 是单个字符串；OpenAI 规范允许字符串数组，但官方未说明是否支持，前端逐条请求。
- 接口只返回向量，不含向量库 / 检索能力，相似度在前端计算。

---

## 5. Slot 控制

三个接口的请求体相同，`model` 仅多模型时需要：

```json
{ "model": "model_alias" }
```

### 5.1 POST `/slots/{id}/pause`

暂停推理，保留 KV Cache。**要求 `--n-session ≥ 2`**。

成功：`{"success": true, "id_slot": 0, "state": "paused"}`

| 400 错误 | 原因 |
| --- | --- |
| `Slot is already paused` | 已在暂停 |
| `Slot is not in a pausable state` | idle 或其他不可暂停状态 |
| `Invalid slot id: N` | 越界 |

### 5.2 POST `/slots/{id}/resume`

成功：`{"success": true, "id_slot": 0, "state": "resumed"}`；错误：`Slot is not paused, cannot resume`、`Invalid slot id: N`。

### 5.3 POST `/slots/{id}/interrupt`

终止推理、Slot 回到 idle。可选 `save_kvcache_path`，打断后一步保存 KV Cache 与推理状态（状态文件自动为 `xxx.kv.json`）。

```json
{ "model": "", "save_kvcache_path": "/data/kvcache/task.kv" }
```

成功：`{"success": true, "id_slot": 0, "state": "idle", "kvcache_saved": true, "kvcache_path": "/data/kvcache/task.kv"}`（未传路径时没有后两个字段）

错误：`Slot is not processing, cannot interrupt`、`Invalid slot id: N`。

**优先级打断流程**：① 低优先级任务流式运行 → ② `interrupt` + `save_kvcache_path` → ③ 断开旧连接 → ④ 在同一 Slot 跑高优先级任务 → ⑤ 用**完全相同的 messages** + `load_kvcache_path` 重新请求，从打断处继续生成。

---

## 6. KV Cache

两个独立接口都要求目标 Slot **处于 idle**。

### 6.1 POST `/slots/{id}/kvcache/save`

```json
{ "model": "", "path": "/data/kvcache/backup.kv" }
```

成功：`{"success": true, "id_slot": 0, "path": "/data/kvcache/backup.kv"}`

错误：`'path' is required for kvcache save`、`Invalid slot id: N`、`Failed to save kvcache for slot`（Slot 忙或路径无效）。

### 6.2 POST `/slots/{id}/kvcache/load`

请求同上。加载会**覆盖**该 Slot 当前 KV Cache，可用于重启后续接对话、跨 Slot 迁移、预热公共前缀。

错误：`'path' is required for kvcache load`、`Invalid slot id: N`、`Failed to load kvcache for slot`（Slot 忙或文件不存在）。

### 6.3 随聊天请求保存 / 加载

在 `/v1/chat/completions` 中使用 `save_kvcache_path` / `load_kvcache_path`（§4.1.2）。相关错误：

- `'save_kvcache_path' and 'load_kvcache_path' cannot both be set in the same request`
- `directory for 'save_kvcache_path' does not exist: ...`
- `file for 'load_kvcache_path' does not exist: ...`

路径都是**开发板文件系统**上的绝对路径，浏览器无法读写这些文件。

---

## 7. LoRA

启动时用 `--lora-weight` 加载；一个文件可含多个适配器，所有 Slot 共享适配器，但每个 Slot 的 scale 独立，默认全部为 0。

### 7.1 GET `/lora-adapters`

请求体（GET 携带 JSON body）：

```json
{ "model": "Qwen2.5-3B-Instruct", "id_slot": 0 }
```

响应：

```json
[ { "name": "lora0_pattern0", "scale": 0.0 }, { "name": "lora1_pattern0", "scale": 0.0 } ]
```

浏览器 `fetch` 不允许 GET 带 body，所以 nginx 提供了适配路由 `POST /api/toolkit/lora-query`，它把请求以 GET 方法连同 body 转发到板端 `/lora-adapters`。这条路由只在同源 `/v1` 模式下可用。

### 7.2 POST `/lora-adapters`

```json
{ "model": "Qwen2.5-3B-Instruct", "id_slot": 0, "lora": [ { "name": "lora0_pattern0", "scale": 0.2 }, { "name": "lora1_pattern0", "scale": 0.8 } ] }
```

从列表移除或设 scale 为 0 即禁用。注意：之后任一聊天请求带 `lora` 字段都会覆盖这里的设置。

---

## 8. 官方文档未提供的能力

以下能力在官方 rkllm3-server 文档中没有对应 HTTP 接口：

| 能力 | 官方文档中的替代方式 |
| --- | --- |
| 查询 Slot 数量 / 状态、当前 ctx-size、采样默认值 | 无；这些由启动参数决定 |
| 不发聊天请求而立即清空 KV Cache | 下一次请求带 `cache_prompt:false` |
| 加载 / 卸载模型、修改 n-session | 启动参数或 `--params-file`，需重启服务；集成场景可用 `librkllm3-server.so` 的 `start_server` / `stop_server` |
| 上传 LoRA 权重 | 只能启动时 `--lora-weight` |
| 对话摘要压缩 | 无；检查点只是 KV 快照，不是摘要 |

官方错误类型示例中出现过 `This server does not support metrics endpoint.`（501），说明 metrics 接口不可用。

## 9. 影响前端行为的启动参数

| 参数 | 对前端的影响 |
| --- | --- |
| `--n-session` | 可用 Slot 数；`< 2` 时暂停 / 继续不可用 |
| `-c, --ctx-size` | 上下文上限，超出后回复以 `length` 截断或报错 |
| `-n, --n-predict` | 默认生成长度（默认 -1 = 上下文大小） |
| `--reasoning-format` | `none`：思考在 `content` 的 `<think>` 中；`deepseek`：在 `reasoning_content` 中 |
| `--reasoning on/off/auto` | 服务端思考默认值，请求可用 `chat_template_kwargs` 覆盖 |
| `--model2` / `--model3` | 是否支持图像 / 音频输入 |
| `--video-*` | 是否支持 `video_frames` |
| `--embedding` | 以向量模型启动，此时应使用 `/v1/embeddings` |
| `--lora-weight` | 是否有 LoRA 可查询 |
| `--alias` | `/v1/models` 返回的 `id` |
| `--timeout` | 服务端读写超时 |

## 10. 工作台功能与接口对应

| 工作台位置 | 调用的接口 |
| --- | --- |
| 顶栏状态 / 模型 | `GET /health`、`GET /v1/models`；加载多个模型时可在顶栏或参数面板切换，请求的 `model` 随之改变（官方：多模型加载时 `model` 必填） |
| 对话 · 发送 | `POST /v1/chat/completions`（§4.1.6 的增量写法，`id_slot`、`cache_prompt`、可选生成参数） |
| 对话 · 图片 / 音频 / 视频帧 | 同上，内容块 `image_url` / `input_audio` / `video_frames`；图片与音频可放在同一条消息里，顺序与官方 Omni 示例一致：`image_url`、`input_audio`、`text` |
| 对话 · 暂停 / 继续 / 停止 | `POST /slots/{id}/pause`、`resume`、`interrupt` |
| 对话 · 保存并停止 / 继续生成 | 官方优先级打断流程（§5.3）：`interrupt` 带 `save_kvcache_path` → 断开连接 → 用完全相同的请求加 `load_kvcache_path` 重发，从停止处继续 |
| 会话 · 归档 / 激活 | 归档前 `POST /slots/{id}/kvcache/save` 保存本会话 KV Cache；激活后首次请求带 `load_kvcache_path` + 新消息；文件不可用时回退为 `cache_prompt:false` 完整重建 |
| 对话 · 保存 / 恢复缓存 | `POST /slots/{id}/kvcache/save`、`load`；恢复后直接续接，需要重建时带 `load_kvcache_path` |
| 参数面板 · LoRA | `GET`（经本项目 nginx 适配）/ `POST /lora-adapters`，聊天请求带 `lora` |
| 向量实验室 | `POST /v1/embeddings`，前端计算余弦相似度 |
| 接口调试台 | 以上全部端点，可编辑请求体并查看原始响应 |
