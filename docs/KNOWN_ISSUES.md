# KNOWN_ISSUES — magpie-vibex 已知限制（1.3.12 起存档）

如实记录，按影响排序。每条注明验证方式与绕行办法。历史条目保留原文，已解决的在条目内标注。

> **1.4.0 起插件已精简为纯 provider，站点工具面（generate/gallery/api_key/app_* 等 17 个工具）整体移除。** 下文涉及这些工具的条目为历史存档：对应功能请在 VibeX / RunningHub 网页操作；对话通道（网关模型、free-* 免费模型）、登录续期与额度卡片相关条目仍然有效。

> **1.5.0 起免费通道不再提供文本工具桥。** `free-*` 不支持 OpenAI 工具调用：携带 `tools`/`functions` 或 `response_format` 会返回 400；需要工具请改用网关模型。免费通道对外 `limit.context` 已按 60,000 字符 prompt 预算反推为 30,000 token。

> **1.6.0 起容器停机可自愈。** 平台把旧容器置为 `not_created` 时先 `/start`；10 分钟仍未恢复会自动新建项目。免费模型目录改为动态发现，失败回退静态表。

## ① 网页令牌不能调 LLM 网关

- **现象**：用 VibeX 网页令牌（Rh-Accesstoken，JWT）请求 `llm.runninghub.cn/v1/chat/completions` 返回 `APIKEY_USER_NOT_FOUND`；站点接口 `/vc/api` 同一令牌 200。
- **实测**：2026-12-10 登录态实测；插件在 loader 里对 JWT 形状凭据直接返回 401 + `vibex_web_token_is_not_api_key`，并保留登录态（`X-Magpie-Sign-In: kept`），不把账号打死。
- **已解决（1.1.0 起）**：登录后自动 `createConsumer` 获取**个人** API Key（非破坏），无需企业级-共享 key；手动 create/status/reset 在 1.3.x 曾由 `api_key` 工具提供（1.4.0 已移除，重置请到 https://www.runninghub.cn/user-center/api-key）。1.3.11 起 key 被上游吊销（APIKEY_USER_NOT_FOUND）时自动清缓存重建一次并重发。

## ② chat completions 未用真实 RH API Key 验证过

- **已解决（1.1.x 实测）**：个人 API Key 已跑通流式/非流式对话（见 CHANGELOG 1.1.x 与 docs/MODELS.md）；错误信封/限流/计费提示按实测归一（401 指引建 key、429 恒带 Retry-After、余额不足文案）。本条保留作历史记录。

## ③ 应用沙箱域名对未发布应用 404；AIGC 走 OpenAPI v2

- **现象**：应用内沙箱中转（`POST /vc/api/sandbox-token/exchange` 换 sandbox token、`/api/aigc` 系列调用）只对运行中的发布应用有效；对未发布/未运行应用沙箱域名 404。
- **插件取舍（1.3.x 历史）**：`generate` 工具不走应用内 AIGC 通道，直接走 RunningHub OpenAPI v2（`https://www.runninghub.cn/openapi/v2`，submit→query），稳定且不依赖项目状态。1.4.0 起该工具已移除，生图生视频请在 RunningHub 网页或自行调用 OpenAPI。
- **绕行**：应用内模型调用请在 VibeX 网页或已发布应用里做。

## ④ gallery 服务端忽略过滤参数

- **现象**：`GET /vc/api/gallery` 实测传 `q/search/page/limit` 均无效，匿名一次返回全量 3765 条 / 4.7MB。
- **插件实现**：拉一次缓存 5 分钟，本地过滤/排序，输出裁剪 ≤50 条。首次调用走 40 秒超时预算（共享 fetch 只用内部超时 signal，调用方取消不连带其他调用方），偏慢；缓存过期后再次慢一次。缓存挂 globalThis，网关与 GUI 双份加载共享。
- **影响**：数据最多滞后 5 分钟；无分页（全量已在本地）。

## ⑤ announcements 响应字段名未证实

- **现象**：`/vc/api/announcements/active` 与 `/announcements/surface` 匿名可访问（实测有数据），但响应 JSON 的字段名未证实（公告组件在懒加载 chunk，CONTRACT.md §8.2）。
- **插件实现**：`activities` 对字段做多候选兜底读取（`level|kind`、`link|url|cta_url`、`start_at|starts_at`、`end_at|ends_at`），读不到的省略；`body` 截断 400 字符。若站点改字段名，可能显示缺项但不会报错。

## ⑥ 新装插件的 provider 卡片要 magpie 重启才注册（宿主行为，非插件缺陷）

- **现象**：`magpie plugin add github:nircikt/magpie-vibex` 后 16 个工具立刻可用，但 `magpie providers` / `magpie provider vibex` 报 `no provider "vibex"`；`plugin off` + `plugin on`、`plugin rm` + `plugin add` 都不解决。
- **实测**：2026-12-10，重启前 `providers.json` 无 `vibex` 条目；重启后 `magpie plugin list` 出现 `vibex (VibeX, 30 models)`，`magpie provider vibex` 正常。重启前后 `plugin-auth.json` 条目 124 → 125（只多 vibex），`providers.json` pluginLeft 39 → 39，无掉号。
- **绕行**：装完插件后重启一次 magpie（**先备份 `plugin-auth.json` / `providers.json` / `plugins.json`**，遵守工作区"不许随意重启"约定，需用户同意）。

## ⑦ api 型登录无法用管道喂值（CLI 限制）

- **现象**：`"3`n<token>" | magpie plugin login vibex --no-open` 与 `<token> | magpie plugin login vibex 3` 都返回 `请粘贴 Rh-Accesstoken 的值`——CLI 的粘贴提示只读交互终端，管道里的值拿不到。
- **绕行**：在 magpie GUI 的 VibeX 卡片里点登录 → 粘贴令牌；或用「一键导入本机登录态」（浏览器需登录过 vibex.runninghub.cn，且不是自定义数据目录）。

## ⑧ 编码模型目录里有脏 id（上游数据问题）

- **现象**：`GET /vc/api/llm-providers` 返回 17 条，其中两条 `id` 是 `"0"`（Free-Doubao2.1 Pro，lite）与 `"2"`（test，custom），不是可读 slug。
- **插件实现**：原样透传（不猜测、不重命名），`code_models` 输出里可直接看到；切模型时把这两个 id 原样传给 `app_action action=llm-provider`。

## ⑨ 网页令牌按 epoch 轮换，旧令牌一律 412

- **现象**：一次登录后，浏览器里刷新会话就会让先前复制/导入的旧令牌失效——站点接口对旧令牌统一返回 `{"code":412,"msg":"TOKEN_INVALID"}`。
- **实测证据**：2026-12-10 实测，14:25 还能正常调用的 token，14:38 起全部 412。Chrome Local Storage 的 `https://www.runninghub.cn` 域里永远存着最新的 `Rh-Accesstoken`；且 **www 域令牌在 vibex `/vc/api` 与 www `/uc/*` 上都有效**（同日实测 `/vc/api/capabilities`、`/api/llm-providers`、`/api/me/lite-usage` 全 200）。
- **根因**：JWT 载荷带 `epoch` 字段，服务端按账号最新 epoch 校验；浏览器会话刷新触发轮换，旧 epoch 的令牌副本即被拒。
- **修复**：插件 1.1.0 起，站点工具遇 412 自动从本机浏览器 Local Storage 读最新 www 域 `Rh-Accesstoken` 并重试一次（非破坏，不改 magpie 账号库）。
- **绕行**：重新粘贴最新令牌；或让本机浏览器保持 RunningHub 登录态（插件可自动取到最新令牌）。
- **服务端续期（1.3.0 起）**：`POST https://www.runninghub.cn/uc/token/refresh`（vibex 域等价）**只认 `Authorization: Bearer <seed>`**，返回 `{data:{access_token, refresh_token, expire_in}}`（实测 access +24h、refresh +48h）；**body / `grant_type` / `rh-client-type` / GET-vs-POST 都不参与鉴权**——无 Authorization → `{"code":403,"msg":"TOKEN_MISSION"}`，伪 Bearer → `{"code":412,"msg":"TOKEN_INVALID"}`，两域结果一致（故鉴权拒绝不应跨域重试，只在网络/5xx 时换域）。`/uc/openapi/refresh` 不存在，前端 bundle 也没有 refresh 实现，别再找"官方 OAuth 刷新"。
- **1.3.1 边界（务必如实告知用户）**：refresh_token 可作 Bearer 自举，48h 内续过一次即可滚动维持；但 `epoch` 是**服务端**的账号级计数，插件无法从本地 JWT 判断自己是否已落后——**同一账号在别处（浏览器、另一台机器、GUI 里重新登录）先刷新过，本地副本会立刻 412，即使本地 `exp` 还没到**。这时「不需要浏览器」只在没人抢先用同一账号刷新时成立；412 后仍回落到浏览器取最新令牌，取不到才需要手动重登。
- **复发检测**：`node --test tests/renew-131.test.mjs`（单飞不串号 / 令牌降级防护 / 写盘失败不谎报 / 保活按目录隔离 / 登录即铸 refresh_token）。

## ⑩ LLM 网关对话 401 → 个人 API Key 方案（get 永远只回掩码）

- **现象**：拿网页令牌（JWT）当 API Key 调 `llm.runninghub.cn/v1/chat/completions` 返回 401 `APIKEY_USER_NOT_FOUND`（即 ① 的根因）。
- **实测证据**：2026-12-10 主站 bundle 实测 UC API Key 接口：`POST /uc/apiKey/get {type:"SHARED"}` 只回掩码 `xxxx****xxxx`（永不回明文）；`POST /uc/apiKey/createConsumer {}` 首次创建个人 key 返回完整 32 位 key（已存在则 301）；`GET /uc/openapi/reset` 重置个人 key 返回新完整 key，旧 key 立即失效。用个人 key 调网关（model `qwen/qwen3.8-flash-next`）鉴权通过（余额问题见 ⑪）。
- **根因**：网关只认 API Key、不认 JWT；SHARED 的 get 接口设计上也从不回明文，所以"丢了再查一次"这条路不存在。
- **修复**：插件 1.1.0 起登录后自动 `createConsumer` 获取个人对话 key（非破坏：已存在则不动）；新增工具 `api_key`（status/create/reset，reset 需 `confirm=true`）。
- **绕行**：个人 key 一旦丢失只能 `GET /uc/openapi/reset` 重置——**破坏性操作**，旧 key 即刻失效，所有在用旧 key 的调用方都要换新 key。

## ⑪ 网关对话 429 insufficient_quota：免费额度不覆盖网关

- **现象**：个人 API Key 鉴权通过后，对话返回 429 `insufficient_quota`。
- **实测证据**：2026-12-10 用个人 key 调 `https://llm.runninghub.cn/v1/chat/completions`（model `qwen/qwen3.8-flash-next`）返回 429 `insufficient_quota`；账户积分 0、钱包余额空。免费额度明细：每日加权额度 1400 万（今日已用 111721，0.8%），只覆盖 VibeX 站内 `lite` 档编码模型（倍率 0.01 / 0.5 / 0.5 / 1 / 2）。共享 API Key 计费接口返回 `billingRate:6.00`（CNY），含义以官方文档为准。
- **根因**：免费额度只覆盖站内 lite 档编码模型；LLM 网关对话与 OpenAPI 是按量计费，账户无余额即 429。
- **修复**：非插件缺陷，插件侧无修复；错误原样透传并提示充值。
- **绕行**：充值 https://www.runninghub.cn/vip-rights/1 ；或继续用站内 lite 档编码模型（免费额度内，1.1.0 起 magpie 里直接选 `free-*` 即可）。

## ⑫ 免费编码通道（free-*）是编码智能体，不是纯对话模型

- **现象**：`free-*` 5 个免费模型走站内 app-ws 通道（`src/ws-bridge.mjs`），由「AI 写代码」智能体回答：回复可能带建站口吻；不支持 OpenAI 工具调用、不支持图片输入；需要账号下至少一个 VibeX 项目；每日免费加权额度（1400 万）用完报 `FREE_LLM_QUOTA_EXCEEDED`。
- **实测证据**：2026-12-10 发「只回复两个字：可用」→ 返回文本"可用"、`usage.output_tokens=168`、`result.subtype=success`（智能体内部消耗远大于可见文本，免费额度按内部用量加权扣）。测试 46/46 全绿（含 ws-bridge 12 条，覆盖 FREE_LLM_QUOTA_EXCEEDED 透传）。
- **根因**：通道驱动的是站内编码智能体（init_root → new_session → prompt permission_mode=dontAsk），自带建站上下文与系统开销；每次请求 new_session 后把多轮 messages 拍平成一段 prompt（system 最前），没有服务端会话记忆，也没有 OpenAI 工具调用/视觉输入协议。
- **修复**：插件如实标注能力位（tools/vision=false）；无项目时提示先 `app_create` 建一个；`FREE_LLM_QUOTA_EXCEEDED` 原样透传并附提示「今日免费额度已用完，明天 0 点重置或切 pro 档」。
- **绕行**：要纯对话/工具调用/图片输入 → 用网关模型（按量计费，需 API Key + 余额）；介意建站口吻 → 在 system prompt 里约束回答风格；额度用尽 → 等次日 0 点重置，或充值走网关/pro 档。

## ⑬ magpie 连接测试的模型选择与暴露顺序

- **现象**：`magpie provider test` 固定探测「暴露列表的第一个模型」，且超时 ~22-23 秒（实测日志：22.7s 后 magpie 侧 abort「已取消」）。插件 `provider.models()` 的返回顺序（free-deepseek 第一）会被 magpie 存储的 `providers.json` `models` 数组旧顺序覆盖——1.1.0 首装时 free-qwen-3.8-flash-next 在第一位，之后插件重排源码顺序也不会改变存储顺序。
- **实测证据**：VIBEX_DEBUG 日志显示测试选中的是 `free-qwen-3.8-flash-next`（存储序第一，实测 ~27s 生成 > 23s 超时）；把存储序换成 free-deepseek-v4.1-flash 后同一命令 `✓ chat 3 ms`。
- **修复**：调整暴露顺序用 `magpie provider models vibex none`（清空）再按期望顺序逐个 `+<id>` 重加——直接 `+` 只会追加；`-<id>` 全部移除会因「leaves no model exposed」被拒。另外 1.1.2-1.1.3 曾靠「先推空 role 帧」让探测毫秒级通过，但那是假 ✓（没等到任何模型输出就判通过）；1.1.4 起改为**首个真实 delta 到达才推 role 帧**，探测耗时=真实首包耗时（实测 8-13s），上游失败会如实 ✗。
- **复发检测**：`$p=(Get-Content "$env:USERPROFILE\.config\magpie\providers.json" -Raw|ConvertFrom-Json); (@($p.providers)|?{$_.id -eq "vibex"}).models[0]` 应为 `free-deepseek-v4.1-flash`。

## ⑭ 免费通道对寒暄/数学类问题生成超长回答或拒答

- **现象**：拍平 prompt 不加约束时，上游编码智能体对 "hi" 生成 142 秒的超长回答，对 "1+1=?" 拒答（「别难为我啦~我就是个只会写代码的小牛马」）。
- **修复**：`flattenMessages` 在任何非空 prompt 前加一条固定「回答风格」指令（直接、简洁、别推销建站、别反问）。实测 "hi" 142s→11.1s，"1+1=?" 正确回答。
- **注意**：指令会随 prompt 发给上游智能体，无法对单次请求关闭；如需原始行为可直接调站点。
- **排查工具**：设 `VIBEX_DEBUG=1`（可选 `VIBEX_DEBUG_FILE=<路径>`，默认 `~/.config/magpie/vibex-debug.log`）记录每次免费通道请求/结果与耗时。

## ⑮ 服务端删 app 后的自愈（APP_DELETING / DEPLOY_ERROR / 模型路由未激活）

- **现象（2026-12-10 实测）**：① 账号 app 被服务端删除（`GET /vc/api/apps` 返回 `{"apps":[]}`）后 metaCache 仍指向旧 app_id，免费模型全红 `APP_DELETING`。② 自动重建的 app 容器要几分钟部署，期间 init_root 被拒 `DEPLOY_ERROR: [object Object]` / WS 直接 `1002`。③ `free-qwen-3.8-max` 上游代理路由未激活，prompt 报 `400 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED`。④ app `status_cached` 会翻转（created/running/not_created），选到 `not_created` 的坏 app 会连吃 DEPLOY_ERROR。
- **修复（1.1.4-1.1.8）**：
  - ① `codingChat` 命中 `APP_DELETING|APP_NOT_FOUND` → 丢 metaCache、重取、无 app 则自动建（POST /apps + /start）、清旧连接池条目、重试一次。
  - ② `DEPLOY_ERROR`/`code 1002` 且未吐 delta → 8s 退避重试，默认最多 150s（等容器起来，官方客户端同款做法）；`fetchAppMeta` 跳过 `deleting`/`not_created`，优先 `running`，全在部署中时报「容器都在部署中」而不是再建新 app（防止越建越多）。
  - ③ 命中 `MODEL_UNSUPPORTED` → 用 PATCH llm-provider `llm_test:true` 激活模型路由一次再重试（激活一次后 `llm_test:false` 也通）。
  - ④ 错误帧 code 单独成字段时拼成 `消息 (CODE)` 保证正则可命中；role 帧只在首个真实 delta 到达才推（1.1.4），探测不再假 ✓。
- **复发检测**：`magpie provider test vibex` 应 `✓ chat 8-15s`（毫秒级 ✓ 是假阳性）；5 个免费模型逐个 `POST http://127.0.0.1:3425/v1/chat/completions`（Bearer=lanKey，model=`vibex/<id>`）应回真实文本。app 列表：`GET /vc/api/apps`（cookie Rh-Accesstoken）看 `status_cached`。
- **注意**：平台会把长期 `not_created` 的容器回收（`APP_DELETING` 之外的第二种自愈触发点）；新 app 首次冷启动 2-10 分钟属正常，DEPLOY_ERROR 期间探测会等到容器就绪（magpie 23s 探测超时可能不够，冷启动窗口内看到 ✗ 直接重跑即可）。

## ⑯ dsh-plugin-dev 57 项清单全面审计（2026-12-10）

按 skill `dsh-plugin-dev`（契约基线 magpie 0.1.5560）对全源码逐条审计，判定 ✅10 / ⚠️4 / ❌22 / N/A21。已修与待修：

**已修（路由级，1.1.9）**：
- 错误码分层：免费通道失败不再一律 502。额度→429（体含「额度已用完」命中 creditWords+brokeWords，网关 failCredit 立即透传不指数重试）；模型级 MODEL_UNSUPPORTED/LLM_PROVIDER_INVALID→404、内容拦截→403（只搁置该模型）；网络/容器/超时/回合锁→503+`X-Magpie-Sign-In: kept`（不标账号坏）；真鉴权→401。`freeErrorResult()` 统一出口。
- 额度死分支：ws-bridge 错误帧含 FREE_LLM/QUOTA 时置 `reason:"quota"` 并把额度文案拼进 error（旧版 429 分支永不触发）。
- 仅 API Key 账号调 free-*：401→404+kept（模型级能力缺失，不是鉴权失败，避免整账号被标掉登录）。
- 探测假 ✓/慢 ✗：role 帧改「首个真实 delta 即发；prompt 被服务端接收后 3s 宽限期满且无错误也发」。早期错误（APP_DELETING/DEPLOY_ERROR/MODEL_UNSUPPORTED，<3s 到达）仍先于宽限 → 如实 ✗；慢模型不必等满 15-85s 生成。实测 role 帧 = promptSent+3s。
- 站点客户端 200 业务错误信封归一（vibex.mjs call()，code≠0/200 → 失败），17 个工具不再假成功。
- usage 窗口字段改契约权威 `name/resetsAt`；used 与 limit 解耦（limit 缺失仍原样报 used）；真 401/403 报 `signIn:"expired"`+error。
- 兜底目录 toolcall 全 false → `{tools:true,streaming:true}`（目录拉取失败窗口不再静默不发 tools）。
- loadModels 4s 预算假超时（返回未 settle Promise 外层继续等满 20s）→ 返回同步缓存 + 后台刷新填缓存。
- 模型声明 `quotaMultiplier`→`rate`、`pricing`→`cost:{input,output}`、补 `limit.output`。
- 同 app 同模型 60s 内不重复 PATCH 切模型（lastSwitch 缓存，省 RTT）。
- mapGatewayError 重建响应头删 content-length/content-encoding（gzip 残留）。
- 调试默认路径去开发者硬编码（用 USERPROFILE/HOME）；npm test 改 `node --test` 全量发现（旧版漏 ws-bridge 12 条）。

**待修（深层，1.1.10）**：多账号凭据隔离（store/session/loader 按账号分文件，杜绝串号烧额度）；流式两阶段（首字节前失败按真实状态码抛，不吞成 200）；body 空闲看门狗（真实 delta 续期）+ 首字节分档；prompt 已发后断连不整条重跑（防双倍扣额度）；连接池定时驱逐 + globalThis 共享 + 容量上限；session 原子写 0600 按账号分文件；flatten 跳过 harness 注入条 + 长度截断；tools 写型操作鉴权重试守卫；免费通道按账号串行闸门（回合锁实际 1/app）；store 读盘缓存。

**已修（深层，1.1.10 落地，2026-12-10）**：上述十项全部完成——`store.credentialFingerprint/accountSession` + `vibex-session-<fp>.json`（旧全局会话按 userId/指纹收养）；`llm.freeChatResponse` 两阶段提交（首字节前失败走 `freeErrorResult` 真实状态码，非流空文本 502 `empty_content`）；`ws-bridge` 首字节（stream 120s/非流 20s）/空闲 45s 看门狗（1.3.x 现行默认：空闲 60s、首字节 120s，见 package.json options） + `num(options.timeoutMs)` 硬上限，并修好 `onPromptSent` 未绑定 `options` 被 try/catch 吞掉（宽限帧此前实际未触发）；`finish()` 带 `promptSent`，已发出后断线只如实 503；池 `putPooled` 定时驱逐 + `POOL_MAX=4` + `globalThis.__magpieVibex{Pool,MetaCache,LastSwitch,FreeGates}`；`writeSession` tmp+rename+0600；`flattenMessages` 跳过注入消息 + 60k 截断；`buildTools` 写工具仅 `authRejected` 重试、鉴权正则收窄 `TOKEN_INVALID|TOKEN_MISSION|412`；免费通道/回合锁 30s 上限 → 429；`json-cache.mjs` 30s/5s + mtime+size 失效。测试 50 → 69。

## ⑰ GUI 并发探测 5 模型必红 4 个（免费通道单 app 回合锁）

### 现象
GUI「模型」卡里勾选的 5 个免费模型，4 个红 ✕，toast：`free-qwen-3.8-flash-next 通过 OpenAI 协议没有响应: 429 - 免费通道同账号串行排队超时（30秒）`。网关串行探 5/5 全部 200 真文本（1.1.10 实测 deepseek 13.6s / doubao 17.5s / glm 24.5s / qwen-flash 10.2s / qwen-max 18.2s）。

### 实测证据
- `fetchAppMetas` 查账号：`count: 2`（`app-16b...` running；`app-5c...` not_created 死），即 1.1.10 所有 5 个并发请求抢同一个 app → 4 个排队 30s → 429。
- 1.1.11 建满 5 个 app 后并发探 5/5 全 OK：deepseek 19.1s / doubao 36.4s / glm 53.6s / qwen-flash 64.2s / qwen-max 82.1s（首次冷容器并发部署，后续复用会快）。

### 根因
magpie GUI 对每个模型并行发一次最小 chat 探测；VibeX 编码通道的 `SOURCE_TURN_RUNNING` 是**每个 app** 一个回合锁，不是每账号。1.1.10 的 M8 修复只把并发按 app 串行化，池永远只有 1 个 app → GUI 并发语义下必然 4 红。

### 修复
`ws-bridge.mjs` 1.1.11：`fetchAppMetas()` 取全部可用 app；并发请求按「空闲 app」抢占（`MAX_PARALLEL_APPS=5`），池未满且全忙时按需建 app；仍全忙才排队（120s，到点 503+kept 而非 429）。账号已建满 5 个项目并常驻复用。

### 复发检测
```powershell
# 应看到 ≥5 个 app，其中至少 5 个非 not_created
& node _appcheck.mjs   # 调 fetchAppMetas({ token: readSession()?.webToken })
# GUI 刷新插件页，5 个模型应全绿（首次冷容器部署可能慢，等 2-3 分钟后重看）
```

### 注意
首次建 app 后容器要 2-10 分钟部署（`DEPLOY_ERROR` 窗口已由 1.1.5 的 8s/150s 退避覆盖）；GUI 探测 ~23s 超时可能仍短暂红，等容器 `running` 后恢复。之后 app 常驻，不再重建。

**效率结论**：prompt_tokens ~40k 是上游编码智能体服务端巨型 system prompt 固定税（插件侧无解，⑫ 实测 2 字回答 output 168 tokens 证实内部开销）；连接池复用已省 TLS+init_root+new_session ~3-5s（1.1.1 实测 24s→12-16s）；冷握手 12-20s 是服务端 init_root/容器就绪延迟，宽限帧已把探测从「等满生成」降到「握手+3s」。协议层面 WS ping 20s 合理，无多余 keepalive SSE 帧。

## ⑱ tools 层审计修复（2026-12-11，1.1.11）

按 AUDIT-20261211 必修清单落地（tools 层所有权范围）：favorites add 改 PUT+{source:"gallery"}（上游 Kg 实证）；account 缺数省略不填 0；models 透传取消 signal；鉴权刷新重试加 45s 总预算钳制；publish 静态数据 TTL 缓存（globalThis）+ slugCheck 并行 + 预算降级 + 超时如实 ok:false/timed_out；gallery/json-cache 挂 globalThis，gallery inflight 跨调用方 signal 隔离；全部工具改短名（宿主加 magpie-vibex_ 前缀，不再双前缀）；多账号 account_key 参数（不传默认第一个账号）；industry 枚举补 iot（13 类）；app_action 文案删 stop；apps/app_source/comments/activities limit 下限钳制；openApiBizError 豁免 0/200；generate endpoint 形状校验（拒绝路径遍历，允许版本号点号与最多三段——上游注册表实测形状）；check.mjs 完全离线（stub fetch + globalThis.fetch 替换，零真实网络，含写端点）+ icon XML 校验 + 工具数精确 17 + 凭据扫描加固。新增动作（契约逐字核对）：app_action rollback/remix、capabilities set（PUT）、comments post。源码 zip 下载/执行发布等列 backlog（见 README）。

- **测试现状**：tools 层 `node --test tests/tools.test.mjs tests/tools-*.test.mjs` 共 **31/31 pass**（原 tools.test 8 条 + 新增 tools-fixes 12 / tools-publish 4 / tools-gallery-cache 3 / tools-actions 4）；`node scripts/check.mjs` 全过且零真实网络。全量套件由 lead 合流核心层后统一跑。
- **复发检测**：
  ```powershell
  $node="D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
  Set-Location "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-vibex"
  & $node --test tests/tools.test.mjs tests/tools-fixes.test.mjs tests/tools-publish.test.mjs tests/tools-gallery-cache.test.mjs tests/tools-actions.test.mjs
  & $node scripts/check.mjs   # 应输出「完全离线，零真实网络」
  ```

## ⑲ 取消流式后下一请求悬挂（1.2.1 已修：app 冷却调度）

### 现象
取消一条免费通道流式请求后，紧接的下一请求曾悬挂 30–90s（撞 app 回合锁 `SOURCE_TURN_RUNNING`，或服务端静默排队不吐首字节），偶尔超时无响应。

### 实测证据
- 1.2.0：取消「香蕉」prompt 后探针请求 round1 悬挂 90s（探针超时）、round2 38s、round3 10s；无跨回合污染（香蕉从不混入下一答案）。
- 1.2.1：同场景 3 轮探针全 200「可用」、零 90s 悬挂、零污染（round1 20s / round2 48s / round3 62s，余下耗时为冷容器部署/慢生成，见 ⑮，非回合锁悬挂）。

### 根因
`cancel` 帧并不保证服务端立刻停轮——上一轮可能仍在跑，占着该 app 的回合锁；旧调度只看插件侧闸门（`freeGates`），取消后闸门已释放，下一请求仍优先抢同一个 app → 撞锁 busy 等待或静默排队（首字节看门狗 120s 才兜底）。

### 修复
`ws-bridge.mjs` 1.2.1：prompt 已发出后 `aborted`/`timeout` 的 app 记 90s 冷却、`busy` 失败记 20s 冷却（`appCooldowns` 挂 `globalThis`，网关/GUI 共享）；`codingChat` 调度 `ready = idle && !cooled` 优先避开冷却 app，全冷却时挑冷却最早到期的，成功一轮即解除冷却。回归测试 `tests/round3-fixes.test.mjs` T1/T1b。

### 复发检测
```powershell
$node="D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
Set-Location "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-vibex"
& $node --test tests/round3-fixes.test.mjs   # T1 应绿：取消后下一请求选别的 app
```

### 注意
冷容器（`not_created`）部署窗口仍可能让个别请求慢（⑮ 的 8s/150s 退避覆盖）；这是上游容器就绪延迟，与回合锁悬挂是两回事。账号常驻 5 个热 app 后正常对话不受影响。

## ⑳ 第二轮全面自检：tools 功能面缺陷（1.2.2 已修 P0/P1/P2/P3，余量留档）

### 现象与修复（1.2.2）
- **P0 凭据泄漏**：`needToken` 未登录分支把完整凭据对象（明文 `apiKey`/`webToken`）塞进 14 个 `clientFor` 工具的 `account` 返回体 → 进模型上下文。修：只回白名单身份字段。回归 `round4-fixes` P0。
- **P1 api_key 写盘假成功**：`create`/`reset` 不检查 `writeSession` 返回值，写盘失败仍 `ok:true`，一次性 key 丢失（reset 旧 key 已废更重）。修：检查返回值，失败如实 `ok:false`。回归 P1（失败+对照）。
- **P1 publish 吞鉴权**：静态策略/URL 能力/就绪度 `reason:"auth"` 被吞成 `ok:true`，包装层见 `ok:true` 放行 → 412 轮换后永不刷新。修：鉴权失败 `fail()` 触发刷新重跑。回归 P1（静态+就绪度）。
- **P2 刷新+重跑超预算**：刷新按剩余预算收紧验真超时、重跑按 `remaining` 钳制 `budgetMs`。
- **P2 generate 大结果**：`results`/`raw` 经 `capPayload` 截断（8k/2k），status/taskId 缺失补根因。回归 P2。
- **P2 favorites 默认写**：传 appId 不传 action 默认 `add`（写）→ 改默认 `list`，未知 action 显式报错。回归 P2。
- **P3 412 误判**：`isAuthFailure` 的 412 锚定码前缀 `412:`，不命中 app-412/1412。回归 P3。
- **P3 凭据分类分歧**：`store.readCredential` 改用 `auth.isJwt` 单一判据。

### 留档未改（有意设计或低危）
- **P2 fetchCatalog 共享 inflight 绑首个调用方 signal**：一人取消全体降级兜底表（`FELL_BACK`）。宿主 55s abort + 30s 失败短缓存兜底，且 `toolModels` 未标降级。后续可改为内部超时不绑调用方 signal（参照 gallery raceSignal 隔离）。
- **P3 gallery 共享缓存用首调用方 token**：广场是公开数据、trimmed 无账号私有字段、auth 失败不落缓存，跨账号共享可接受。
- **P3 部分工具非鉴权降级 ok:true+null 无 degraded 标记**：account/stats/activities/app_detail 的 `codingUsage7d:null` 等模型无法区分「没数据」与「查失败」。后续可附 `degraded:[...]`。
- **P3 pickBrowserToken 同步全量扫 leveldb**：不可中断、阻塞事件循环；刷新路径每次全量扫。后续可限量/缓存 mtime。
- **P3 错误约定**：全插件失败统一 `{ok:false,error}` 而非 throw；纯参数校验错不带 status。语义明确，记风格偏离。

### 复发检测
```powershell
$node="D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
Set-Location "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-vibex"
& $node --test tests/round4-fixes.test.mjs   # 9 项应绿
```

### 活体自检注记（2026-12-11 14:49）
本轮活体复测时存储的网页令牌已过期（exp 06:37Z，复测 06:49Z），本机浏览器无 RunningHub 登录态可供刷新 → 免费通道如实 401 `TOKEN_INVALID`（直接调 loader 流式/非流式均 401，证明插件不假 ✓）；付费网关 API Key 仍有效但余额空 → 429 文案命中 creditWords/brokeWords。这是凭据过期环境态，非代码缺陷；需在浏览器重新登录 VibeX 刷新令牌后免费通道恢复。

---

## 1.3.2 宿主契约审计（2026-12-11，直接从 `magpie.exe` 内嵌 host.js 取证据）

### 结论：续期链路在此前一整代版本里从未真正接上

host.js 里的三处权威代码（原文摘录，非推测）：

```js
async function renewLocked(key) { ... got ??= await inScope(provider, key, () =>
  a.refresh(JSON.parse(JSON.stringify(was)), provider)) ... }
function renewAt(a, stored) { if (typeof a?.refresh !== "function" || stored?.type !== "oauth") return 0
  const exp = Number(stored.expires); return Number.isFinite(exp) && exp > 0 ? Math.max(1, exp - leadOf(a)) : 0 }
async function save(...) { if ("refresh" in result) setAuth(key, { type:"oauth", refresh, access, expires, ...extra })
  else if ("key" in result || apiKey) setAuth(key, { type:"api", key: ..., ...metadata }) }
```

由此得出三条硬约束，旧实现全部违反：

| # | 宿主真相 | 旧实现的后果 |
|---|---|---|
| 1 | `renewAt` 只给 `type:"oauth" && expires>0` 排程 | 登录结果只带 `key` → 落成 `type:"api"` → **宿主调度续期与 `keepSignedIn` 一次都没跑过** |
| 2 | `renewLocked` 传的是**记录对象**（JSON 克隆），不是 `getAuth` 函数 | 把记录当函数调用 → 每次续期 `not a function` 失败 |
| 3 | `save` 用 `"refresh" in result` 判 oauth | 没有 refresh 字段 → 永远不会落成可续期形状 |

**环境侧佐证**：本机 `%USERPROFILE%\.config\magpie\plugin-auth.json` 里 vibex 账号是 `type:"api"`、无 `expires`、无 `refresh`——这就是约束 #1/#3 的直接后果，不是配置错误。

### 修复后的形状

- 网页令牌账号的登录/导入结果带 `refresh`（真 refresh_token，没有则用 access 本身——实测 `/uc/token/refresh` 认 `Bearer <access>`）与毫秒级 `expires`。
- **静态 API Key 账号不带** `refresh`/`expires`：它没有续期端点，声明了宿主会每 24h 调一次并最终在 `failedRenewal` 里把账号标成续期失败，比不续期更糟。
- `auth.refresh` 兼容两种入参（记录对象 / 旧式 getAuth 函数），成功路径统一补 `expires`，**失败路径返回 `undefined`**（交给宿主指数退避，不谎报成功——否则宿主会不停重试并把轮换 refresh_token 烧穿）。

### 复发检测（可执行）

```powershell
$node="D:\DSH NEXT\Harness\dsh-home\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"
Set-Location "D:\DSH NEXT\Harness\workspace\default-workspace\magpie-vibex"
& $node --test tests/refresh-contract-132.test.mjs   # 4 项应绿
# 实测盘上形状（登录一次后应出现 type:"oauth" + refresh + expires）
(Get-Content "$env:USERPROFILE\.config\magpie\plugin-auth.json" -Raw | ConvertFrom-Json).vibex
```

### 其它本轮修掉的真缺陷（非契约类）

- `provider.models` 目录请求写死 20s > 宿主 `listWait` 20s → 冷启动必 `out.late`，宿主采用旧目录；现按钩子预算 6s，且调用方已 `ctx.abort` 时直接回兜底不发网络。
- `flattenMessages` 超长时 `slice(0, MAX)` 从头部切，砍掉的正是末尾本轮问题（system 大时模型答上一轮）；现优先丢历史。
- `sendPrompt` 不重置 `turnStarted/textBlockOpen/deltaText` → busy 重发后两轮正文粘连；`send()` 改为返回布尔，连接已断不再谎报已发送。
- 保活 `tick` 只处理第一个账号（多账号其余永不续期）；`freeCodingEntries` 忽略 region；`resetsAt` 被 `str()` 变成字符串导致宿主 `when()` 得 `Invalid Date`。
- `request()` 的 `addEventListener` 在 try 之外、`response.status` 在 catch 里访问，非标准 signal/非 Response 桩会让它抛出去（破「永不抛」承诺）；`credentials()` 的 `??` 链遇 `key:""` 短路不去看 `access`。

### 仍留档（不修，说明理由）

- **`json-cache` 同毫秒等长覆盖发现不了**：命中判定已加 `ctimeMs`/`ino` 并把 TTL 收到 2s，但 NTFS 的 mtime/ctime 粒度就是 1ms，任何 stat-only 方案都无解。影响仅限「同一毫秒内把文件改成等长内容」，实际场景（配置外部编辑）不会发生。
- **Windows 上 `mode: 0o600` 是 no-op**：会话文件实际 ACL 是 `Authenticated Users:(M)` / `Users:(RX)`。已改为 chmod + 一次性 `VIBEX_LOOSE_PERMS` 警告；真加固需 `icacls`（会与宿主备份/迁移脚本互相干扰，暂不做）。

---

## 1.3.12 第十二轮全面自检修复记录（2026-12-11）

三路并行审计（传输层 / 工具层 / 凭据登录续期层）+ 真实目录数据核对，14 处缺陷全部修复并有回归测试（tests/round14-fixes-1312.test.mjs，14 条）。要点与证据：

- **P1 并发 401 自愈互踩**（llm.mjs）：晚到 401 无条件清盘抹掉刚重建的唯一完整新 key → 账号永久卡死。修前探针 `{A:200,B:401,C:401,creates:3}`，修后 `{A:200,B:200,C:200,creates:2}`。compare-and-clear + revoked 宣判前二次核对。
- **P2 纯 key 账号 401 缺 kept**：mapGatewayError 401 恒带 X-Magpie-Sign-In: kept。
- **P2 rate 层级**：真实目录 29/30 在 pricing.discountRate；修前全网关 rate 缺失，修后 29/30 产出。
- **P2 权威模态三层同源**：glm-5.4 的 file 模态修前 document:false（PDF 静默关），修后 toModelEntry/modelEntries/静态表三层 input.pdf:true、attachment:true。
- **P2 apps 单飞继承首调用方 signal/预算**：修前 A 取消→B aborted、A 30ms→B 30ms 超时；修后共享任务无 signal、各调用方独立 race。
- **P2 price-preview 假成功/编造字段**：200 缺价如实 ok:false；业务错带 note/action/endpoint；未报字段省略。
- **P3 memo 复活/metaCache 残留**：epoch 守卫写回；invalidate 清 metaCache；delete/create 主动作废。
- **P3 截断提示头腰斩**：system 59894–59923 窄窗口 30 个长度全复现残片；修后提示头原子（完整或整个不在）。
- **P3 query 超时语义**：timed_out:true + 同一 taskId 再 query 指引。
- **P3 SSO sleep 夹 deadline + 退出补扫**：旧版实际 ~188s 返回、末段令牌漏扫。
- **P3 FILE_SCAN_CACHE**：判据收紧 mtime+size+ctime+ino；满 512 淘汰最旧一条。
- **P3 seedRefreshToken 单飞**：与请求/保活共用按账号锁，一次性 refresh_token 不再双消费。
- **P3 degraded 空集标注**：新能力位未知按 false，空集不代表真实无支持。
- **清理**：死代码 conservativeTable 删除；store.mjs 注释对齐 2s/2s。
- **check.mjs 新增 schema 静态闸**：顶层 args additionalProperties:false / 嵌套显式声明 / enum 非空字符串数组。

验证：281/281 单测绿 + check.mjs 离线通过 + 全库零 FFFD。
## 1.3.13 第十三轮全面自检修复记录（2026-12-11）

三路并行审计（流式/生成通道、站点客户端与只读工具、装配层+契约面+模型声明）+ lead 自审，修 20 处（P2×6、P3×14），2 项记录不改（activities auth 等最慢腿有界 <55s；cost 单位宿主语义待核实，docs/MODELS.md 已明示 CNY/1K 原样透传）。装配/契约/模型声明面无 P1/P2；1.3.12 全部修复项复验正确。

- **P2 duck-signal**：fetchAppMetas 清理全可选链 + typeof addEventListener 守卫；超时/中止走 settle 即时拆定时器/监听器。
- **P2 epoch 淘汰**：bumpAppsEpoch 的 capMap 跳过 appsInflight 在途键；写回严格比对捕获 epoch（undefined===undefined 漏洞封堵）。
- **P2 aborted 真因**：call() 错误保留名单加 aborted。
- **P2 鉴权口径同源（O1）**：call() 成功分支跑 isVibexAuthFailure（detail.code 412/msg TOKEN_*），authRejected:true。
- **P2 畸形 code**：只认数字/非空白数字串的 0/200，[]/""/false fail-closed。
- **P2 gallery 跨账号**：inflight 记 owner 令牌；加入方遇 auth 且 owner 不同用自己客户端重发。
- **P3 busy 硬收口**：enterBusy 排 busy 上限硬定时器（无 framing/delta 到点 reason:busy）；framing 即拆。
- **P3 冷却分级**：silentBusy（timeout+busySince>0+无 delta）记 20s，其余取消/超时 90s。
- **P3 flatten 计数**：二次丢弃累加 truncatedChars、提示头按总数重建；room<=0 计入正文长度。
- **P3 计费透传**：result 帧 charged_points/billing_status 条件透传（num(undefined)=0 不当未报判据）；llm 流式/非流式出口 vibex 命名空间仅有值时出现。
- **P3 紧凑 DONE**：/data:\s*\[DONE\]/u。
- **P3 bizFail 401 kept**：200 信封 code 401 恒带 X-Magpie-Sign-In:kept。
- **P3 app_source**：truncated:true 透出+提示；entries 键缺失 degraded；size optNum。
- **P3 未报字段**：code_models quotaMultiplier/sortOrder、comments total（totalNote）、apps/providers 键缺失 degraded。
- **P3 account/activities**：四腿任一 auth 即 expired；取消统一 ok:false cancelled。
- **P3 缓存作废**：start/remix 成功 invalidateAppsCache；publishStatics capMap。
- **P3 tenantOf**：优先 JWT sub，无 sub 回落令牌哈希。
- **P3 clientFor 预算**：timeoutMs=max(1000,min(30000,ctx.budgetMs))。
- **P3 模态词表**：hostModalities 归一 file/document→pdf（静态表+动态条目，布尔位不变）；round14 断言收紧。

验证：304/304 单测绿（新增 tests/round15-fixes-1313.test.mjs 23 条）+ check.mjs 离线通过 + 全库零 FFFD。工作区 KNOWN_ISSUES.md BUG #322。


## BUG #354 / 1.3.14：第十四轮全面自检修复 18 处（P1×1、P2×5、P3×12）

三路并行审计（写路径与生成链 / 凭据登录续期存储 / 网关装载与模型声明）+ lead 全量自审，在 1.3.13 基础上新发现并修复 18 处真实缺陷。工作区 KNOWN_ISSUES.md BUG #354。

**P1：空凭据具名账号认领全局会话文件里的他人令牌（跨账号泄漏）**。具名账号记录存在但凭据全空时 `credentialFingerprint` 返回 `""`，`accountSession` 走 `fp=""` 分支直读全局 `vibex-session.json`，绕过全部归属闸把他人令牌/身份缝进该账号。现空凭据且无 userId 时直接返回、绝不借全局会话；无账号库的全局兜底分支不受影响。

**P2（5 处）**：
- **attachment/pdf 回归（1.3.13 引入）**：`hostModalities` 归一 `file/document→pdf` 后 boolBits attachment 判据未同步，纯 PDF 模型附件被静默关闭。补 `pdf` 词。
- **SSE DONE 子串误判吞流**：正文回显 `data:[DONE]` 被旧正则当终止符提前 cancel、静默半截 200。现整行锚定 `(?:^|[\r\n])data:[ \t]*\[DONE][ \t]*(?:[\r\n]|$)`，五形态回归全过。
- **计费通道畸形码 fail-open（O1）**：`openApiBizError` 用 `Number(code)` 判 0/200，`[]/false/" "` 被当成功。现与 `vibex.call` 同源 numericCode 守卫；`switchCodingModel` 同型对齐。
- **收养闸拒收时已轮换的一次性 refresh_token 被丢弃**：续期成功即消费旧 seed、滚出新 refresh；access 被收养闸拒时新 refresh 旧版不落盘 → 链断、下次必 412。现拒收路径浅合并只写 `refreshToken`（不收养 access/他人 sub）。
- **duck-signal 防御家族全量收口**：`tools.raceSignal` / `usage.raceCancel` / `llm:249` 清理非可选 `removeEventListener` → 缺 remove 的包装对象清理时抛、Promise 永不 settle（工具/额度卡挂死）；`ws-bridge.runOnce` 两路径、`usage.raceCancel` 无 typeof 守卫的 `addEventListener` 同步抛（整轮免费对话崩成 internal）。现统一 typeof 守卫 + 可选链。

**P3（12 处）**：
- 四读取器（store/llm/plugin/usage）metadata vs 顶层 key 两枚皆 web 时取 `newerWebToken` 择优（O1 同源）。
- renew/rh-key 200 业务失败产出 `reason:"ok"` 矛盾对象 → 对齐 authTagged 归 `http`。
- decodeJwtShape 接受数组载荷 → 拒收；tenantOf sub 只认 string/number，判不了回落令牌哈希。
- isVibexAuthFailure 畸形 code 强转（`Number([412])=412`）→ 与 numericCode 同守卫。
- 网关错误信封字符串 `error` 被吞成 200 透传 → 非空字符串归一 502。
- 429 一律追加余额文案 → 仅命中 insufficient/quota/余额/额度 时追加。
- usage 部分失败缓存粒度：points 回空 `data:{}` 被当成功 60s → 按实报腿数分级（双腿 60s/单腿 30s/全失败 5s）。
- serverRefresh shape 分支覆盖首域证据 → 同加 `!last.host && !last.json` 守卫。
- 本地导入 dedup 丢强证据 → 遇强证据升级已有 weak 记录。
- delete 兜底探针预算写死 45s 穿 ctx.budgetMs → 按 ctx.budgetMs 计剩余（`min 1s` 地板残留，1.3.15 补）。
- app_create/remix 成功信封形状漂移 fail-open + 嵌套 data 不解包 → **1.3.14 未落地**（编辑未命中真实结构），1.3.15 补全。
- publish slugCheck 失败不标 degraded、auth 被吞 → **1.3.14 未落地**，1.3.15 补全。
- vibex.call HTTP 层 auth 分支丢 Retry-After → 与其余三分支同源透传。

验证：311/311 单测绿（新增 `tests/round16-fixes-1314.test.mjs` 7 条回归）+ check.mjs 离线通过 + 全库零 FFFD + E2E `magpie provider test vibex free-qwen-3.8-max` chat 4465ms 通过。commit `2918729a267c0d891e237aeaeb0f5c03bec58408`，安装规格 `github:nircikt/magpie-vibex#2918729a267c0d891e237aeaeb0f5c03bec58408`。

> 勘误：本条早先把 app_create/remix 形状守卫、publish slugCheck 列入已修，但 commit `2918729` 实际未落地这两处；delete 探针 `min 1s` 地板仍穿预算。三项在 1.3.15 补全。

## BUG #355 / 1.3.15：第十五轮全面自检修复 16 处（P1×1、P2×9、P3×6）

三路并行审计（传输流式与免费通道 / 站点客户端与工具面 / 凭据存储与装配层）+ lead 全量复核，在 1.3.14 基础上新发现并修复 16 处真实缺陷，并纠正 1.3.14 条目三处虚报。工作区 KNOWN_ISSUES.md BUG #369。

**P1（1 处）**：
- **`http.request` 吞 signal 时头/体两阶段永久挂死**：只靠 AbortController 无独立竞速，宿主/桩传输吞 signal 时 fetch 头阶段与响应体阶段都不收口。现独立 `stopped` Promise 竞速（signal abort + deadline timer）+ 迟到 fetch body cancel + `stopped.catch(()=>{})` 观察落败拒绝（消除 unhandledRejection）。POST 仍单发零重试。

**P2（9 处）**：
- **续期写盘失败丢已轮换的一次性 refresh_token（链断）**：首次写盘失败时服务端已消费旧 seed 滚出的新 refresh 蒸发 → 下次 412。现失败无条件建 unsaved 槽 + 归属 userId，seed 优先该槽（scope 隔离 + 归属校验 + 48h TTL + 畸形 at 拒绝），重存成功清 unsaved。
- **publish slugCheck 鉴权失败吞成 ok:true**：412/401 塞进 `slugCheck:{error}` 仍 ok:true、refreshCalled:false。现 `reason:"auth"` 直接 fail 触发刷新重跑。
- **app_create/remix 空 app_id 假成功 + 嵌套 data 不解包**：`code:0 data:{}` 报 `ok:true appId:""`；`data.data.app` 不解包。现 `createdAppOf` 四级解包 + `APP_ID_RE` 闸，缺 id 一律 `ok:false+ambiguous`。
- **account/api_key 直连默认超时穿 ctx.budgetMs**：account 吃满 30s、api_key 15s/20s。现按剩余预算钳制（实测 4001/4004ms → ~2s）。
- **stats creator-profile 腿 auth 被吞**（只查 revenue）→ 任一腿 auth 即 `ok:false reason:auth+authRejected`。
- **activities 作品流腿 auth 被吞**（只查 announcements）→ 作品流 auth 整条 fail。
- **网关 SSE 同块 DONE 后残帧透传**：先 enqueue 整块再识别 DONE。现按 `doneMatch.index` 截到终止符行尾（含 tail 坐标换算）。
- **网关 SSE 响应交回后 abort 不停上游**：gatewayFetch 摘监听后流式期取消只停下游。现 signal 监听 → 注入 `vibex_gateway_cancelled` 帧 + close + reader.cancel（全路径摘监听）。

**P3（6 处）**：
- 思考型完成体（content 空 + reasoning_content 有值）误判 502 empty_content → reasoning 视为产出，JSON→SSE 折叠补帧。
- 本地导入 dedup mtime 回退 + browser/file 错配 + weak 降级 → 强度与新鲜度独立合并。
- 读取器集合非数组（对象形状）静默空表 → 标 degraded；真实空数组不误标。
- delete 兜底探针 `min 1s` 地板穿剩余预算 → 不足跳过探针 + `deletionProbeSkipped` + 保留 ambiguous。
- comments post / app delete confirm 门缺 `needConfirm:true` → 补齐机器可读标记。
- 注释历史 U+FFFD 重复语句修复（store/usage/llm 四处）。

验证：341/341 单测绿（新增 `tests/round17-{cred,tools,stream}-1315.test.mjs` 共 30 条：8/15/7）+ check.mjs 离线通过（35 模型/17 工具/4 登录）+ 全库零 FFFD。三路均以 HEAD `0430052` 快照跑同一测试取修前红/修后绿对照。

**记录不改（接受项）**：gateway SSE 空闲看门狗只认 `data:` 行（keepalive 不续期，与技能 C4 一致）；ws-bridge busy 硬定时器 5403ms 属并行负载时序（探针未稳定复现慢启动误杀）；ws-bridge `appsEpoch` >64 账号全在途短暂超容；`releaseFreeGate` gate 不存在时静默（TTL/成功删除兜底）。

## BUG #356 / 1.3.16：第十六轮全面自检修复 17 处（P1×1、P2×12、P3×4）

三路并行审计（传输流式与免费通道 / 站点客户端与工具面 / 凭据存储与装配层）+ lead 主线程复核装配层与同族残留收口。stream 路逐契约 19 探针全绿判 PASS 无缺陷；cred 路 7 处、tools 路 4 处、lead 路 6 处（含 cred 路标记的界外同族残留）。工作区 KNOWN_ISSUES.md BUG #426。

**P1（1 处）**：
- **`renew.isAuthReject` 裸 `Number(code)` 把畸形码判终局 auth，健康账号被标死**：`{code:[403]}`/`[412]` 强转成鉴权码 → `plugin.refresh` 抛 `signIn:"expired"`（sticky）。现走共享 `bizCodeOf`（fail-closed），畸形码归 `http`。修前探针 `array403/array412 → reason:"auth"` → 修后 `"http"`。

**P2（12 处）**：
- **`renew.serverRefresh` 成功闸 fail-open**：`{code:[0]}`/`{code:" "}` 强转 0 → 收养畸形信封的 access_token。现 `bizCodeOf` 守卫；缺码仍不算成功。修前 `ok:true hasAccess:true` → 修后 `ok:false`。
- **`usage.fetchPointSummary` 同型 fail-open**：`{code:[0],data:{balancePoint:4242}}` 画出假额度窗 balance:4242。现畸形信封 points 窗缺席、Lite 窗不受影响。
- **`auth.fetchUserProfile` 同型 fail-open**：`[0]`/`" "`/`false` 全返回伪造 profile。现全部 null；`code:0` 仍正常。
- **`local-import` host 强度合并只补空 host**：rank1(vibex) 永不升级 rank2(www)，「www 优先」失效，`pickBrowserToken()` 导入错账号。现按 hostRank 只升不降。修前 `first=222222`（错）→ 修后 `first=111111`（真）；mtime 不回退与 weak 单调保留。
- **`renew`/`auth` 收养闸把畸形 sub 当身份**：`str({})="[object Object]"`、`str(false)="false"` truthy 绕过归属闸，`userId:"[object Object]"` 写进真账号分会话（身份碰撞）。现共享 `subjectOf`/`jwtSubject` 只认 string/number，`tenantOf` 复用同源。修前 `adopted=true`×3 → 修后 `false`×3，已轮换 refresh 保留。
- **`activities` gallery 共享腿 auth 丢 `authRejected`**：`!ok` 分支重建对象丢标记，作品流腿无法自愈。现透传。
- **`activities` gallery 自备令牌重发腿同丢 `authRejected`**：跨账号加入方重发腿 auth 也须带标记。现透传。
- **`rh-key` 五处裸 `Number(code)` fail-open**：apiKeyStatus/authTagged/createConsumerKey/resetOpenapiKey 畸形码当成功收养 key、`[412]` 误判 auth。现全走 `bizCodeOf`。修前 lead 回归 16 中 7 红 → 修后 16 绿。
- **`llm` 网关错误信封 `bizCode` 裸 `Number(json.code)`**：normalizeGatewayResponse 畸形码强转。现 `bizCodeOf` 全库同源。
- **`methods`/`plugin`/`llm` 三处 JWT sub 身份闸裸 `str(decodeJwt(...)?.sub ?? "")`**（3 处）：畸形 sub 经 str() 变 truthy 冒充身份。现三处一律 `jwtSubject()`，移除不再使用的 decodeJwt import。

**P3（4 处）**：
- `usage` metaWeb 未 trim：`vibexToken:"   "` 绕过未登录早退，plan 报 VibeX 且白打 2 次上游。现补 trim。
- `app_detail` checkpoints 非数组静默空表（R15-G 漏此读取器）→ `!Array.isArray` 进 errors[] 触发 degraded；真数组空集不误标。
- `app_source` entries 非数组静默空表（只判 undefined）→ 同上。
- `plugin.refresh` metaWeb 未 trim（四读取器口径漂移最后一处）→ 补 trim，store/llm/usage/plugin 全对齐。

验证：426/426 单测绿（新增 `tests/round18-{cred,tools,stream,lead}-1316.test.mjs` 共 85 条：44/6/19/16）+ check.mjs 离线通过（35 模型/17 工具/4 登录）+ 全库零 FFFD。cred/lead 路以 HEAD `2c3c836` 快照跑同一夹具取修前红/修后绿对照（rh-key 7 红→16 绿；local-import 错账号→真账号）。

**记录不改（接受项）**：stream 路 19 探针全绿，1.3.15 已修项保持；`ws-bridge.accountKeyOf` 的 `decodeJwt(...)?.sub` 用于哈希指纹（非收养身份），保留。

## BUG #357 / 1.3.17：第十七轮全面自检修复 5 处（P2×3、P3×2）

三路并行审计 + lead 主线程全读 tools.mjs（1999 行）与横切契约核查。stream 路 3 处、cred 路 2 处；工具面无功能缺陷。工作区 KNOWN_ISSUES.md BUG #437。

**P2（3 处）**：
- **SSE DONE 块尾 `$` 锚定误判终止符吞后续正文**：块边界≠行边界，`data: [DONE]` 落块尾而后续块还有正文时旧正则 `$` 锚误判终止 → 提前 cancel 半截答案记 200。现块内只认真实换行锚，无换行完整 DONE 行只在真正 EOF 经 tail 承认。修前输出仅 DONE、AFTER-PREFIX 丢失 → 修后正文完整。
- **WS Blob 帧异步解码乱序**：各 Blob 独立 `.text()` 竞速，慢 message_start 晚到致真输出被边界守卫丢弃（空回答）。现帧处理顺序队列串行，onerror/onclose 同队保序，单帧异常不毒化队列。修前 `text=''` → 修后 ordered-output。
- **usage.buildWindows reported() 裸 Number 编造读数**：`[]/false/" "` 强转 0 → 编造 used=0/balance=0/"0 point"/≈¥0.00（1.3.16 修成功码时漏此同族）。现走 bizCodeOf，畸形省略、真实 0/"0"/0.5 照报；cost_yuan aside 同守。修前 7 红 → 修后全绿。

**P3（2 处）**：
- **半行断流 error 帧拼进残行**：idle/cancel/truncated 三注入点直接 enqueue，残 data 行拼成坏 JSON、残注释行吞掉 error 帧。现 injectError 前置 `\n\n` 终结残行。修前 lineAnchoredErrorFrame=false → 修后 true。
- **plugin.refresh scoped 会话令牌未 trim**：带空白令牌 Bearer 头含空格被严格上游 401（有效新令牌被丢）、写回污染、jwtExpiry 解不出 → 6h 假到期。现补 trim，四读取器 + freshWebToken 范式全对齐。修前 `Bearer   <JWT>  ` → undefined → 修后正常回写。

另修 tools.mjs:269 注释笔误（1.3.7502/503/504 → 1.3.7：502/503/504）。

验证：450/450 单测绿（新增 `tests/round19-{stream,cred}-1317.test.mjs` 共 24 条：5/19）+ check.mjs 离线通过（35 模型/17 工具/4 登录）+ 全库零 FFFD。HEAD `69df991` 快照红绿对照：stream 4 红→5 绿；cred 8 红→19 绿（lead 独立复核 usage 回退 7 红→19 绿）。

**记录不改（接受项）**：gallery 读工具失败分支不带 authRejected（读工具重试门只认 reason:"auth"，不影响自愈）；methods 并发路径推演无可实证竞态；store currentCredential 未 cleanApi 属防御纵深；usage userId 指纹漂移候选被探针证伪（fingerprint 内部已 trim）。

## BUG #358 / 1.3.18：第十八轮全面自检修复 10 处（P2×7、P3×3）

三路并行审计 + lead 集成复核。免费通道/流式路 3 处、凭据/装配路 4 处、模型目录路 2 处、lead 越界接手 1 处；另加固 2 处测试（cost-shape 旧断言锁住编造 0 行为已改写；renew-131 秒界 flake 已修）。工作区 KNOWN_ISSUES.md BUG #461。

**P2（7 处）**：
- **ws-bridge 缓存回写绕过 appsEpoch 作废**：fetchAppMetas 的 epoch 守卫只拦 appsMemo；在途 GET 撞 invalidateAppsCache 时旧快照仍被写回 metaCache（5min）/appPoolCache（60s）→ 已删 app 复活、TTL 内并发请求白跑 APP_DELETING。修前探针 poolResurrected/metaResurrected:true → 修后 false（正向对照照常填充）。现 epoch 失配快照打 stale 标记、四处回写跳过。
- **免费通道 412 刷新重试被 upstreamErrored 闩锁跨轮吞掉**：首轮 WS error 帧置闩永不复位，重试轮（新令牌、prompt 未发）不起 role 宽限 → 慢首包模型（15-85s）的 200 拖到首个真实 delta 才提交、宿主探测假 ✗。修前 committedBeforeDelta:false(4505ms) → 修后 true(3005ms)。现 onRetry 复位闩锁（新一轮自身错误仍重新闩上）。
- **toModelEntry discountRate 畸形编造「0× 免费」**：旧版只挡 null/""，Number([])/Number(false)/Number(" ")=0 全有限、Number([0.5])=0.5 把畸形数组当有效倍率。现走 bizCodeOf 单一来源。修前 5 种畸形编造红 → 修后全部省略、真实 0/"0"/0.5 照报。
- **modelEntries cost 缺额/畸形编造 {input:0,output:0}**：pricing 存在但金额缺失/畸形时 `Number(...) || 0` 把「未报单价」编成「免费」。现逐侧 bizCodeOf、畸形侧省略、双侧皆缺整个 cost 省略；cost 仍为上游 CNY/1K 原样透传。cost-shape 旧测试第 3 条实为锁住此缺陷行为，已按契约 6 改写。
- **local-import 毫秒 exp 诱饵抢第一**：`Number(claims.exp)*1000` 无区间守卫（1.3.2 在 jwtExpiry 修掉的毫秒强转同类漏网），毫秒 exp 诱饵令牌 expiresAt=1.797e15 恒排第一 → pickBrowserToken/续期自愈/一键导入兜底取错令牌、验真失败后整条自愈报废。现走 auth.jwtExpiry 单一来源（秒级区间守卫）。修前诱饵抢第一 → 修后诱饵 null、真令牌第一。
- **renew 保活 tick 会话令牌无条件优先**：`session.webToken || webToken` 绕过 currentCredential 已做的 newerWebToken 择优——宿主记录里 24h 新令牌永不被保活看到；会话停旧令牌+已消费 refresh 时每 30min 白打 412 空烧一次轮换、会话修不回。现直接用择优结果（refreshToken 顺带 trim）。修前 tick 触发 2 次 fetch → 修后 0 次；会话更新方向对照修前后均绿。
- **usage/store userId 未 trim 致指纹漂移认领失效**：宿主记录 userId 带前后空白（accounts import 补字段/GUI 编辑 metadata）时 sameUser 比对失配 → usage 拿过期记录令牌探针 401 → 粘性 signIn:expired 红卡（对话通道已 trim 不受影响）。现 usage.metadata 读取 + store.accountSession 入参两处 trim（四读取器全对齐）。修前探针 Authorization=旧令牌 → 修后新令牌。

**P3（3 处）**：
- **SSE CR-only 行尾不认**：arm 正则只认 `\n` 分隔的 data: 行（SSE 规范允许 CR-only；长行健康流被空闲看门狗误杀）；tail 边界忽略 `\r`（CR-only 流 EOF 的 `^data:[DONE]$` 整行锚定失配 → 正常完成误报 truncated）。现行首锚定与 tail 边界均扩 `\r`；1.3.17 DONE 整行锚定与 CRLF/回显子串守卫不动。修前 aIdleKilled+bFalseTruncated:true → 修后 false、cCrlfOk 保持 true。
- **serverRefresh 回包令牌未 trim**：带 padding 的 access_token 过不了收养闸（isJwt/jwtSubject 对空白必失败）→ 续期静默失败返回旧令牌；padding refresh_token 落盘污染。现源头 trim（先 trim 再空守卫，"   " 不得绕过 shape 分支）。修前 ensureFreshWeb 返回旧令牌、会话不落盘 → 修后 trim 收养+干净落盘。
- **llm.freshWebToken scoped 会话令牌未 trim（1.3.17 plugin.refresh 同型孪生位）**：并发腿写入带空白新令牌后，412 自愈拿未 trim 的 scoped.webToken 当 candidate → vibexHeaders 只剥 Bearer 前缀不 trim → `Bearer   <JWT>  ` 被严格上游 401 → verifyWebToken 失败返 null、本机浏览器兜底永不被尝试；宽松上游还会 writeSession 落盘污染。现 trim 后比较/返回/落盘，userId 比较两侧同 trim。修前 e2e 401/1 轮 → 修后 200/2 轮、第二轮令牌干净、落盘无空白。

验证：497/497 单测绿 ×2 遍稳定（新增 round20-{models,free,cred,lead}-1318 共 48 条：30/9/8/1）+ check.mjs 离线通过（35 模型/17 工具/4 登录）+ 全库零 FFFD + diff --check 干净。三路 + lead 均以 HEAD `bc36b5a` 快照跑同一夹具红绿对照（models 13 红→30 绿；free 4 红→9 绿；cred 8 红→19 绿；lead 1 红→1 绿）。

**记录不改（接受项）**：http.mjs PASS（POST 不重试/429 Retry-After 透传/超时 cancel 与 body 重发边界逐行核对）；json-cache（深拷贝/坏文件 found=false 永不命中/tmp+rename 原子/stat-read 竞态无害）；renew 单飞+60s 复用+rotatedRefreshOf 三闸+persistRotatedRefresh；local-import hostRank 只升不降/新鲜度独立合并/verifyCandidate 闸；usage buildWindows 数值路径全走 bizCodeOf/toWhen 秒毫秒 ISO 换算；plugin withExpires 6h 保守估计（文档化设计）；serverRefresh.expireIn 裸 Number（仅信息字段无 src 消费方）；methods seedingTasks/autoChatKey/successOf 接受项未重翻。
