# 协议矩阵（1.6.0）

只记录**已实测**与**候选未证实**，不把猜测写成支持。Magpie 升级或上游改协议后重跑本表。

## 已实现/已实测

| 通道 | 端点 | 传输 | 请求 | 响应 | 能力 |
|---|---|---|---|---|---|
| 网关模型 | `https://llm.runninghub.cn/v1/chat/completions`（HK: `.ai`） | HTTP JSON / SSE | OpenAI chat completions；`tools` 原样透传 | OpenAI JSON / SSE；保留 `tool_calls`、`usage`、`reasoning_*` | 文本、流式、按上游能力工具/图片/PDF |
| 网关目录 | `/v1/models` | HTTP JSON | GET | OpenAI model list | 动态模型目录、成本/模态映射 |
| 免费编码 | `wss://vibex.runninghub.cn/app-ws/<app_id>/ws` | WebSocket JSON 帧 | `init_root → ready → new_session → prompt` | `claude_event` 文本 delta + `result` 收口 | 文本、多轮（插件拍平重发）、每日 Lite 额度 |
| 免费目录 | `/vc/api/llm-providers` | HTTP JSON | GET + `Rh-Accesstoken` | provider 列表，`billing_tier=lite` | 1.6.0 起动态发现，失败回退静态 5 条 |
| 额度 | `/vc/api/me/lite-usage`、积分接口 | HTTP JSON | GET | Lite token/成本/重置时间、积分余额 | usage 卡片 |
| 登录/续期 | `/vc/api/capabilities`、`/uc/token`、浏览器 LevelDB | HTTP / 本机文件 | OAuth/粘贴/API Key | JWT access + refresh | 一键导入、SSO、粘贴、自动续期 |

## 候选/未证实（未实现）

| 协议 | 状态 | 说明 |
|---|---|---|
| OpenAI `/responses` | 未验证 | 不因 Magpie 支持就假装上游支持；需抓请求/响应后再加适配器 |
| Anthropic `/messages` | 未验证 | 同上 |
| Gemini `streamGenerateContent` | 未验证 | 同上 |
| AG-UI / 私有 RPC | 未验证 | app-ws 目前是私有 WS 帧，不是 AG-UI |
| 图片生成/视频/音频/TTS/ASR | 未验证 | 站点功能请在 VibeX 网页操作；未确认可用的 provider 路由不加入 |

## 错误与边界

- 免费通道：`free-*` 不支持 OpenAI `tools`/`functions`/`response_format`，携带返回 400。
- 免费通道 prompt：60,000 字符硬上限；对外 `limit.context` 按 2 字符/token 反推 30,000。
- 免费并发：同一 app 一回合锁，插件按 app 池（默认 5，`MAGPIE_VIBEX_MAX_APPS` 1–10）排队。
- 网关 429：恒带 `Retry-After`；额度/余额文案命中网关词表。
- 首字节前失败返回真实 HTTP 状态；首字节后失败用 SSE error 帧。
