# magpie-vibex

VibeX（RunningHub）provider 插件：LLM 网关模型、免费编码模型、浏览器登录与额度卡片。1.6.0 增加免费容器自愈、动态 lite 模型发现、统一错误映射、代理对安全截断与发布门；1.5.0 起免费通道不再提供文本工具桥。项目、源码、发布、生图生视频等站点功能请在 VibeX 网页操作。

安装：

```powershell
magpie plugin add github:nircikt/magpie-vibex
magpie provider on vibex
```

登录方式：

- 一键导入本机浏览器里的 VibeX 登录态
- 打开 RunningHub 登录页并自动完成登录
- 粘贴 VibeX 网页令牌
- 粘贴 RunningHub API Key

模型：

- `https://llm.runninghub.cn/v1` 提供 OpenAI 兼容网关模型，目录随上游 `/v1/models` 更新
- `free-*` 提供免费编码模型，使用 VibeX 每日免费额度，不需要 API Key；1.6.0 起从 `/vc/api/llm-providers` 动态发现 lite 档，失败时回退静态 5 条
- `region: "hk"` 可切换到香港网关

## 能力边界

| 能力 | 网关模型 | `free-*` 免费编码模型 |
|---|---|---|
| 聊天 / 流式 | 是 | 是 |
| 多轮上下文 | 是 | 是（插件拍平后重发） |
| 原生 `tools` / `tool_calls` | 按上游能力透传 | **否**；携带 `tools` 会返回 400 |
| `response_format` | 透传 | **否**；会返回 400 |
| 图片 / 音频 / 视频输入 | 按上游能力 | **否**，非文本块会被忽略并提示 |
| 思考内容 | 按上游返回 | 仅普通正文，不返回 reasoning 通道 |

## 已知限制

- `free-*` 的 prompt 上限是 60,000 字符，对外 `limit.context` 按保守系数反推为 30,000 token；宿主据此压缩，不要按上游标称 1M 窗口理解。
- 免费通道同一项目串行执行，并发请求会排队；app 池默认 5，可用 `MAGPIE_VIBEX_MAX_APPS`（1–10）调整。
- `temperature`、`max_tokens`、`stop`、`top_p` 在免费通道没有上游等价参数，当前不生效；`n>1` 返回 400。
- 平台停机容器首次会 `/start`；10 分钟仍 `not_created` 会自动新建一个项目并复用。
- 上游对账号限制免费编码能力时（`USER_PERMISSION_BLOCKED`）会返回 403 并记住 24h；此时请改用网关模型或更换账号。
- 免费模型目录动态发现失败时回退静态 5 条；该回退表随发版更新。
- `provider.models` 是全局目录，不按账号过滤。只有账号库里所有账号都有网页令牌时才展开 `free-*`，避免纯 API Key 账号选中后 404。
- 上游协议非公开，出错时优先看 `magpie provider test vibex` 与 `magpie plugin list` 的账号状态。
- 完整端点/协议边界见 [`docs/PROTOCOL-MATRIX.md`](docs/PROTOCOL-MATRIX.md)；未实测的 `/responses`、Anthropic Messages、Gemini、音频/生图不伪装支持。

插件会展示 VibeX 每日 Lite 额度与 RunningHub 积分余额。网页令牌和自动续期状态由插件与 Magpie 管理，API Key 只用于网关请求。

验证安装：

```powershell
magpie plugin list
magpie providers
magpie provider test vibex
magpie models
```

开发检查：`node scripts/check.mjs && node --test`

插件选项：`region`、`rhApiKey`、`timeoutMs`、`idleTimeoutMs`、`firstByteMs`。需要完整站点功能时，请直接使用 [VibeX](https://vibex.runninghub.cn/) / [RunningHub](https://www.runninghub.cn/) 网页。
