# VibeX（RunningHub）for magpie

一句话：一个 magpie 插件封装 VibeX（RunningHub 出品的 AI 应用构建器，https://vibex.runninghub.cn/）的站点主要功能（17 个工具，覆盖 93 个非管理端契约操作里的 35 个）+ RunningHub LLM 网关对话模型 + 免费编码对话通道（free-*，吃每日免费额度）+ RunningHub OpenAPI 全任务通道（submit/query/upload/price-preview，借上传解锁 271 个需媒体的 endpoint）——登录一次，卡片里就能免费聊天、选模型、管项目、逛广场、跑生图生视频。

- 插件 id / provider id：`vibex`（显示名 VibeX，包名 magpie-vibex，1.3.12）
- 开发反哺：本插件实战补出的 6 条 dsh-plugin-dev 技能原没有的模式（应用池并发/异步激活/role 宽限帧/多账号指纹隔离等）见 [docs/SKILL-LESSONS.md](docs/SKILL-LESSONS.md)，已合入技能 `battle-tested.md` N 章。
- 前置条件：Node ≥ 20；同一账号在 VibeX 网页登录过一次最方便

## 功能矩阵

### 登录（4 条路径）

| 路径 | 类型 | 怎么做 | 适合谁 | 结果里的凭据 |
|---|---|---|---|---|
| 一键导入本机登录态 | oauth | 直接扫本机 Chrome/Edge/Brave/360/QQ 等 Chromium 系浏览器的 Local Storage LevelDB，读出 Rh-Accesstoken（JWT）并用 `/vc/api/capabilities` 验真，零操作 | 本机浏览器登录过 VibeX 的人（最快） | 网页令牌 + 本机环境变量里若有 RH_API_KEY 会一并作为对话 key |
| 打开 RunningHub 登录页 | oauth | 打开 `runninghub.cn/sso-login?returnUrl=…`，你登录后插件轮询本机 LevelDB 的新令牌（前 30s 每 2s，之后退避 4s/8s；文件 mtime 未变不重读），最多等 3 分钟 | 本机没登录过的人 | 网页令牌（同样自动找对话 key） |
| 粘贴 VibeX 网页令牌 | api | 从浏览器 cookie 复制 Rh-Accesstoken 的值（粘整条 Cookie 头也行，会自动抽 `Rh-Accesstoken=`）；粘成 API Key 也会被自动识别并按 API Key 收 | 浏览器数据目录自定义 / 远程环境 | 网页令牌（验真通过才收） |
| 粘贴 RunningHub API Key | api | 从 https://www.runninghub.cn/user-center/api-key 复制（个人 API Key 实测能过网关鉴权；企业级-共享是另一种计费模式，接口返回 `billingRate:6.00`，含义以官方文档为准） | 只想用模型对话/生图生视频，不需要站点功能 | API Key；若本机另有有效网页令牌会顺手带上，站点工具也能用 |

网页令牌为什么不能聊天：VibeX 网页令牌（JWT，`Rh-Accesstoken`）只被站点接口 `/vc/api` 接受；拿它调 LLM 网关实测返回 `APIKEY_USER_NOT_FOUND`（见 docs/KNOWN_ISSUES.md ①⑩）。插件会明确报错并保留登录态（HTTP 401 + `vibex_web_token_is_not_api_key`）。**1.1.0 起登录后自动 `createConsumer` 获取个人对话 API Key（非破坏），此 401 已根除**；也可用 `api_key` 工具手动 create/status/reset。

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
- 需要账号下**至少一个 VibeX 项目**（没有就先用 `app_create` 建一个）。
- 每日免费额度用完报 `FREE_LLM_QUOTA_EXCEEDED`（次日 0 点重置）。

### 额度卡片（usage）

| 窗口 | 数据来源 | 展示 |
|---|---|---|
| VibeX 每日 Lite 额度 | `GET /vc/api/me/lite-usage` | 已用/上限 tokens（万）+ 百分比 + 折合金额 + 重置时间 |
| RunningHub 积分余额 | `POST /uc/point/summary` | 积分余额 + 计费版本（钱包/RH 币字段来自 `/vc/api/me/wallet-balance`） |

两个窗口都要求登录里有网页令牌（API Key 查不到配额）；厂商没报额度的字段一律省略，不填 0。缓存 60 秒。站点钱包明细另见 `account` 工具。

### 17 个工具

工具名一律**短名**：宿主会自动加 `magpie-vibex_` 前缀（如 `gallery` → `magpie-vibex_gallery`），插件不再自带 `vibex_` 前缀（避免 `magpie-vibex_vibex_gallery` 双前缀）。

**多账号**：所有用凭据的工具（除 `models` 读公开目录外）都支持可选 `account_key` 参数（账号库里的 key，如 `vibex#2`）；**不传时默认第一个账号**。指定未命中的 account_key 不会静默回落到别的账号。

| 名称 | 作用 | 关键参数 |
|---|---|---|
| `account` | 账号状态：登录方式、钱包（积分/RH币/现金）、今日 Lite 额度与消耗、7 天编码用量、能力开关。厂商未报的数字字段一律省略（不填 0）。不返回任何凭据 | `account_key` |
| `models` | 列 RunningHub LLM 网关对话模型，可按能力过滤 | `region`(cn/hk)、`query`、`reasoning`、`tools`、`vision`、`limit`(1-120，默认30) |
| `code_models` | 列 VibeX 编码模型（17 个 provider，档位 lite/pro/custom + 倍率） | `tier`、`query`、`account_key` |
| `capabilities` | 项目能力：options（默认）读能力目录（rh-aigc/rh-llm/rh-ai-app 必选，rh-login/rh-agent 等可选，含冲突）；set 保存项目已启用能力（PUT，乐观锁） | `action`(options/set)、`appType`、`appId`+`enabled`+`expectedConfigRevision`(set 必填)、`account_key` |
| `apps` | 我的项目列表：状态、编码模型、预览/发布地址、已启用能力 | `query`、`limit`(默认50)、`account_key` |
| `app_create` | 新建项目（容器冷启动十几秒） | `name`、`appType`、`llmProviderId`、`account_key` |
| `app_action` | 项目动作：start/delete/llm-provider/rollback（回滚到检查点）/remix（以他人项目为模板二创） | `appId`、`action`、`confirm`(删除必须 true)、`llmProviderId`、`commit`(rollback 必填)、`name`(remix 可选)、`account_key` |
| `app_detail` | 项目详情 + 能力（含 config_revision）+ 最近 20 条检查点（配合 rollback 回滚） | `appId`、`account_key` |
| `app_source` | 源码树/读文件（内容自动截断） | `appId`、`path`、`query`、`limit`、`maxChars`(默认 20000)、`account_key` |
| `publish` | 发布策略/就绪度/slug 建议/检查/slug 可用性；静态策略缓存 5 分钟，总预算 45s，超时如实 `timed_out` | `appId`(可选)、`slug`(可选)、`account_key` |
| `gallery` | 搜索灵感广场 3700+ 作品（本地过滤+本地排序） | `query`、`category`(7 值)、`industry`(13 值，含 iot)、`sort`(recommend/hot/updated/created/title/favorite)、`limit`、`account_key` |
| `activities` | 公告（active/feed/banner）+ 官方推荐位 + 活动标题匹配 | `limit`、`account_key` |
| `favorites` | 收藏列表 / add / remove（add 走上游实证的 PUT + `{source:"gallery"}`） | `appId`、`action`(list/add/remove)、`account_key` |
| `comments` | 某作品下的评论：list（默认）读 / post 发评论 | `appId`、`action`(list/post)、`content`(post 必填)、`limit`(默认20)、`account_key` |
| `stats` | 创作者数据：收益（浏览量/激励/分成）+ 创作者资料 | `account_key` |
| `generate` | RunningHub OpenAPI v2 任务：submit→query→upload；图像/视频/音频/3D 同一通道（见下） | `action`(submit/query/upload)、`endpoint`、`input`、`taskId`、`filePath`、`fileType`、`account_key`；需 API Key |
| `api_key` | 个人对话 API Key 管理（1.1.0 新增）：status 查状态（get 只回掩码 `xxxx****xxxx`）、create 首次创建返回完整 key（已存在则 301）、reset 重置返回新 key 且**旧 key 立即失效** | `action`(status/create/reset)、`confirm`(reset 必须 true)、`account_key` |

### generate 的音频与 3D 覆盖（无专用工具）

`generate action=submit` 是 RunningHub OpenAPI v2 的通用任务通道，**不止图像/视频**：上游模型注册表（`vibex-re/data/model-registry.public.json`，546 个 endpoint，counts_by_output_type 实测）里还有 **43 个音频端点**（MiniMax speech/音乐、豆包语音/TTS、Qwen3-TTS 等）与 **48 个 3D 生成端点**（HiTem3D 等）。插件不做专用 TTS/3D 工具——`endpoint` 传对（「厂商/模型」slug，最多三段，如 `bytedance/doubao-seed-tts-2.0`、`minimax/music-2.6`、`hitem3d-portrait-v15/image-to-3d`）+ `input` 按该模型文档传参即可，submit→query 两段式与图像/视频完全一致。endpoint 做了形状校验（拒绝路径遍历 `..`、绝对 URL、反斜杠、超过三段）。

媒体入参怎么来：注册表 546 个 endpoint 里 271 个带必填媒体字段，上游只认可公网访问的 URL。`generate action=upload` 用站点同一条通道（`POST /openapi/v2/media/upload/binary`，multipart `file` + `fileType` + `apiKey`，证据见 `vibex-re` 里站点资产 `aigc.pb.js` 的 `/api/aigc/upload`）把本机文件换成 `downloadUrl`，再原样填进 `input` 的媒体字段（`imageUrl` / `videoUrl` / `audioUrl` 等）。上限 64MB，类型按扩展名推断（image/audio/video/zip），无需自建图床。

### Backlog（对照 vibex-re/CONTRACT.md，未封装的功能面）

| 功能 | 契约 | 状态/原因 |
|---|---|---|
| 执行发布/下架 | `POST /apps/{id}/publish`（§2.3，body 十余字段 + 安全审查两段式） | **backlog**：多字段+`PUBLISH_SECURITY_REVIEW` 审查流有歧义（blockers/revision 交互未证实），先在 VibeX 网页操作；`publish` 工具已覆盖就绪度/slug 检查 |
| 源码 zip 下载 | `GET /apps/{id}/source-download`（§2.2，zip 二进制） | **backlog**：method+path 无歧义，但插件统一 HTTP 层（http.mjs）只支持文本响应，二进制落盘需核心层支持后再封装 |
| 源码写/上传 zip | `POST /apps/{id}/source/*`（§2.2，需 writer_session_id/fencing_token） | **backlog**：写会话/围栏令牌交互未证实，且属完整建站工作流（建议网页操作） |
| 删评论 | `DELETE /gallery/{id}/comments/{cid}`（§2.4） | **backlog**：低频破坏性操作，暂只封装读+发 |
| 小程序发布链路 / Agent 渠道 / markup 定价 / 改创作者资料 / admin 端点 | §2.5-2.9 | **backlog**：低频/强交互/管理员专属 |
| 任务报价预览 | `POST /openapi/v2/price-preview/{endpoint}` | **已实现（1.3.11）**：`generate action=price-preview`，payload 与 submit 同构，只读不建任务不扣费；失败不阻塞 submit |
| 项目改名 / 改描述 | `PATCH /apps/{id}` | **backlog**：写入字段与乐观锁版本号交互未证实（1.3.10 已先消除创建时开能力的这条 PATCH） |
| 项目封面 / 附件 / 诊断 | `POST /apps/{id}/cover`、`/attachments`、`/diagnostics`、`/memory`、`/oom-witness`、`/refresh-cc-server`、`/ensure-llm-settings` | **backlog**：容器运维面，动到运行中实例，先看网页端行为 |
| 广场搜索策略 | `GET /gallery?view=search-policy` | **backlog**：只影响搜索权重展示，`gallery` 已支持关键词/排序 |
| 目录能力位细分 | `video` / `document` / `audioOutput` / `webSearch` / `structuredOutputs` / `contextCache` | **已实现（1.3.11）**：`models` 工具新增五个布尔过滤位；`toModelEntry` 透传全部能力位与 `input_modalities`/`output_modalities`；`modelEntries` 输出五布尔 `capabilities.input/output` |

已封装的闭环动作（1.1.11 tools 层修复新增，契约逐字核对）：`app_action action=rollback`（POST `{commit}`，CA@312510）、`app_action action=remix`（POST `{name, llm_provider_id}`，CA@309110）、`capabilities action=set`（PUT `{enabled, expected_config_revision}`，CA@305940）、`comments action=post`（POST `{content}`，CA@322341）。

注意：1.1.0 已把站内编码 WS 通道（`/app-ws/{app_id}/ws`）封装为 **free-* 免费对话模型**（见上节）；但完整的建站/源码编辑工作流仍建议在 VibeX 网页操作——插件负责建项目、看源码（`app_source`）、切模型、发布、回收数据。

## 快速开始

```bash
magpie plugin add <本仓库路径或 github:nircikt/magpie-vibex>
magpie provider on vibex
```

然后四条登录路径按情况选：

1. 本机浏览器登录过 VibeX → 点「一键导入本机登录态」（最快，零操作）。
2. 没登录过 → 点「打开 RunningHub 登录页」，网页里登录完自动完成。
3. 远程/自定义浏览器目录 → 「粘贴 VibeX 网页令牌」。
4. 只想聊天/生图生视频 → 「粘贴 RunningHub API Key」（个人 key 即可过鉴权；1.1.0 起走路径 1/2 登录也会自动 createConsumer 拿个人对话 key）。

想边聊边管站点：先走 1（拿网页令牌），再粘一把 API Key 并登录一次补齐 `chatReady`；或在插件 options 里常驻 `rhApiKey`。

**免费对话**：登录后直接选 `free-deepseek-v4.1-flash`（或任一 `free-*` 模型）就能免费对话——走站内编码通道，吃每日免费加权额度，不扣钱、不需要 API Key；账号下需至少一个项目（没有就先 `app_create` 建一个）。

## 常见问题

**FREE_PROJECT_LIMIT_REACHED**：免费档项目数到顶（站点默认上限 10 个，CONTRACT.md §5.2）。先删/发布一个旧项目，或升级会员。`app_create` 命中时会给提示。

**APIKEY_USER_NOT_FOUND**：拿网页令牌（JWT）调 LLM 网关对话接口时网关的报错——根因是把 JWT 当 API Key。解决：用个人 API Key（1.1.0 登录后自动获取，或 `api_key action=create`），企业级-共享 key 也可（另一种计费模式）。key 丢了只能 `api_key action=reset confirm=true` 重置（旧 key 立即失效；get 接口永远只回掩码）。

**429 insufficient_quota**：个人 key 鉴权通过但账户积分 0、钱包余额空（2026-12-10 实测）。免费额度（每日加权 1400 万）只覆盖 VibeX 站内 lite 档编码模型——1.1.0 起 magpie 里的 `free-*` 5 个模型走的正是这条免费通道；网关对话/OpenAPI 按量计费，充值 https://www.runninghub.cn/vip-rights/1 ，或改用 `free-*` 免费对话。

**TOKEN_MISSION / TOKEN_INVALID**（CONTRACT.md §5.1）：`{"code":403,"msg":"TOKEN_MISSION"}` = 未登录（站点跳 SSO、不清 token）；`{"code":412,"msg":"TOKEN_INVALID"}` = token 失效（前端清 token 后跳 SSO）。网页令牌按 epoch 轮换，浏览器刷新会话即让旧令牌 412（KNOWN_ISSUES ⑨）。**1.1.0 起站点工具遇 412 自动刷新令牌，1.3.0 起优先走服务端 `/uc/token/refresh`（refresh_token 48h 窗口，无需浏览器），失败再回落本机浏览器取最新 www 域令牌并重试一次**；两条路都失败才提示重新登录。网页令牌本身还带 JWT `exp`，过期（含 60 秒余量）会在导入时就拒绝。

**灵感广场为什么本地过滤**：`GET /vc/api/gallery` 一次匿名返回全量 3765 条 / 4.7MB，实测服务端忽略 `q/search/page/limit` 等过滤参数。插件因此拉一次、缓存 5 分钟、本地按关键词/分类/行业过滤并排序，输出裁剪到 ≤50 条，避免把 4.7MB 塞进模型上下文。

**generate 401**：API Key 无效或没有模型 API 权限。个人 API Key 实测能过网关鉴权（对话路径）；企业级-共享是另一种计费模式（`billingRate:6.00`）。OpenAPI 任务按量计费，余额不足报 429。

**项目里让 AI 写代码**：1.1.0 起 `free-*` 模型对话就是由站内编码智能体回答的（app-ws 通道）；完整建站/源码编辑请在 VibeX 网页操作，插件可配合用 `app_source` 读结果。

**FREE_LLM_QUOTA_EXCEEDED**：`free-*` 免费通道的每日加权额度（1400 万）用完。次日 0 点重置；急用可充值走网关模型或站内 pro 档。

## 逆向依据（关键端点与证据出处）

证据记法：`CA@N` = `vibex-re/assets/controlApi-Bq39JLVG.js` 第 N 字符偏移；`IX@N` = `index-Dp9h1Cdj.js`。完整 176 端点契约见 `vibex-re/CONTRACT.md`。挑 10 个代表性条目：

| 端点/事实 | 出处 |
|---|---|
| API base = origin + `/vc`，接口前缀 `/vc/api` | CONTRACT.md §0 / CA@284460、CA@284630 |
| 未登录 401 信封 `{"code":403,"msg":"TOKEN_MISSION"}`；412 = TOKEN_INVALID | CONTRACT.md §1.5 / CA@297356 `km()`、CA@297476 `Am()` |
| 请求头：Authorization Bearer + RH-TOKEN + X-Tenant-Id + X-Vibex-Locale（userId/username 仅部分端点） | CONTRACT.md §1.3 / CA@297890–298230 |
| `POST /vc/api/apps` 创建项目及 FREE_PROJECT_LIMIT_REACHED 等错误码族 | CONTRACT.md §2.1 / CA@305045 `Rm` |
| `GET /vc/api/apps/{id}/source/tree|file?path=`、checkpoints | CONTRACT.md §2.2 / CA@319172、CA@319228、CA@312680 |
| 发布：readiness / slug-check / slug-suggest / public-publish-policy | CONTRACT.md §2.3 / CA@316745、CA@315424、CA@317393 |
| `GET /vc/api/gallery`（匿名）+ favorites/comments | CONTRACT.md §2.4 / CA@322030、CA@323432 |
| `GET /vc/api/llm-providers` → `{providers:[...]}`，`billing_tier`/`quota_token_multiplier` 字段 | CONTRACT.md §3.1 / CA@330795、IX@238140 |
| wallet-balance / lite-usage 字段与阈值默认值 | CONTRACT.md §2.8 / CA@330934、CA@331010、IX@546071–546948 |
| sandbox-token/exchange 响应字段与应用沙箱域名机制 | CONTRACT.md §1.6 / CA@304813、IX@606120–606290 |

实测数据抓包：`vibex-re/data/`（llm-providers.json 17 个 provider、gallery.json 5.4MB、model-registry.public.json 546 个 endpoint、announcements-surface.json 等）。

## 隐私与安全

- 两把凭据只写进 magpie 自己的 `plugin-auth.json`（`~/.config/magpie/plugin-auth.json`，Windows 为 `%USERPROFILE%\.config\magpie\plugin-auth.json`）：`metadata.vibexToken` 存网页令牌、顶层 key 存 API Key（`store.mjs` 与 magpie 账号库对齐）。1.1.0 起自动刷新到的会话态另存插件自有缓存 `vibex-session.json`，**不写 magpie 的 `plugin-auth.json`**（避免宿主内存态回写风险）。
- 任何工具输出都**不回传凭据明文**（`account` 明确不返回凭据）；本机导入只读 Local Storage LevelDB，不碰 cookie 库（SQLite 被 Chrome 运行时独占锁定，且无需解密）。
- 过期判定：JWT 载荷 `exp`（载荷形状 `{sub, epoch, exp, created, username, userRegion}`，实测），`exp - 60s <= now` 即视为过期；站点接口返回 TOKEN_MISSION/TOKEN_INVALID/401/403/412 时同样判定失效并提示重登。
- 租户头 `X-Tenant-Id` 按令牌确定性派生（不污染服务端统计，也不额外存状态）；埋点/租户 id 均不出本机。
