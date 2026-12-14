# VibeX 模型速览（插件用户视角）

> 本文档是 `vibex-re/MODELS.md` 的蒸馏版（2026-12-10 调研）。**完整逆向证据见仓库 vibex-re 会话产物**（CONTRACT.md、MODELS.md 与 `vibex-re/data/` 抓包）。

## 三个"模型"概念，别混

| 层 | 是什么 | 插件里对应 | 是否需登录 |
|---|---|---|---|
| 编码模型（coding LLM provider） | VibeX 编辑器"AI 写代码"用的 LLM，按项目可切 | 其中 5 个免费档是 provider 对话模型（`free-*`，app-ws 通道）；目录/切换请在 VibeX 网页操作（`code_models` 工具已于 1.4.0 移除） | 需要（未登录 401 TOKEN_MISSION，实测） |
| LLM 网关对话模型 | RunningHub OpenAI 兼容网关的聊天模型 | provider 对话模型（30 个） | 对话要 API Key（个人 key 实测可过鉴权）；目录公开 |
| AIGC 模型 | 生图/生视频/TTS/3D 等 endpoint | 不在插件内（`generate` 工具已于 1.4.0 移除，请用 RunningHub 网页/OpenAPI） | 企业级-共享 API Key |

## 编码模型：实测 17 个 provider（`GET /vc/api/llm-providers`）

档位：`lite`（免费额度）/ `lite-paid`（Lite 用尽后按量）/ `pro`（钱包/积分实扣，建议余额 ≥¥30 或 ≥3000 积分）/ `custom`。免费档也有 token 计费倍率（`quota_token_multiplier`），倍率越高免费额度消耗越快。

| provider id | 显示名 | 档位 | 上游 | 倍率 |
|---|---|---|---|---|
| free-qwen-3.8-flash-next | Free-Qwen3.8 Flash Next | lite | qwen/qwen3.8-flash-next | 0.01 |
| free-deepseek-v4.1-flash | Free-DSV4.1 Flash | lite | deepseek/deepseek-v4.1-flash | 0.5 |
| free-glm-5.2 | Free-GLM5.3 Flash | lite | glm/glm-5.3-flash | 0.5 |
| `0` | Free-Doubao2.1 Pro | lite | bytedance/doubao-seed-evolving | 1.0 |
| free-qwen-3.8-max | Free-Qwen3.8 Max | lite | qwen/qwen3.8-max | 2.0 |
| lite-paid | Lite 按量 | pro | xai/grok-4.6（跟随免费 Lite） | 1.0 |
| paid-qwen-3.8-flash-next / paid-glm-5.3-flash / paid-deepseek-v4.1-flash | 同名付费版 | pro | 对应免费档上游 | 1.0 |
| pro-0 | Doubao 2.1 Pro（7折） | pro | bytedance/doubao-seed-evolving | 1.0 |
| paid-qwen-3.8-max | Qwen3.8 Max | pro | qwen/qwen3.8-max | 1.0 |
| paid-kimi-k3 | Kimi K3（8.5折） | pro | moonshotai/kimi-k3 | 1.0 |
| paid-minimax-m4 | MiniMax M4 | pro | minimax/minimax-m4 | 1.0 |
| anthropic/claude-opus-4.7 | Claude Opus 4.7 | custom | 同 id | 1.0 |
| anthropic/claude-sonnet-4.6 | Claude Sonnet 4.6 | custom | 同 id | 1.0 |
| glm-5.1 | GLM 5.1 | custom | glm-5.1 | 1.0 |
| `2` | test | custom | bytedance/doubao-seed-evolving | 1.0 |

上游 LLM 目录 30 个（均 owned_by runninghub）：Qwen 3.6~4、DeepSeek v4/v4.1（flash/pro/vision-exp）、GLM 5.2~5.4、Doubao-Seed 2.0~2.1、Kimi K3/K3.1-pro、MiniMax M2.7/M3.1/M4，含 context 与 CNY/1K 双向单价——这就是 LLM 网关 CN 目录的来源（插件 `context.mjs` 里的 30 条兜底表即 2026-12-10 实测快照）。

## 免费编码模型（app-ws 通道，1.1.0 新增）

5 个 `free-*` 模型在 magpie 里可直接当对话模型用（config 静态表与 provider.models 均含，模型总数 35 = 30 网关 + 5 免费）。展示名/上下文取自 `src/models.mjs`：

| 模型 id | 展示名 | 倍率 | 上下文 | 上游 provider_id（站内） |
|---|---|---|---|---|
| free-qwen-3.8-flash-next | Free·Qwen3.8 Flash Next | 0.01× | 262144 | free-qwen-3.8-flash-next |
| free-deepseek-v4.1-flash | Free·DeepSeek V4.1 Flash | 0.5× | 1048576 | free-deepseek-v4.1-flash |
| free-glm-5.2 | Free·GLM 5.2 | 0.5× | 1048576 | free-glm-5.2 |
| free-qwen-3.8-max | Free·Qwen3.8 Max | 2× | 1000000 | free-qwen-3.8-max |
| free-doubao-2.1-pro | Free·Doubao 2.1 Pro | 1× | 262144 | `"0"`（脏 id，插件已映射） |

与网关模型的区别：

- **计费**：free-* 吃每日免费加权额度（1400 万/日，倍率越高消耗越快），不扣钱、不需要 API Key；网关模型按量计费（余额 0 → 429 `insufficient_quota`）。额度用尽报 `FREE_LLM_QUOTA_EXCEEDED`，次日 0 点重置。
- **通道**：free-* 不走 `llm.runninghub.cn`，由 `src/ws-bridge.mjs` 连 `wss://vibex.runninghub.cn/app-ws/<app_id>/ws`（Cookie 带 Rh-Accesstoken）驱动站内「AI 写代码」智能体：init_root（cwd=/workspace/app，meta 含 app_id/host_ip/host_ports）→ ready → new_session → prompt（permission_mode=dontAsk）→ 累加 `claude_event.stream_event.content_block_delta.text_delta` → result 收尾；ping 20s 保活、cancel 取消。loader 合成 OpenAI 兼容响应（流式/非流式）。
- **能力位**：编码智能体而非纯对话模型——不支持 OpenAI 工具调用、不支持图片输入（能力位如实 false），回答可能带建站口吻；每次请求 new_session 后多轮 messages 拍平成一段 prompt（system 最前）；需账号下至少一个 VibeX 项目（没有时插件会自动创建默认项目）。详见 KNOWN_ISSUES ⑫。

## LLM 网关对话模型

- CN：`https://llm.runninghub.cn/v1`；HK：`https://llm.runninghub.ai/v1`（独立域名，不能靠 baseURL 兜）。
- 目录 `/v1/models` 公开（实测 200）；**对话需 API Key**——个人 API Key 实测能过鉴权（见下「API Key 的获取与免费边界」），企业级-共享是另一种计费模式；网页令牌调网关实测 `APIKEY_USER_NOT_FOUND`。

## LLM 网关对话模型：30 个全表（2026-12-10 14:25 实测 `GET https://llm.runninghub.cn/v1/models`）

价格单位 CNY/1K token；`折后 = 原价 × discountRate`（`discountRate` 缺失按 1.0 计）。
**免费口径**：网关目录里没有任何 free 模型，30 个全部按量计费；真正"免费"只有站内 `lite` 档编码模型（吃每日加权额度）——1.1.0 起在 magpie 里也能直接用，就是上节「免费编码模型（app-ws 通道）」的 5 个 `free-*`。

| 模型 id | 上下文 | 输入原价 | 输出原价 | 折扣倍率 | 输入折后 | 输出折后 | 能力 |
|---|---|---|---|---|---|---|---|
| qwen/qwen3.8-flash-next | 262144 | 0.0008 | 0.0027 | 1.0 | 0.0008 | 0.0027 | 工具+视觉+推理 |
| qwen/qwen4-35b-a3b | 1048576 | 0.0004 | 0.0024 | 1.0 | 0.0004 | 0.0024 | 工具+视觉+推理 |
| deepseek/deepseek-v4.1-flash | 1048576 | 0.002 | 0.008 | 0.6 | 0.0012 | 0.0048 | 工具+视觉+推理 |
| deepseek/deepseek-v4-flash-vision-exp | 262144 | 0.002 | 0.008 | 1.0 | 0.002 | 0.008 | 工具+视觉 |
| deepseek/deepseek-v4-pro | 1048576 | 0.009 | 0.027 | 0.6 | 0.0054 | 0.0162 | 工具 |
| deepseek/deepseek-v4-flash | 1048576 | 0.003 | 0.009 | 0.6 | 0.0018 | 0.0054 | 工具 |
| glm/glm-5.4 | 1048576 | 0.008 | 0.028 | 0.9 | 0.0072 | 0.0252 | 工具+视觉+推理 |
| glm/glm-5.3 | 1048576 | 0.008 | 0.028 | 0.8 | 0.0064 | 0.0224 | 工具+推理 |
| glm/glm-5.3-flash | 1048576 | 0.00102 | 0.0034 | 0.8 | 0.000816 | 0.00272 | 工具+视觉+推理 |
| glm/glm-5.2 | 1000000 | 0.008 | 0.028 | 0.65 | 0.0052 | 0.0182 | 工具 |
| qwen/qwen3.8-max | 1000000 | 0.012 | 0.036 | 1.0 | 0.012 | 0.036 | 工具+推理+联网 |
| qwen/qwen3.7-max | 1000000 | 0.012 | 0.036 | 1.0 | 0.012 | 0.036 | 工具+推理+联网 |
| qwen/qwen3.8-omni-flash | 1000000 | 0.0008 | 0.0027 | 1.0 | 0.0008 | 0.0027 | 工具+视觉+音频输入 |
| qwen/qwen3.7-plus | 1000000 | 0.002 | 0.008 | 1.0 | 0.002 | 0.008 | 工具+视觉（分段计价） |
| qwen/qwen3.6-plus | 1000000 | 0.002 | 0.012 | 1.0 | 0.002 | 0.012 | 工具+视觉（分段计价） |
| qwen/qwen3.6-flash | 1000000 | 0.0012 | 0.0072 | 1.0 | 0.0012 | 0.0072 | 工具（分段计价） |
| qwen/qwen3.6-max-preview | 256000 | 0.009 | 0.054 | 1.0 | 0.009 | 0.054 | 工具（分段计价） |
| moonshotai/kimi-k3.1-pro | 1048576 | 0.013 | 0.068 | 0.85 | 0.01105 | 0.0578 | 工具+视觉+推理 |
| moonshotai/kimi-k3 | 1048576 | 0.02 | 0.1 | 0.85 | 0.017 | 0.085 | 工具+视觉+推理 |
| bytedance/doubao-seed-evolving | 262144 | 0.006 | 0.03 | 0.7 | 0.0042 | 0.021 | 工具+视觉 |
| bytedance/doubao-seed-2.1-pro | 262144 | 0.006 | 0.03 | 0.7 | 0.0042 | 0.021 | 工具+视觉 |
| bytedance/doubao-seed-2.1-turbo | 262144 | 0.003 | 0.015 | 0.7 | 0.0021 | 0.0105 | 工具+视觉 |
| bytedance/doubao-seed-2.1-lite | 1048576 | 0.0008 | 0.0027 | 0.7 | 0.00056 | 0.00189 | 工具+视觉 |
| bytedance/doubao-seed-2.0-pro | 262144 | 0.0032 | 0.016 | 0.85 | 0.00272 | 0.0136 | 视觉（分段计价） |
| bytedance/doubao-seed-2.0-code | 262144 | 0.0032 | 0.016 | 0.85 | 0.00272 | 0.0136 | 工具（分段计价） |
| bytedance/doubao-seed-2.0-lite | 262144 | 0.0006 | 0.0036 | 0.85 | 0.00051 | 0.00306 | 视觉（分段计价） |
| bytedance/doubao-seed-character | 131072 | 0.0008 | 0.002 | 1.0 | 0.0008 | 0.002 | 工具+视觉（分段计价） |
| minimax/minimax-m4 | 1000000 | 0.005 | 0.02 | 1.0 | 0.005 | 0.02 | 工具+视觉 |
| minimax/minimax-m3.1-flash | 1000000 | 0.001 | 0.004 | 1.0 | 0.001 | 0.004 | 工具+视觉 |
| minimax/minimax-m2.7 | 204800 | 0.0021 | 0.0084 | 无字段 | 0.0021 | 0.0084 | 工具 |

magpie 侧默认只暴露交互手选的前 24 个；补齐全部 30 个：

```powershell
magpie provider models vibex "+bytedance/doubao-seed-2.0-lite" "+bytedance/doubao-seed-character" `
  "+minimax/minimax-m4" "+minimax/minimax-m3.1-flash" "+minimax/minimax-m2.7" "+qwen/qwen3.6-max-preview"
# 验证：magpie provider vibex → models 30 exposed of 30
```

### API Key 的获取与免费边界（2026-12-10 实测）

UC API Key 接口（主站 bundle 实测）：

- `POST /uc/apiKey/get {type:"SHARED"}` 只回掩码 `xxxx****xxxx`，**永远拿不到明文**——key 丢了没法"再查一次"。
- `POST /uc/apiKey/createConsumer {}` 首次创建个人 key 返回完整 32 位 key；已存在则 301（非破坏）。插件 1.1.0 起登录后自动调用此接口拿对话 key。
- `GET /uc/openapi/reset` 重置个人 key，返回新完整 key，**旧 key 立即失效**（破坏性；请在 https://www.runninghub.cn/user-center/api-key 网页操作，1.4.0 起插件不再封装）。

免费边界：用个人 key 调 `https://llm.runninghub.cn/v1/chat/completions`（model `qwen/qwen3.8-flash-next`）鉴权通过，但返回 429 `insufficient_quota`（账户积分 0、钱包余额空）。**401 `APIKEY_USER_NOT_FOUND` 的根因是拿网页 JWT 当 key，个人 key 已根除；免费额度只覆盖 VibeX 站内编码模型（lite 档，每日加权额度 1400 万，今日已用 111721 / 0.8%，倍率 0.01 / 0.5 / 0.5 / 1 / 2）——1.1.0 起 magpie 里的 `free-*` 5 个模型走站内 app-ws 通道吃的正是这份额度；网关对话与 OpenAPI 是按量计费，要充值**（https://www.runninghub.cn/vip-rights/1 ）。共享 API Key 计费接口返回 `billingRate:6.00`（CNY），含义以官方文档为准。

## AIGC 模型：546 个 endpoint（model-registry.public.json，public-2026-04-29）

output_type 分布：video 241 / image 138 / LLM 文本 76 / 3d 48 / audio 43。主要家族（数量）：Kling 51、Seedance 32、MiniMax 30、Vidu 26、Wan+alibaba 25+42、Seedream 25、RHArt 全能聚合 59+49+8+17+26+8、Tripo ~40、TopazLabs 19、Mureka 17、PixVerse 15、HiTem3D 14、Marble 13 等。每个 endpoint 带 `endpoint/output_type/category/params` 完整参数 schema，可经 RunningHub OpenAPI v2 编程调用（如 `rhart-image-n-pro/text-to-image`）。

注意：注册表本身**不随插件发布**（`vibex-re/` 是开发期的抓包证据目录，不进 npm/plugin 包）。1.4.0 起插件不再封装 OpenAPI 任务通道（原 `generate` 工具已移除）；`input` 的字段名以 RunningHub 模型文档为准。带必填媒体字段的 271 个 endpoint 需要先把本机文件换成公网 URL。

官方文档口径：视频 322 / 图像 189 / 音频 47 / 3D 16 个模型（runninghub-api-doc-cn/llms.txt）。GPT/Gemini 在 AIGC registry 无独立家族；Claude 仅出现在编码侧 custom 档。

## 计费与额度（实测）

- Lite 日额度实测 `daily_token_limit` 1 亿（weighted 1400 万，display_scale 7.14），`token_ratio` 0.001，全平台日成本上限 ¥8000；缓存命中按 0.1 折算。
- 三种余额：新版积分制（`billing_version: NEW`，`/uc/point/summary` 的 balancePoint + 分桶）与旧版 RH币+钱包并存；门槛 lite_paid ¥10/1000 积分、pro/ultra ¥30/3000 积分；充值页 `https://www.runninghub.cn/vip-rights/1`（AIGC 余额不足跳 `/vip-rights/4`）。
- 创作者 markup：对访客调用 RunningHub 模型加价 0-100%，SKU 或 family（endpoint 前缀）钉住，最多 50 条；每日加价金额有平台上限。**插件未封装 markup 接口**，请在 VibeX 网页操作。
- 能力配置（`/vc/api/capabilities/options` 实测）：必需 `rh-aigc`（生图生视频）、`rh-llm`（LLM 文本）、`rh-ai-app`（AI 应用接入）；可选 `rh-login`、`local-auth`、`rh-agent`。请在 VibeX 网页配置（`capabilities` 工具已于 1.4.0 移除）。

## cost 单位与模态词表（1.3.13 审计口径）

- `provider.models` 的 `cost:{input,output}` 是上游 `pricing.input/output.amount` **原样透传**，数据单位列全为 **CNY/1K token**（如 qwen3.8-flash-next 0.0008、kimi-k3 0.02）。仅供展示，不参与路由/倍率（倍率走 `rate=pricing.discountRate`）。宿主契约对 cost 单位沉默：若按 OpenCode 血统的 per-1M 惯例解释，需自行 ×1000；插件不擅自换算，避免双重缩放。
- 契约面模态数组（config 静态表与 provider.models 的 `modalities.input/output`）只使用宿主五词表 `text/image/audio/video/pdf`：上游 `input_modalities` 里的 `file`/`document` 一律归一为 `pdf`（1.3.13 前原样透传，目录降级态 glm-5.4 与 doubao-seed 系 5 个模型的 PDF 输入不按宿主词表表态）。布尔能力位不受影响（`capabilities.input.pdf` 本就认 document/file/pdf 三词）。
