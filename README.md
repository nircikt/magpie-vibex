# VibeX（RunningHub）for magpie

一句话：一个 magpie 插件封装 VibeX（RunningHub 出品的 AI 应用构建器，https://vibex.runninghub.cn/）的对话通道——RunningHub LLM 网关 30 个对话模型 + 5 个免费编码对话模型（free-*，吃每日免费额度）+ 四条一键登录路径 + 额度卡片。**1.4.0 起精简为纯 provider 插件**：站点管理工具面（宿主经 `/mcp/magpie/tools` 暴露的 17 个 tool）已整体移除，项目/源码/发布/广场/生图生视频等操作请在 VibeX / RunningHub 网页完成。

- 插件 id / provider id：`vibex`（显示名 VibeX，包名 magpie-vibex，1.4.0）
- 开发反哺：本插件实战补出的 6 条 dsh-plugin-dev 技能原没有的模式（应用池并发/异步激活/role 宽限帧/多账号指纹隔离等）见 [docs/SKILL-LESSONS.md](docs/SKILL-LESSONS.md)，已合入技能 `battle-tested.md` N 章。
- 前置条件：Node ≥ 20；同一账号在 VibeX 网页登录过一次最方便

## 1.4.0 精简说明

移除的内容（相对 1.3.21）：

- `tool` 钩子与全部 17 个站点工具（account/models/code_models/capabilities/apps/app_create/app_action/app_detail/app_source/publish/gallery/activities/favorites/comments/stats/generate/api_key），即宿主 MCP 工具面上本插件的全部条目。
- 工具专属模块 `src/tools.mjs`、`src/vibex.mjs`（站点写客户端）、`src/upload-guard.mjs`（上传守卫）与对应测试。
- `rh-key.mjs` 的破坏性 `resetOpenapiKey`（重置请到 https://www.runninghub.cn/user-center/api-key 网页操作）。

保留的内容：provider 对话模型（30 网关 + 5 免费）、四条登录路径与令牌自动续期、额度卡片（usage）。免费通道需要的 VibeX 项目在账号没有时会**自动创建默认项目**（原 `app_create` 的底层能力仍在 ws-bridge 内）。需要旧工具面的用户可继续安装 1.3.21（`github:nircikt/magpie-vibex#386ae1a`）。

## 功能矩阵

### 登录（4 条路径）

| 路径 | 类型 | 怎么做 | 适合谁 | 结果里的凭据 |
|---|---|---|---|---|
| 一键导入本机登录态 | oauth | 直接扫本机 Chrome/Edge/Brave/360/QQ 等 Chromium 系浏览器的 Local Storage LevelDB，读出 Rh-Accesstoken（JWT）并用 `/vc/api/capabilities` 验真，零操作 | 本机浏览器登录过 VibeX 的人（最快） | 网页令牌 + 本机环境变量里若有 RH_API_KEY 会一并作为对话 key |
| 打开 RunningHub 登录页 | oauth | 打开 `runninghub.cn/sso-login?returnUrl=…`，你登录后插件轮询本机 LevelDB 的新令牌（前 30s 每 2s，之后退避 4s/8s；文件 mtime 未变不重读），最多等 3 分钟 | 本机没登录过的人 | 网页令牌（同样自动找对话 key） |
| 粘贴 VibeX 网页令牌 | api | 从浏览器 cookie 复制 Rh-Accesstoken 的值（粘整条 Cookie 头也行，会自动抽 `Rh-Accesstoken=`）；粘成 API Key 也会被自动识别并按 API Key 收 | 浏览器数据目录自定义 / 远程环境 | 网页令牌（验真通过才收） |
| 粘贴 RunningHub API Key | api | 从 https://www.runninghub.cn/user-center/api-key 复制（个人 API Key 实测能过网关鉴权；企业级-共享是另一种计费模式，接口返回 `billingRate:6.00`，含义以官方文档为准） | 只想用模型对话，不需要站点功能 | API Key；若本机另有有效网页令牌会顺手带上 |

网页令牌为什么不能聊天：VibeX 网页令牌（JWT，`Rh-Accesstoken`）只被站点接口 `/vc/api` 接受；拿它调 LLM 网关实测返回 `APIKEY_USER_NOT_FOUND`（见 docs/KNOWN_ISSUES.md ①⑩）。插件会明确报错并保留登录态（HTTP 401 + `vibex_web_token_is_not_api_key`）。**1.1.0 起登录后自动 `createConsumer` 获取个人对话 API Key（非破坏），此 401 已根除**。

令牌自动刷新（1.3.0 起 / 1.3.1 加固）：网页令牌按 epoch 轮换，浏览器刷新会话后旧令牌一律 412 `TOKEN_INVALID`（实测 14:25 可用 → 14:38 全 412）。主路径完全服务端化：`POST https://www.runninghub.cn/uc/token/refresh`（只认 `Authorization: Bearer <seed>`；实测 body / `grant_type` / `rh-client-type` / GET-vs-POST 都不参与鉴权）直接换新 access（+24h）与新 refresh_token（+48h），写回插件自有分会话缓存 `vibex-session-<fp>.json`。触发点：① **登录/导入成功即铸一枚 refresh_token**（48h 窗口从第一天起，不必等首次续期）；② 每次请求前 access 剩 <30min 顺手续；③ 按账号目录分装的保活定时器每 30min 巡检、剩 <12h 就续（空闲也维持）；④ 遇 412 时服务端续期优先，失败才回落「本机浏览器 Local Storage 取令牌」。三处并发续期共用一个单飞表（**1.3.3 起按「目录+账号作用域」合并**——作用域已知时同账号只有一把锁，轮换型 refresh_token 不会被并发烧穿；作用域未知才回落到含完整 seed 的键）与令牌收养闸（必须有 `sub`、归属一致、`exp` 不得变小），杜绝串号与令牌降级。**access 真过期且 48h refresh 窗口也错过，或同一账号在别处（浏览器/另一台机）先刷新过导致 epoch 前进，本地副本才会被判无效——此时 412 自愈回落到浏览器取令牌，仍失败才需手动重登一次。** 全程不写 magpie 的 `plugin-auth.json`（refresh_token 也只落插件自有缓存）。<br>**1.3.2 起与宿主续期调度对齐**：登录/导入结果带 `refresh` + 毫秒 `expires`，宿主才会把账号落成 `type:"oauth"` 并纳入自己的续期排程与 `keepSignedIn`（此前只落 `type:"api"`，宿主那条链路对 vibex 从未生效）；静态 API Key 账号刻意不带这两个字段（无续期端点）。`auth.refresh` 按宿主 `renewLocked` 的实调形状接收**账号记录对象**，成功补 `expires`、失败返回 `undefined` 走指数退避。

### provider 对话模型（35 个 = 30 网关 + 5 免费编码，OpenAI 兼容）

| 项 | 说明 |
|---|---|
| CN 网关 | `https://llm.runninghub.cn/v1`（默认），目录接口 `/v1/models` 公开可读，实测 30 个模型（见 docs/MODELS.md） |
| HK 网关 | `https://llm.runninghub.ai/v1`，插件 options 里 `region: "hk"` 切换 |
| 目录来源 | 运行时拉 `/v1/models`（成功缓存 10 分钟，失败短缓存 30 秒并回落到 30 条静态兜底表），能力位（vision/tools/reasoning/context/价格）全部来自目录 |
| 对话要求 | **API Key**：个人 API Key 实测能过网关鉴权（`createConsumer` 首次免费拿完整 32 位 key）；企业级-共享是另一种计费模式（接口返回 `billingRate:6.00`，含义以官方文档为准）。免费额度不覆盖网关对话——余额为 0 时 429 `insufficient_quota`，需充值。loader 会解析 body 以识别 `free-*` 路由（free-* 请求走站内 WS 通道合成响应）；网关模型的请求原样透传（只补 Bearer），错误由上游状态码表达 |
| 凭据判定 | JWT 形状（三段点分 base64url）当网页令牌、其余当 API Key；三种 chat key 来源优先级：插件 options `rhApiKey` > 本机环境变量 `RH_API_KEY` 等 > 登录时粘的 key。1.1.0 起网关模型只有网页令牌时自动 `createConsumer` 换个人 key（非破坏） |

### 免费编码模型（free-*，5 个，1.1.0 新增）

模型 id 以 `free-` 开头的 5 个模型**不走付费 LLM 网关**，走 VibeX 站内「AI 写代码」通道，吃每日免费加权额度（1400 万/日），不扣钱、不需要 API Key：

| 模型 id | 展示名 | 倍率 | 上下文 |
|---|---|---|---|
| `free-qwen-3.8-flash-next` | Free·Qwen3.8 Flash Next | 0.01× | 262144 |
| `free-deepseek-v4.1-flash` | Free·DeepSeek V4.1 Flash | 0.5× | 1048576 |
| `free-glm-5.2` | Free·GLM 5.2 | 0.5× | 1048576 |
| `free-qwen-3.8-max` | Free·Qwen3.8 Max | 2× | 1000000 |
| `free-doubao-2.1-pro` | Free·Doubao 2.1 Pro | 1× | 262144 |

（`free-doubao-2.1-pro` 的站内上游 provider_id 是脏 id `"0"`，插件已做映射；其余 4 个上游 provider_id 与模型 id 相同。）

通道原理：`src/ws-bridge.mjs` 连 `wss://vibex.runninghub.cn/app-ws/<app_id>/ws`（Cookie 带 Rh-Accesstoken），驱动站内「AI 写代码」智能体回答。协议：`init_root`（cwd=/workspace/app，meta 含 app_id/host_ip/host_ports）→ `ready` → `new_session` → `prompt`（permission_mode=dontAsk）→ 累加 `claude_event.stream_event.content_block_delta.text_delta` → `result` 收尾；ping 20 秒保活、cancel 取消。loader 把这条 WS 通道合成 OpenAI 兼容响应，流式/非流式都支持。

限制（详见 docs/KNOWN_ISSUES.md ⑫）：
- 这是**编码智能体**而非纯对话模型：回答可能带建站口吻；**不支持 OpenAI 工具调用、不支持图片输入**（能力位如实标 false）。
- 每次请求 `new_session` 后把多轮 messages 拍平成一段 prompt（system 最前），没有服务端会话记忆。
- 需要账号下**至少一个 VibeX 项目**（没有时插件会自动创建默认项目；也可在 VibeX 网页自建）。
- 每日免费额度用完报 `FREE_LLM_QUOTA_EXCEEDED`（次日 0 点重置）。

### 额度卡片（usage）

| 窗口 | 数据来源 | 展示 |
|---|---|---|
| VibeX 每日 Lite 额度 | `GET /vc/api/me/lite-usage` | 已用/上限 tokens（万）+ 百分比 + 折合金额 + 重置时间 |
| RunningHub 积分余额 | `POST /uc/point/summary` | 积分余额 + 计费版本（钱包/RH 币字段来自 `/vc/api/me/wallet-balance`） |

两个窗口都要求登录里有网页令牌（API Key 查不到配额）；厂商没报额度的字段一律省略，不填 0。缓存 60 秒。

## 快速开始

```bash
magpie plugin add github:nircikt/magpie-vibex
magpie provider on vibex
```

然后四条登录路径按情况选：

1. 本机浏览器登录过 VibeX → 点「一键导入本机登录态」（最快，零操作）。
2. 没登录过 → 点「打开 RunningHub 登录页」，网页里登录完自动完成。
3. 远程/自定义浏览器目录 → 「粘贴 VibeX 网页令牌」。
4. 只想聊天 → 「粘贴 RunningHub API Key」（个人 key 即可过鉴权；1.1.0 起走路径 1/2 登录也会自动 createConsumer 拿个人对话 key）。

**免费对话**：登录后直接选 `free-deepseek-v4.1-flash`（或任一 `free-*` 模型）就能免费对话——走站内编码通道，吃每日免费加权额度，不扣钱、不需要 API Key。

## 常见问题

**FREE_PROJECT_LIMIT_REACHED**：免费档项目数到顶（站点默认上限 10 个，CONTRACT.md §5.2）。先在 VibeX 网页删/发布一个旧项目，或升级会员。

**APIKEY_USER_NOT_FOUND**：拿网页令牌（JWT）调 LLM 网关对话接口时网关的报错——根因是把 JWT 当 API Key。解决：用个人 API Key（1.1.0 登录后自动获取），企业级-共享 key 也可（另一种计费模式）。key 丢了只能到 https://www.runninghub.cn/user-center/api-key 重置（旧 key 立即失效；get 接口永远只回掩码）。

**429 insufficient_quota**：个人 key 鉴权通过但账户积分 0、钱包余额空（2026-12-10 实测）。免费额度（每日加权 1400 万）只覆盖 VibeX 站内 lite 档编码模型——1.1.0 起 magpie 里的 `free-*` 5 个模型走的正是这条免费通道；网关对话按量计费，充值 https://www.runninghub.cn/vip-rights/1 ，或改用 `free-*` 免费对话。

**TOKEN_MISSION / TOKEN_INVALID**（CONTRACT.md §5.1）：`{"code":403,"msg":"TOKEN_MISSION"}` = 未登录（站点跳 SSO、不清 token）；`{"code":412,"msg":"TOKEN_INVALID"}` = token 失效（前端清 token 后跳 SSO）。网页令牌按 epoch 轮换，浏览器刷新会话即让旧令牌 412（KNOWN_ISSUES ⑨）。**请求遇 412 自动刷新令牌，1.3.0 起优先走服务端 `/uc/token/refresh`（refresh_token 48h 窗口，无需浏览器），失败再回落本机浏览器取最新 www 域令牌并重试一次**；两条路都失败才提示重新登录。网页令牌本身还带 JWT `exp`，过期（含 60 秒余量）会在导入时就拒绝。

**项目里让 AI 写代码**：1.1.0 起 `free-*` 模型对话就是由站内编码智能体回答的（app-ws 通道）；完整建站/源码编辑请在 VibeX 网页操作。

**FREE_LLM_QUOTA_EXCEEDED**：`free-*` 免费通道的每日加权额度（1400 万）用完。次日 0 点重置；急用可充值走网关模型或站内 pro 档。

## 逆向依据（关键端点与证据出处）

证据记法：`CA@N` = `vibex-re/assets/controlApi-Bq39JLVG.js` 第 N 字符偏移；`IX@N` = `index-Dp9h1Cdj.js`。完整 176 端点契约见 `vibex-re/CONTRACT.md`。保留通道相关的代表性条目：

| 端点/事实 | 出处 |
|---|---|
| API base = origin + `/vc`，接口前缀 `/vc/api` | CONTRACT.md §0 / CA@284460、CA@284630 |
| 未登录 401 信封 `{"code":403,"msg":"TOKEN_MISSION"}`；412 = TOKEN_INVALID | CONTRACT.md §1.5 / CA@297356 `km()`、CA@297476 `Am()` |
| 请求头：Authorization Bearer + RH-TOKEN + X-Tenant-Id + X-Vibex-Locale（userId/username 仅部分端点） | CONTRACT.md §1.3 / CA@297890–298230 |
| `POST /vc/api/apps` 创建项目（免费通道自动建默认项目）及 FREE_PROJECT_LIMIT_REACHED 等错误码族 | CONTRACT.md §2.1 / CA@305045 `Rm` |
| wallet-balance / lite-usage 字段与阈值默认值 | CONTRACT.md §2.8 / CA@330934、CA@331010、IX@546071–546948 |
| sandbox-token/exchange 响应字段与应用沙箱域名机制 | CONTRACT.md §1.6 / CA@304813、IX@606120–606290 |

实测数据抓包：`vibex-re/data/`（llm-providers.json 17 个 provider、model-registry.public.json 546 个 endpoint 等）。站点管理面（源码/发布/广场/活动/OpenAPI 任务）的完整契约证据仍在 `vibex-re/CONTRACT.md`，供网页操作或后续开发参考。

## 隐私与安全

- 两把凭据只写进 magpie 自己的 `plugin-auth.json`（`~/.config/magpie/plugin-auth.json`，Windows 为 `%USERPROFILE%\.config\magpie\plugin-auth.json`）：`metadata.vibexToken` 存网页令牌、顶层 key 存 API Key（`store.mjs` 与 magpie 账号库对齐）。1.1.0 起自动刷新到的会话态另存插件自有缓存 `vibex-session.json`，**不写 magpie 的 `plugin-auth.json`**（避免宿主内存态回写风险）。
- 插件输出**不回传凭据明文**；本机导入只读 Local Storage LevelDB，不碰 cookie 库（SQLite 被 Chrome 运行时独占锁定，且无需解密）。
- 过期判定：JWT 载荷 `exp`（载荷形状 `{sub, epoch, exp, created, username, userRegion}`，实测），`exp - 60s <= now` 即视为过期；站点接口返回 TOKEN_MISSION/TOKEN_INVALID/401/403/412 时同样判定失效并提示重登。
- 租户头 `X-Tenant-Id` 按令牌确定性派生（不污染服务端统计，也不额外存状态）；埋点/租户 id 均不出本机。