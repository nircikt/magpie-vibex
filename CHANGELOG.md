# CHANGELOG

## 1.1.11 — 2026-12-10

- **修 GUI 并发探测全红**：magpie 会同时探测 5 个免费模型，而「app 回合锁」是 1 app = 1 轮对话。1.1.10 的同 app 串行闸门让后 4 个探测排队，30s 上限直接返 429 → GUI 显示 `✕ 429 免费通道同账号串行排队超时`。
- 现改为 **app 并行池**：`fetchAppMetas()` 取账号下全部可用 running app，并发请求各占一个 app（`MAX_PARALLEL_APPS = 5`）；池未满且全忙时按需 `createDefaultApp()` 补一个（首次要容器部署，之后常驻复用）；仍全忙才排队，上限放宽到 120s 且到点如实 503+`kept`（瞬时，不判账号坏）。实测账号已建满 5 个项目，5 模型并发探测互不阻塞。
- 附带：app 池按账号缓存 60s（`globalThis.__magpieVibexAppPool`），失败回落单选 app，不改变单次请求语义。测试 69/69。

## 1.1.10 — 2026-12-10

- 本版含 1.1.9 的路由级修复（错误码分层 `freeErrorResult`、usage `name/resetsAt`、业务信封归一、role 宽限帧、池化/缓存等，详见 `docs/KNOWN_ISSUES.md` ⑯）与下列深层修复。
- **C3 多账号隔离**：loader 以 `getAuth()` 账号记录为权威；会话/meta/连接池/切模型记录按账号指纹（userId，缺省取凭据 SHA-256 前 16 位）隔离，`vibex-session-<fp>.json` 分文件；旧全局会话仅在 userId/指纹一致时收养迁移；不同账号不再串令牌/串 key。
- **C4 两阶段流**：流式在「首个真实 delta / 最终结果 / role 宽限帧」之前不提交 HTTP 200；握手/额度/超时失败改走真实状态码（429/404/403/503+kept/401/502）让网关正常 failover，已开始吐字节后才用 SSE error 帧；非流空文本 → 502 `empty_content`。
- **H4 看门狗**：首字节看门狗（stream 120s / 非流 20s）、空闲看门狗 45s（只认真实 text delta 续期）、宿主 `options.timeoutMs` 经 `num()` 读入作硬总上限；修复 `onPromptSent` 引用未绑定 `options` 被 try/catch 吞掉（role 宽限帧此前实际从未触发）。
- **H5 防双扣费**：prompt 已发出后连接中断（closed/network/1002）不再整条重跑，如实 503；只有 prompt 未发出时才回退全新连接。
- **M2 连接池**：池/模型缓存/切模型记录挂 `globalThis.__magpieVibex*`（网关与 GUI 双份加载共享一套）；放回池即登记定时驱逐（TTL 4 分钟）、池容量封顶 4，空闲 WS 不再无主 ping。
- **M5 会话文件**：tmp+rename 原子写（半截 JSON 不再砸掉有效会话），mode 0600。
- **M6 拍平**：跳过 harness 注入消息（`Time sampled while preparing turn` / `<system-reminder` / `Elapsed since`），prompt 总长 60k 截断（system 与本轮问题优先，历史从最旧截）。
- **M7 工具重试**：写工具（建/删项目、收藏、提交任务、改 key）只有鉴权层明确拒绝（`authRejected`）才刷新重跑；鉴权正则收窄为 `TOKEN_INVALID|TOKEN_MISSION|412`（去掉「已过期」误判）。
- **M8 并发**：免费通道按「账号+app」串行闸门（排队上限 30s → 429）；app 回合锁 busy 等待独立上限 30s → 429。
- **M12 凭据库缓存**：`plugin-auth.json`/会话文件读取走进程内缓存（命中 30s / 未命中 5s，mtime+size 失效），不再每请求读盘解析。
- **L1–L4**：`free-glm-5.2` 展示名与 id 对齐；`registry-entry.json` name/version 与 package.json 同步；`keyPreview` 只留末 4 位；流式 `cancel()` → AbortController → 桥 signal（客户端取消真正停掉上游）。
- 测试 50 → 63（新增隔离/两阶段流/空文本/看门狗/池驱逐/闸门/缓存/重试守卫/flatten 注入/usage 窗口等用例）。

## 1.1.8 — 2026-12-10

- **修模型路由未激活**：`free-qwen-3.8-max` 上游代理未激活时报 `400 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED`；现命中即用 PATCH llm-provider `llm_test:true` 激活一次再重试（实测激活一次后恢复可用）。新增回归测试（50/50）。
- 附：`fetchAppMeta` 优先选 `running` 状态的 app、跳过 `not_created`；全部在部署中时不再自动多建 app。

## 1.1.5 — 2026-12-10

- **修容器冷启动**：新建 app 的容器要几分钟部署，期间 init_root 被拒 `DEPLOY_ERROR` / WS 直接 `1002`。旧版当致命错误直接 ✗；官方客户端是不断重连等容器就绪，1.1.5 同样退避（8s 间隔，默认最多 150s）重试，容器起来后自动恢复。测试仍 49/49（重试循环对注入 WebSocketImpl 的测试关闭，不影响用例）。

## 1.1.4 — 2026-12-10

- **修 APP_DELETING 红条**：账号下旧 app 已被删除（GET /vc/api/apps 返回 `apps:[]`），但 metaCache 仍持有旧 app_id，所有免费模型都收到 `APP_DELETING`。1.1.4 遇 APP_DELETING/APP_NOT_FOUND 自动丢 meta 缓存、重取 app 并重试一次；账号下没有 app 时自动建默认 web 项目并 start，再继续对话；fetchAppMeta 跳过 status_cached 含 deleting 的项目。
- 实测：旧 app 已删（apps:[]）→ POST /vc/api/apps 自动建新 app，含 host_ip/host_ports 完整 meta；测试 49/49（新增 APP_DELETING 缓存恢复、无 app 自动创建两条用例）。
- **修测试假阳性**：流式不再先推空 role 帧（旧版 magpie test 3ms 假 ✓，实际 22.6s 后才取消）；首个真实 delta 到达才推 role 帧。
- **修取消留尾巴**：abort/timeout 发 `{type:"cancel"}` 后留 400ms 再关连接（立刻 close 服务端来不及处理，上一轮继续跑、下一条撞回合锁）。
- **修重复吐字**：流式已吐过 delta 后连接断了，不再整条重跑（旧版回退 attempt 会把答案完整再吐一遍），如实返回失败。
- **修旧回合污染**：busy 等待期间到达的 `result` 帧一律丢弃（那是还在跑的旧回合的结果）；重发 prompt 时清空兜底文本累计；错误消息带 `(CODE)` 便于识别恢复条件；换 app 时清旧连接池条目。

## 1.1.3 — 2026-12-10

- **修「上一轮对话仍在进行中」红条**（GUI 逐模型测试可见 `free-qwen-3.8-max 通过 OpenAI 协议没有响应：200 · 上一轮对话仍在进行中`）：上游 app 有**回合级锁**——上一轮还在生成时，下一条 prompt 会被 `SOURCE_TURN_RUNNING` / `SOURCE_SESSION_ACTIVE` 拒绝。旧版直接把这句当错误返回（GUI 显示红 ✗）；1.1.3 对齐官方网页客户端行为：**不报错，排队等待，每 2.5s 重发 prompt，收到 `source_turn_ready`/`done` 立即补发**，直到上一轮结束本轮正常执行。同时把「超时窗口」覆盖到整个等待期（timer 全局重置逻辑见 timeoutMs）。错误帧与 `result.is_error` 两种信封都识别。测试 47/47（新增 busy 重试用例）。
- 根因证据：反编译 vibex 网页 bundle（index-Dp9h1Cdj.js），官方客户端收到 `f_.has(code)`（SOURCE_TURN_RUNNING/SOURCE_SESSION_ACTIVE）时 `enqueueFront` 重新排队并显示「progress-source-turn-running」系统提示，等服务端 `source_turn_ready` 后重发。

## 1.1.2 — 2026-12-10

- **让 `magpie provider test`（24 秒窗口）真正通过**：根因不只是排序——上游「AI 写代码」智能体对寒暄类 prompt 会生成超长回答（实测 "hi" 142 秒 → 24 秒窗口必超时）。给拍平后的 prompt 加一条「回答风格」指令（直接、简洁、别推销建站），实测 "hi" 142s → 11.1s、"1+1=?" 从拒答「别难为我啦」变成正确答案「1+1=2」。

## 1.1.1 — 2026-12-10

针对 `magpie provider test`（23 秒超时）「连接不上」的实测修复：

- **免费模型排序**：把实测最快的 free-deepseek-v4.1-flash（~13s）排到 provider.models 第一位——探测超时的直接原因（原第一位 free-qwen-3.8-flash-next 实测 27s）。
- **真流式首包**：`stream:true` 不再等整段生成完才吐一个 chunk，delta 到一条推一条（实测首包 9.2s），末尾补 `usage` 与 `[DONE]`；中途失败吐 OpenAI 风格 error 帧；412 刷新重试只在尚未吐 delta 时进行。
- **连接池（仅生产）**：健康 WS 连同 ping 放回池子复用（TTL 4 分钟），下轮省 TLS+init_root 握手，实测同进程第二次调用 ~24s → 12-16s；复用连接仍发 `new_session`（跳过会带上一轮会话状态答非所问）；closed/network 整条回退全新连接重试一次。测试注入假 WebSocket 时池子关闭，用例不受影响。
- **meta 缓存**：`fetchAppMeta` 按 token 缓存 5 分钟。
- 顺带发现并记录：编码智能体对无营养问题的回答是服务端行为（同 prompt 全新连接也能答「别难为我啦」），与连接池无关。

## 1.1.0 — 2026-12-10

已实现并装机，代码已推 GitHub（commit e5a5e13）。以下均为 2026-12-10 实测口径。

- **免费编码通道（ws-bridge）**：新增 `src/ws-bridge.mjs`，连 `wss://vibex.runninghub.cn/app-ws/<app_id>/ws`（Cookie 带 Rh-Accesstoken）驱动站内「AI 写代码」智能体回答，吃每日免费加权额度（1400 万/日），不扣钱。协议：init_root（cwd=/workspace/app，meta 含 app_id/host_ip/host_ports）→ ready → new_session → prompt（permission_mode=dontAsk）→ 累加 `claude_event.stream_event.content_block_delta.text_delta` → result 收尾；ping 20s 保活、cancel 取消。
- **free-\* 免费对话模型 5 个**：free-qwen-3.8-flash-next（0.01×）、free-deepseek-v4.1-flash（0.5×）、free-glm-5.2（0.5×）、free-qwen-3.8-max（2×）、free-doubao-2.1-pro（1×，站内上游 provider_id 是脏 id `"0"`，已映射）。模型总数 **35 = 30 网关 + 5 免费**（config 静态表与 provider.models 一致）。限制：编码智能体而非纯对话模型（可能带建站口吻）、不支持 OpenAI 工具调用/图片输入（能力位如实 false）、每次请求 new_session 后多轮 messages 拍平成一段 prompt（system 最前）、需账号下至少一个项目、额度用尽报 FREE_LLM_QUOTA_EXCEEDED。
- **loader**：free-* → WS 桥合成 OpenAI 兼容响应（流式/非流式都支持）；网关模型只有网页令牌时自动 `createConsumer` 换个人 key（非破坏）；412 轮换自动从本机浏览器取最新 www 域令牌刷新。
- 登录后自动 `POST /uc/apiKey/createConsumer {}` 获取个人对话 API Key（非破坏：首次创建返回完整 32 位 key，已存在则 301、不动现有 key）。根除拿网页 JWT 当 key 调网关的 401 `APIKEY_USER_NOT_FOUND`（个人 key 实测过网关鉴权；余额为 0 时上游返回 429 `insufficient_quota`，免费额度不覆盖网关对话）。
- 新工具 `vibex_api_key`（工具总数 16 → 17）：`status`（查掩码状态，`POST /uc/apiKey/get {type:"SHARED"}` 只回 `xxxx****xxxx`）、`create`（createConsumer）、`reset`（`GET /uc/openapi/reset`，破坏性：旧 key 立即失效，需 `confirm=true`）。
- 站点工具遇 412 `TOKEN_INVALID` 自动从本机浏览器 Local Storage 读最新 www 域（`https://www.runninghub.cn`）`Rh-Accesstoken` 并重试一次。背景：网页令牌按 epoch 轮换，实测 14:25 可用的 token 14:38 起全部 412；www 域令牌在 vibex `/vc/api` 与 www `/uc/*` 上均有效（capabilities / llm-providers / lite-usage 全 200）。
- 插件自有会话缓存文件 `vibex-session.json`：刷新到的最新令牌等会话态存这里，**不写 magpie 的 `plugin-auth.json`**，避免宿主内存态回写风险。
- 测试：`node --test` **46/46 全绿**（auth 5 + llm 5 + tools 9 + refresh 15 + ws-bridge 12）；`node scripts/check.mjs` 通过（静态模型 35 / 工具 17）。免费通道实测：发「只回复两个字：可用」→ 文本"可用"、usage.output_tokens=168、result.subtype=success。
- 文档：`docs/KNOWN_ISSUES.md` 标题改「已知限制（1.1.0）」，新增 ⑨ epoch 轮换 412、⑩ 个人 API Key 方案（get 永远只回掩码、丢失只能 reset）、⑪ 429 insufficient_quota（免费额度只覆盖站内 lite 档编码模型；共享 key 接口返回 `billingRate:6.00`，含义以官方文档为准；充值 https://www.runninghub.cn/vip-rights/1 ）、⑫ 免费编码通道的限制。README 补免费编码模型节与快速开始免费对话入口；MODELS.md 新增「免费编码模型（app-ws 通道）」表。

## 1.0.1 — 2026-12-10

文档与实测数据更新（代码行为不变）。

- `docs/MODELS.md`：补 30 个网关对话模型全表（上下文 / 输入输出原价 / `discountRate` 折扣倍率 / 折后价 / 能力位），并写明免费口径——网关无 free 模型，免费只有站内 `lite` 档编码模型（倍率 0.01 / 0.5 / 0.5 / 1 / 2）。附「把 24 个补齐到 30 个」的 `magpie provider models vibex +…` 命令。
- `docs/KNOWN_ISSUES.md`：新增 ⑥ 新装插件 provider 卡片需重启 magpie 才注册（含重启前后 124→125 条目、pluginLeft 39→39 的无掉号实测）、⑦ api 型登录不能用管道喂值（CLI 只读交互终端）、⑧ 编码模型目录存在脏 id `"0"` / `"2"`（原样透传）。
- 本机实测：`node --test` 18/18 通过，`node scripts/check.mjs` 通过（静态模型 30 / 工具 16 / 登录方式 4）；真账号 account / activities / gallery 联调 ok，今日加权额度 111721 / 14000000（0.8%）。

## 1.0.0 — 2026-12-10

首发。

- provider：RunningHub LLM 网关（OpenAI 兼容）对话模型。CN（`llm.runninghub.cn/v1`）/ HK（`llm.runninghub.ai/v1`）双网关，`region` options 切换；目录运行时拉 `/v1/models`（成功缓存 10 分钟，失败 30 秒短缓存 + 30 条静态兜底），能力位含 vision/tools/reasoning/context/价格。
- 登录：4 条路径——一键导入本机登录态（扫 Chromium 系浏览器 Local Storage LevelDB）、打开 RunningHub SSO 登录页并轮询新令牌（2s 间隔、3 分钟预算）、粘贴 VibeX 网页令牌（自动剥离 Bearer/引号/整条 Cookie）、粘贴 RunningHub API Key（企业级-共享）。网页令牌用 `/vc/api/capabilities` 验真并解码 JWT `exp` 判过期。
- usage 额度卡片：VibeX 每日 Lite 额度（`/vc/api/me/lite-usage`）+ RunningHub 积分余额（`/uc/point/summary`），缓存 60 秒；只报厂商实报数字，不填 0。
- 工具 16 个：account、vibex_models、vibex_code_models、vibex_capabilities、vibex_apps、vibex_app_create、vibex_app_action（start/delete/llm-provider，删除需 confirm）、vibex_app_detail（含检查点）、vibex_app_source（树+文件，自动截断）、vibex_publish（策略/就绪度/slug）、vibex_gallery（全量拉取缓存 5 分钟 + 本地过滤排序）、vibex_activities、vibex_favorites、vibex_comments、vibex_stats、vibex_generate（RunningHub OpenAPI v2 submit/query）。
- 站点客户端 `/vc/api` 统一信封 `{ok, data, status, reason, error}`，auth 类失败（TOKEN_MISSION/TOKEN_INVALID/401/403/412）统一提示重登。
- 已知限制见 docs/KNOWN_ISSUES.md（网页令牌不能调 LLM 网关、announcements 响应字段名未证实等 5 条）。
