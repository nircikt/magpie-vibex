# CHANGELOG

## 1.6.0 — 2026-12-18

**容器自愈、动态免费模型、统一错误映射与工程化门。**

### 新增

- 免费容器 `/start` 后 10 分钟仍 `not_created`：自动创建新项目并复用，不再永久返回“稍后重试”。
- 自动新建被上游 `USER_PERMISSION_BLOCKED` 拒绝时返回 403 + 明确原因，并记住 24h，避免每 10 分钟重试。
- `discoverFreeModels()`：从 `/vc/api/llm-providers` 动态发现 `billing_tier=lite`，失败回退静态 5 条并缓存 10 分钟。
- `src/errors.mjs` 统一错误映射：ws-bridge 只产稳定 reason，HTTP 状态/Retry-After/kept 单表决定。
- `MAGPIE_VIBEX_MAX_APPS`（1–10）配置 app 池上限。
- `.github/workflows/plugin-check.yml`：Node 22/24 跑离线自检、全量回归、发布一致性。
- `scripts/verify-release.mjs`：版本/README/CHANGELOG/工具桥/工作区/远端 SHA 验收。
- `docs/PROTOCOL-MATRIX.md`：已实测与候选未证实协议分表。

### 修复

- 上下文截断改用代理对安全切尾（emoji/生僻字不再被切成半个 UTF-16 单元）。
- 动态发现的免费模型会进入 `isFreeCodingModel`/`freeModelEntry`，不依赖静态表。
- 免费可见性仍保持 `every`，混合账号不会看到不可用 free-*。

### 验证

`node --test "tests/*.test.mjs"`、`node scripts/check.mjs`、`node scripts/verify-release.mjs --offline`。

## 1.5.0 — 2026-12-18

**删除免费通道文本工具桥，修协议解析、上下文声明与流式收口。**

### 移除

- 删除 `src/tool-bridge.mjs`：不再把宿主 `tools` 注入系统提示，也不再把模型输出的文本 JSON 伪装成客户端 `tool_calls`。
- 删除工具桥测试 `tests/tool-bridge.test.mjs`。
- `free-*` 现在对 `tools`/`functions` 和 `response_format` 明确返回 400，不再静默忽略或假装成功。

### 修复

- `flattenMessagesWithMeta` 保留工具回灌轮：`[user, assistant(tool_calls), tool, tool]` 不再丢掉 assistant 调用与全部工具结果；序列化调用 id、工具名、参数与结果对应关系。
- 免费模型 `limit.context` 由 60,000 字符 prompt 预算 ÷ 保守系数反推为 30,000，避免宿主按 1M 永不压缩后静默截断。
- AG1/AG8：残缺 `tool_calls`（`[null]`/`[{}]`/`[{function:5}]`）不再算“有回答”；`reasoning_details` 数组计入真实产出。
- AG2：存在可用工具调用时 `finish_reason` 统一为 `tool_calls`，空串不再原样透传。
- SSE 空闲看门狗用跨 chunk 的 data 行状态续期，超长单行不再被 64 字符 tail 误杀。
- SSE 200 只有 role/stop/`[DONE]` 时注入 `vibex_gateway_empty` 错误帧，与 JSON 空正文 502 同口径。
- `readCappedText` 增加 8 MiB 字节上限，防止快速无限流把 body 全量累进内存。
- WS 坏帧/未知 type 保留最近原始帧与类型集合，成功/失败结果都可诊断协议漂移。
- `VIBEX_DEBUG=1` 不再把完整对话写盘，只记录角色、消息数与字符数。
- `provider.models` 的 `free-*` 可见性由 `some` 改为 `every`，避免混合账号选中后必 404。

### 验证

全量回归见 `node --test "tests/*.test.mjs"`；`node scripts/check.mjs` 必须离线 PASS。

## 1.4.1 — 2026-12-16

### 修复

- free-* 免费通道保留多轮上下文与工具结果，避免模型答非所问。
- 宿主传入的本机工具会注入免费通道上下文；模型输出的工具意图转换为标准 `tool_calls`。
- 本机文件读写、命令执行仍由 Magpie/客户端执行，插件不直接访问文件系统。

## 1.4.0 — 2026-12-14

**精简：移除 MCP 工具面（宿主 `/mcp/magpie/tools` 暴露的 `tool` 钩子），插件收敛为纯 provider。**

### 移除

- `tool` 钩子与全部 17 个站点工具：account / models / code_models / capabilities / apps / app_create / app_action / app_detail / app_source / publish / gallery / activities / favorites / comments / stats / generate / api_key。
- 工具专属模块：`src/tools.mjs`（2021 行）、`src/vibex.mjs`（站点写客户端）、`src/upload-guard.mjs`（上传守卫）。
- `rh-key.mjs` 的破坏性 `resetOpenapiKey` 与未再使用的 `KEY_HINT`（重置 key 请到 RunningHub 用户中心网页操作）。
- 工具专属测试 8 个文件整体删除；15 个混合回归文件修剪掉工具用例，保留凭据/流式/续期/目录/免费通道核心回归。

### 保留

- provider 对话模型（30 网关 + 5 免费编码 free-*）、四条登录路径、令牌自动续期（服务端 refresh + 保活 + 412 自愈）、额度卡片 usage。
- 免费通道的自动建默认项目能力（`ws-bridge.createDefaultApp`）不受影响——没有项目的账号仍可直接用 free-* 模型。

### 文案对齐

- 保留模块里指向已删工具的报错指引（`vibex_api_key action=create/reset`、`vibex_app_create`）一律改为 RunningHub 用户中心 / VibeX 网页入口。
- `scripts/check.mjs` 工具断言改为回归闸：`plugin.tool === undefined`（工具面不得复活）。
- README / registry-entry / docs 同步精简口径；KNOWN_ISSUES / ACTIVITIES 顶部加历史说明。

### 验证

全量 393/393 绿（原 517，减去 124 条工具用例），`scripts/check.mjs` PASS（离线、35 模型、4 登录、无 tool 钩子）。

## 1.3.21 — 2026-12-12

**停机旧容器自愈（P1）：平台回收空闲容器后免费通道不再永久卡死 503。**

### 缺陷：「全 not_created」被一律当新建冷启动，只等不唤醒

`fetchAppMetasUncached` 把「账号下全部 app 都 not_created」当成新建项目后几分钟内的瞬时态，
回 503+kept「容器都在部署中」并刻意不再建 app（1.3.3 防越建越多）。但平台还会把**跑过的空闲容器停机**
（`status_cached` 翻 not_created，app 条目仍在、`created_at` 是旧的）——这是第三种上游状态，旧分支没覆盖：
没有任何路径对停机旧容器调 `POST /apps/<id>/start`（该端点只在 `createDefaultApp` 建新 app 时顺手调），
于是容器永远没人启动，每次探测都 503「都在部署中」。

实测（2026-12-12）：账号 8 个 app 全 not_created、created_at 12-10/12-11；手动 `/start` 后 2-3 分钟逐个翻 running，
`magpie provider test vibex` 恢复 ✓ chat 4.3s。`/start` 是慢同步调用，重复调用回 409 `APP_LIFECYCLE_BUSY`（幂等）。

### 修复

- `ws-bridge.mjs` 新增 `wakeStoppedApps()`：对「created_at 早于 10 分钟仍 not_created」的停机容器主动 `/start`，
  fire-and-forget + 按账号单飞 + 90s 冷却 + 封顶 `MAX_PARALLEL_APPS`(5)，绝不阻塞探测请求；
  409/客户端超时视为已触发（服务端继续部署），真 412 信封回 `reason:auth` 接现成自愈。
- 全 not_created 分支区分新旧：旧容器 → 触发唤醒 + 文案「已停机，已自动触发启动，冷启动约 2-10 分钟」；
  新建冷启动 → 保持原「都在部署中」文案（createDefaultApp 已启动，不重复 /start）。
- 新增 `resetAppWake()` 供测试复位 globalThis 单飞/冷却记录。

### 验证

`tests/round21-wake-stopped-1321.test.mjs` 9 条（停机触发/冷却/新建不触发/409 幂等/412 auth/单飞/封顶 5/running 正常/空入参）；
全量 517/517 绿，`scripts/check.mjs` PASS（离线、35 模型、17 工具、4 登录）。

## 1.3.20 — 2026-12-12

**通用 HTTP 出口补响应体字节护栏（P2）。**

### 缺陷：`request()` 读响应体没有上限，200 + 狂灌 chunk 就能吃爆内存

`src/http.mjs` 的 reader 循环只有 `text += decoder.decode(part.value, { stream: true })`，
除超时/取消外没有任何累计字节闸；`response.text()` 分支同样无上限。这是登录验真、模型目录、
站点工具共用的出口，覆盖面比只给网关用的 `readCappedText` 大得多。

实测（Node v24.21.0，注入 fetchImpl）：

| 场景 | 旧版结果 |
|---|---|
| 1MB chunk / 1ms，`timeoutMs=1000` | `reason:"network"`，`Invalid string length`（超时前就被字符串上限打爆） |
| 256KB×40 = 10MB，`timeoutMs=2000` | `reason:"ok"`，`textLength: 10485760` |
| 256KB×60 = 15MB，`timeoutMs=1000` | `reason:"ok"`，`textLength: 15728640`（超时完全挡不住） |

### 修复

- `request()` 新增 `maxBytes`（默认 2 MiB；`0`/负数/非数一律回落 2 MiB，不允许变成「不限」）。
- 流式分支按 `part.value.byteLength` 累计，超限即 `reader.cancel()` 并中止；非流式分支按
  `Buffer.byteLength(raw, "utf8")` 判定。
- 超限返回 `{ ok:false, status:413, reason:"http", oversized:true, text:"", json:null, error }`，
  不再把半截响应交给 `JSON.parse`，也不会被当成 `ok`。

### 回归

新增 `tests/audit-round11-body-cap.test.mjs`（5 条）：流式超限收口 + cancel、未超限行为不变、
非流式分支受保护、默认值与 0/负数回落、源码静态锁。旧源跑该文件 4/5 红，新源 5/5 绿；
全量 `node --test` **503 → 508** 全绿。

## 1.3.19 — 2026-12-12

**upload 动作加两道闸；工厂不再丢宿主 input.directory。**

### 缺陷 1（P1）：`generate action=upload` 能把任意本机文件传到第三方 CDN

1.3.10 的实现在 `src/tools.mjs` 里只按扩展名猜 `fileType`，认不出就当
`image`，然后 `readFile` + `form.append("file", …)` 上传。于是
`filePath: ~/.config/magpie/plugin-auth.json` 会被当成图片发到 RunningHub
的 CDN —— 一次模型误调用即把账号凭据交给第三方；`.env`、`id_rsa`、浏览器
cookie 同理。

修复：新增 `src/upload-guard.mjs`，两道闸——
① 媒体扩展名白名单（image 8 种 / audio 6 种 / video 5 种 / zip），表外直接拒绝，
不再有「猜成 image」兜底；
② 凭据区黑名单（`MAGPIE_CONFIG_DIR`、`~/.config/magpie`、`~/.ssh`、`~/.aws`、
`~/.gnupg`、`~/.kube`、`%APPDATA%\magpie`、`%LOCALAPPDATA%\magpie`、Chrome/
Firefox 用户数据目录，以及 `plugin-auth.json`/`providers.json`/`id_*`/`.env`/
`.npmrc` 等文件名，任意层级 `.git`），黑名单优先于扩展名，`avatar.png`
藏在密钥目录里同样拒绝。

### 缺陷 2（P3）：`fileType` 可与扩展名不一致

声明 `fileType: "image"` 传 `.mp3` 会被上游按图片落库。现在要求声明值与
扩展名推断值一致，否则拒绝并提示省略该参数。

### 缺陷 3（P2）：`VibexPlugin(input)` 丢掉 `input.directory`

`index.mjs` 只转发 `options`，宿主放在 `input.directory` 的工作目录被丢，
工具侧相对 `filePath` 全部落到 `process.cwd()`（插件目录），上传/读文件
都找错地方。现在 `directory: options?.directory ?? input?.directory`。

### 测试

`tests/round21-upload-1319.test.mjs`（6 例）：凭据目录拦截、非媒体扩展名拦截、
`fileType` 不一致拦截、凭据文件零网络、合法图片可上传、相对路径按
`input.directory` 解析。变异验证：把 `index.mjs` 的目录转发改回旧写法，
R21-3 立刻红；恢复后全库 503/503 绿。
## 1.3.18 — 2026-12-12

**第十八轮全面自检版**：三路并行审计（免费通道/流式/WS、凭据/续期/装配/跨文件接缝、工具/模型目录）+ lead 集成复核，修掉 10 处真实缺陷（P2×7、P3×3），另加固 2 处测试（cost-shape 旧断言把编造 0 锁成预期；renew-131 秒界 flake）。497/497 单测绿（新增 round20-{models,free,cred,lead}-1318 共 48 条回归）×2 遍稳定 + check.mjs 离线通过（35/17/4）+ 全库零 FFFD。三路均以 HEAD `bc36b5a` 快照跑同一夹具红绿对照（models 13 红→30 绿；free 4 红→9 绿；cred 8 红→19 绿；lead 1 红→1 绿）。

- **修 P2：ws-bridge 缓存回写绕过 appsEpoch 作废，已删 app 复活**。fetchAppMetas 的 epoch 守卫只拦 appsMemo 回写；在途 GET 撞上 invalidateAppsCache 时旧快照仍被 codingChat 无条件写回 metaCache（5min）与 appPoolCache（60s）→ TTL 内并发请求再选中已删 app 白跑 APP_DELETING。现对 epoch 失配的 ok 快照打 stale 标记，四处共享缓存回写据标记跳过（本轮仍可用，自愈分支兜底）。
- **修 P2：免费通道 412 刷新重试被 upstreamErrored 闩锁跨轮吞掉**。首轮 WS error 帧置闩后永不复位，重试轮（新令牌、prompt 未发）不起 role 宽限 → 慢首包模型（15-85s）的 200 被拖到首个真实 delta 才提交，宿主探测假 ✗。现 onRetry 复位闩锁（新一轮自己的错误仍重新闩上）。
- **修 P2：模型倍率畸形值编造「0× 免费」**。toModelEntry 的 discountRate 旧版只挡 null/""，`Number([])/Number(false)/Number(" ")=0` 全有限 → rate:0；`Number([0.5])=0.5` 把畸形数组当有效倍率。现走 bizCodeOf 单一来源（fail-closed），真实 0/"0"/0.5 照报。
- **修 P2：cost 缺额/畸形编造 {input:0,output:0}**。pricing 存在但缺 input/output 金额（或金额为 []/false/" " 等畸形）时旧版 `Number(...) || 0` 编造 0 单价，宿主把「未报」读成「免费」。现逐侧 bizCodeOf 守卫，畸形侧省略、双侧皆缺整个 cost 省略；cost 仍为上游 CNY/1K 原样透传。
- **修 P2：local-import 毫秒 exp 诱饵抢第一**。`Number(claims.exp)*1000` 是 1.3.2 在 jwtExpiry 修掉的毫秒强转同类漏网——毫秒 exp 令牌 expiresAt=1.7e15 恒排第一，pickBrowserToken/续期自愈/一键导入兜底取错令牌后整条自愈报废。现走 auth.jwtExpiry 单一来源（秒级区间守卫）。
- **修 P2：保活 tick 会话令牌无条件优先，绕过 newerWebToken 择优**。startKeepalive 旧写法 `session.webToken || webToken` 让宿主记录里 24h 新令牌永远不被保活看到；会话停旧令牌+已消费 refresh 时每 30min 白打 412 空烧轮换。现直接用 currentCredential 择优结果（refreshToken 顺带 trim）。
- **修 P2：usage/store userId 未 trim 致指纹漂移认领失效**。宿主记录 userId 带空白（accounts import/GUI 编辑）时 sameUser 比对失配 → usage 拿过期记录令牌探针 401 → 粘性 signIn:expired 红卡。现 usage.metadata 读取与 store.accountSession 入参两处 trim（四读取器全对齐）。
- **修 P3：SSE CR-only 行尾不认**。arm 正则只认 `\n` 分隔的 data: 行（CR-only 健康流被空闲看门狗误杀）；tail 边界忽略 `\r`（CR-only 流 EOF 的 DONE 整行锚定失配 → 正常完成误报 truncated）。现行首锚定与 tail 边界均扩 `\r`；1.3.17 DONE 锚定与 CRLF/回显守卫不动。
- **修 P3：serverRefresh 回包令牌未 trim**。带 padding 的 access_token 过不了收养闸（isJwt/jwtSubject 对空白必失败）→ 续期静默失败返回旧令牌；padding refresh_token 落盘污染。现源头 trim（先 trim 再空守卫）。
- **修 P3：llm.freshWebToken scoped 会话令牌未 trim（1.3.17 plugin.refresh 同型孪生位）**。并发腿写入带空白新令牌后，412 自愈拿它当 candidate → Bearer 头含空格被严格上游 401 → 自愈返 null、浏览器兜底永不被尝试；宽松上游还会落盘污染。现 trim 后比较/返回/落盘，userId 比较两侧同 trim。
- **测试加固**：cost-shape 第 3 条旧断言（畸形 pricing 仍产出有限 cost）实为锁住编造 0 的缺陷行为，改按契约 6 断言省略；renew-131 单飞条目的 refreshToken 断言改为捕获 fetchImpl 实际铸出的字面量（消除秒界 1 秒 exp flake）。
- **记录不改（接受项）**：http.mjs PASS（POST 不重试/429 透传/超时 cancel 逐行核对）；json-cache（深拷贝/坏文件永不命中/tmp+rename 原子）；renew 单飞+60s 复用+三闸；local-import hostRank/新鲜度合并；usage buildWindows/toWhen；plugin withExpires 6h 保守估计（文档化设计）；serverRefresh.expireIn 裸 Number（无 src 消费方）；methods 并发接受项未重翻。

## 1.3.17 — 2026-12-12

**第十七轮全面自检版**：三路并行审计（传输流式与免费通道 / 凭据登录续期与装配层 / 工具与写路径）+ lead 主线程全读 tools.mjs（1999 行）与横切契约核查，修掉 5 处真实缺陷（P2×3、P3×2）另修 1 处注释笔误。450/450 单测绿（新增 `tests/round19-{stream,cred}-1317.test.mjs` 共 24 条回归：stream 5 / cred 19）+ `scripts/check.mjs` 离线通过（35 静态模型 / 17 工具 / 4 登录方式）+ 全库零 FFFD。两路均以 HEAD `69df991` 快照跑同一夹具取修前红/修后绿对照（stream 4 红→5 绿；cred 8 红→19 绿，lead 独立复核 usage 回退 7 红→19 绿）。工具面本轮无功能缺陷。

- **修 P2：SSE DONE 块尾 `$` 锚定误判终止符，吞掉后续正文**。`wrapGatewaySseIdle` 的 DONE 正则旧版允许文本末尾（`$`）作行尾锚——块边界不是行边界，`data: [DONE]` 恰好落在块尾而后续块还有正文时被误判终止 → 提前 cancel、半截答案静默记 200。现块内只认真实换行锚（`[\r\n]`），无换行的完整 DONE 行只在真正 EOF 时经 tail 缓冲承认（`/^data:[ \t]*\[DONE\][ \t]*$/`）。修前探针输出仅 `data: [DONE]`、AFTER-PREFIX 丢失 → 修后正文完整。
- **修 P2：WS Blob 帧异步解码乱序，真输出被边界守卫丢弃**。`runOnce.attachHandlers` 旧版各 Blob 独立 `.text()` 竞速，慢的 `message_start` 可晚于后续 delta/result 落地，真输出被「未开始」边界守卫丢弃（表现为空回答）。现帧处理入顺序队列（`frameQueue` 串行），onerror/onclose 同队保序（close 的真因须在所有 message 之后落地）；单帧异常不毒化队列。修前探针 `text=''` → 修后 `ordered-output`。
- **修 P2：`usage.buildWindows` reported() 裸 Number 强转编造读数**。`Number([])=0`、`Number(false)=0`、`Number(" ")=0` 全有限 → 畸形 `tokens_weighted`/`balancePoint`/`cost_yuan` 被当「厂商报了 0」→ 编造 `used=0 / balance=0 / display "0 point" / aside ≈¥0.00`（契约6）。1.3.16 已修成功码但 reported() 漏修（同族残留）。现走 `bizCodeOf` 单一来源，畸形值全部省略；真实 `0`/`"0"`/`0.5` 仍照报。cost_yuan aside 同守。修前 7 条红 → 修后全绿。
- **修 P3：半行断流时 error 帧拼进残行，截断信号丢失**。idle/cancel/truncated 三注入点旧版直接 enqueue `data: {...}`——上游残留半条 data 行时拼成坏 JSON、残留半条注释行时把 error 帧整段吞成注释，下游解析器看不见截断/超时/取消信号。现统一 `injectError` 前置 `\n\n` 终结残行（对已在帧边界的流无害，空事件被忽略）。修前 `lineAnchoredErrorFrame=false`（两例）→ 修后 `true`。
- **修 P3：`plugin.refresh` 读分会话令牌未 trim（四读取器同源最后一处）**。`scoped = str(session.webToken)` 不 trim——分会话令牌带前后空白时 candidate 原样进 `verifyWebToken`（Bearer 头含空格被严格上游 401，有效新令牌被丢），且写回宿主记录污染、`jwtExpiry` 解不出 exp → `withExpires` 回落 6h 假到期。现补 `.trim()`，与 store/llm/usage 及 llm.freshWebToken 范式对齐。修前探针 `Bearer   <JWT>  ` → result undefined → 修后 `Bearer <JWT>`、真实到期回写。
- **注释修复**：tools.mjs:269「1.3.7502/503/504」笔误修为「1.3.7：502/503/504」。
- **记录不改（接受项）**：工具面 1999 行全读无功能缺陷（gallery 读工具失败分支不带 authRejected 不影响自愈——读工具重试门只认 reason:"auth"）；methods seedingTasks/autoChatKey/successOf 并发逐路径推演无可实证竞态；store currentCredential 未 cleanApi 属防御纵深（所有写入方已守卫）；usage userId 指纹漂移候选被探针证伪（credentialFingerprint 内部已 trim）。

## 1.3.16 — 2026-12-12

**第十六轮全面自检版**：三路并行审计（传输流式与免费通道 / 站点客户端与工具面 / 凭据存储与装配层）+ lead 主线程复核装配层（plugin/methods/models/vibex/rh-key/json-cache/context/index）与同族残留收口，修掉 17 处真实缺陷（凭据 7 / 工具 4 / lead 6）。426/426 单测绿（新增 `tests/round18-{cred,tools,stream,lead}-1316.test.mjs` 共 85 条回归：cred 44 / tools 6 / stream 19 / lead 16）+ `scripts/check.mjs` 离线通过（35 静态模型 / 17 工具 / 4 登录方式）+ 全库零 FFFD。stream 路逐契约 19 探针全绿判定 PASS 无缺陷；cred 路与 lead 路均以 HEAD 快照跑同一夹具取修前红/修后绿对照（rh-key 修前 16 中 7 红 → 修后 16 绿；local-import 修前误导入错账号 → 修后正确账号）。

- **修（凭据 P1）：`renew.isAuthReject` 裸 `Number(code)` 把畸形码判终局 auth，健康账号被标死**。`{code:[403]}`/`[412]` 经 `Number([403])=403` 强转成鉴权码 → `reason:"auth"` → `failInfo.reason="auth"` → `plugin.refresh` 抛 `signIn:"expired"` 把健康账号标死（sticky）。与 1.3.14 `numericCode` 守卫漂移。现走共享 `bizCodeOf`（fail-closed），畸形码归 `http`。实测修前 `array403/array412 → reason:"auth"` → 修后 `"http"`。
- **修（凭据 P2）：`renew.serverRefresh` 成功闸 fail-open 收养畸形信封的 access**。`Number(json.code)!==0` 让 `{code:[0]}`/`{code:" "}` 强转成 0 → 当成续期成功并收养其 `access_token`。现 `bizCodeOf(json.code)!==0`，畸形码不认成功；缺码仍不算成功（语义保留）。实测修前 `code=[0]/" " → ok:true hasAccess:true` → 修后 `ok:false`。
- **修（凭据 P2）：`usage.fetchPointSummary` 同型 fail-open 画出假额度窗**。`{code:[0],data:{balancePoint:4242}}` 旧版画出 `balance:4242` 的伪造额度窗。现 `bizCodeOf` 守卫，畸形信封时 points 窗缺席、Lite 窗不受影响。
- **修（凭据 P2）：`auth.fetchUserProfile` 同型 fail-open 返回伪造 profile**。`[0]`/`" "`/`false` 三种畸形码旧版全返回 profile。现 `bizCodeOf` 守卫全部返回 null；`code:0` 仍正常返回。
- **修（凭据 P2）：`local-import` host 强度合并只补空 host，rank1(vibex) 永不升级 rank2(www)**。旧守卫 `(hit.host && !existing.host)` 让 vibex 域令牌永不升级到 www 域，文档承诺的「www 优先」排序失效，`pickBrowserToken()` 导入错账号。现按 `hostRank` 比较、只升不降。实测修前 `first=222222`（错账号）→ 修后 `first=111111`（真账号），mtime 取新不回退与 weak 单调性保留。
- **修（凭据 P2）：`renew`/`auth` 收养闸把畸形 sub 当身份**。`str(false)="false"`、`str({})="[object Object]"` 都是 truthy，绕过「无 sub 不可归属」的收养闸，把 `userId:"[object Object]"` 写进真账号 111111 的分会话（归属闸失效 + 不同畸形令牌碰撞同一 userId）。现共享 `subjectOf`/`jwtSubject` 只认 string/number，`tenantOf` 复用 `jwtSubject` 单一来源。实测修前 `adopted=true`×3 → 修后 `adopted=false`×3、`userId=undefined`，已轮换 refresh 仍保留（链完整）。
- **修（凭据 P3）：`usage` metaWeb 未 trim，空格令牌绕过未登录早退**。`vibexToken:"   "` truthy 绕过空守卫，plan 报 VibeX 且白打 2 次上游（与 store/llm 已 trim 口径漂移）。现补 `.trim()`，修后 `plan:"RunningHub API Key" windows:0 upstreamCalls:0`。
- **修（工具 P2）：`activities` gallery 共享腿 auth 丢 `authRejected`**。`galleryItems` 的 `!ok` 分支重建对象丢掉 `result.authRejected`，作品流腿 auth 时 `fail(loaded)` 因缺标记无法自愈（stats/revenue/surface 腿都有，唯 gallery 腿漂移）。现透传 `authRejected:true`。
- **修（工具 P2）：`activities` gallery 自备令牌重发腿同样丢 `authRejected`**。跨账号共享 inflight 为 auth 时加入方用自己 token 重发，`own.gallery()` 的 auth 结果同样须带标记，否则契约「多腿任一 auth 即整条 fail」仍不成立。现透传。
- **修（工具 P3）：`app_detail` checkpoints 非数组静默空表**。`data.checkpoints` 为对象/字符串时旧版静默 `[]`、`checkpointTotal:0` 无 degraded/errors（R15-G 只修了 code_models/apps/favorites/comments，漏此读取器）。现 `!Array.isArray` 进 errors[] 触发 degraded；真数组空集不误标。
- **修（工具 P3）：`app_source` entries 非数组静默空表**。旧只判 `entries===undefined`，`entries:{}` 被当空表且无 degraded。现改 `!Array.isArray(entries)`，与其余读取器同源。
- **修（lead P2）：`rh-key` 五处裸 `Number(code)` fail-open（同族残留收口）**。`apiKeyStatus`/`authTagged`/`createConsumerKey`/`resetOpenapiKey` 用 `Number(json.code)` 判成功/exists/auth，`Number([0])/" "/false=0` 把畸形信封当成功收养 key、`[412]` 误判 auth。现全部走 `bizCodeOf`（fail-closed）。实测修前 16 条 lead 回归中 7 红 → 修后 16 绿。
- **修（lead P2）：`llm` 网关错误信封 `bizCode` 裸 `Number(json.code)`**。`normalizeGatewayResponse` 的 200 业务信封判定用 `Number(json.code)`，畸形码强转。现走 `bizCodeOf`，与 rh-key/renew/usage/vibex.call 全库同源。
- **修（lead P2）：`methods`/`plugin`/`llm` 三处 JWT sub 身份闸裸 `str(decodeJwt(...)?.sub ?? "")`**。与 cred 路同族——畸形 sub（`{}`/`false`）经 `str()` 变 truthy 冒充身份。现三处一律 `jwtSubject()`（只认 string/number），并移除不再使用的 `decodeJwt` import。
- **修（lead P3）：`plugin.refresh` metaWeb 未 trim**。`metadata.vibexToken` 未 trim 时空格令牌绕过空守卫，`newerWebToken` 拿带空格 JWT 解 exp 必失败、`verifyWebToken` 发无效请求（四读取器口径漂移的最后一处）。现补 `.trim()`，四读取器（store/llm/usage/plugin）全部对齐。
- **记录不改（接受项）**：stream 路逐契约 19 探针全绿，1.3.15 已修的 request stopped 竞速 / DONE 残帧 / 交回后 abort / reasoning-only 保持；`ws-bridge.accountKeyOf` 的 `decodeJwt(...)?.sub` 用于哈希指纹（非收养身份），保留。

## 1.3.15 — 2026-12-12

**第十五轮全面自检版**：三路并行审计（传输流式与免费通道 / 站点客户端与工具面 / 凭据存储与装配层）+ lead 全量复核，修掉 16 处真实缺陷（P1×1、P2×9、P3×6），并纠正 1.3.14 条目里三处虚报（详见其勘误块）。341/341 单测绿（新增 `tests/round17-{cred,tools,stream}-1315.test.mjs` 共 30 条回归：cred 8 / tools 15 / stream 7）+ `scripts/check.mjs` 离线通过（35 静态模型 / 17 工具 / 4 登录方式）+ 全库零 FFFD。三路均以 HEAD 快照跑同一测试文件取修前红/修后绿对照。

- **修 P1：`http.request` 吞 signal 时头/体两阶段永久挂死**。`request()` 旧版只靠 `AbortController` 取消传输，宿主或桩传输吞掉 signal 时 fetch 头阶段与响应体阶段都不收口。现加独立 `stopped` Promise 竞速（signal abort + 独立 deadline timer），迟到 fetch 的 body 主动 cancel、reader 读失败优先 reader.cancel；`stopped.catch(()=>{})` 观察落败拒绝，杜绝 unhandledRejection。POST 仍单发零重试。实测修前 3 条超时桩 1000ms 挂死 → 修后 7/7 绿。
- **修 P2：续期写盘失败丢掉已轮换的一次性 refresh_token（续期链断）**。`persistRotatedRefresh` 旧版仅在该账号 recent 槽已存在时浅更新，首次写盘失败时服务端已消费旧 seed 滚出的新 refresh 直接蒸发，下次必 412。现失败即无条件建 unsaved 槽并记归属 userId，`ensureFreshWeb`/`seedRefreshToken` 的 seed 优先取该槽（scope 槽隔离 + userId 归属校验 + 48h TTL + 畸形 at 拒绝），成功重存后清 unsaved；无作用域不建槽防跨账号串号。
- **修 P2：`publish` slugCheck 鉴权失败吞成 ok:true 断自愈链**。slugCheck 回 412/401 时旧版把错误塞进 `slugCheck:{error}` 仍报 ok:true（refreshCalled:false），包装层永不刷新重跑。现 slugCheck `reason:"auth"` 直接 `fail()` 触发刷新重跑；非鉴权失败计入 degraded/errors 而非静默。
- **修 P2：`app_create`/`remix` 空 app_id 假成功 + 嵌套 data 不解包**。POST 成功信封 `code:0 data:{}` 旧版报 `ok:true appId:""`，模型拿空 id 继续或重提 POST（重复占免费配额）；嵌套 `data.data.app` 工具层不解包（免费通道解）。现 `createdAppOf` 四级解包（app/data.app/data.data/顶层）+ `APP_ID_RE` 闸，缺有效 id 一律 `ok:false + ambiguous` 并提示先核对再重提。
- **修 P2：`account`/`api_key` 直连默认超时穿 `ctx.budgetMs`**。account 四腿吃满 30s、api_key 三动作吃满 15s/20s 默认，与 publish/generate 预算口径不一。现按剩余预算钳制。实测修前 budgetMs=2000 墙钟 4001ms（account）/4004ms（api_key）→ 修后均 ~2s。
- **修 P2：`stats` creator-profile 腿 auth 被吞**。旧版只看 revenue 腿，profile 回 412 时 ok:true degraded、不刷新。现任一腿 auth 即 `ok:false reason:auth + authRejected`。
- **修 P2：`activities` 作品流腿 auth 被吞**。旧版只查 announcements active/surface，gallery 回 412 时 ok:true degraded、不刷新。现作品流腿 auth 同样整条 fail。
- **修 P2：网关 SSE 同块 DONE 后残帧透传下游**。旧版先 `enqueue` 整块再识别 DONE，终止符后面的杂帧（上游复用连接/垃圾）已交给下游解析器。现按 `doneMatch.index` 截到终止符行尾（含 tail 坐标换算），残帧不再下发。
- **修 P2：网关 SSE 响应交回后客户端 abort 不停上游**。gatewayFetch 拿到响应头即摘监听，流式读取期间客户端取消只停下游、上游继续生成计费。现新增 signal 监听 → 注入 `vibex_gateway_cancelled` 帧 + close + reader.cancel（idle/cancel/finally 全路径摘监听，鸭子 signal 可选调用）。
- **修 P3：思考型完成体被误判 502 empty_content**。`content` 空、无 tool_calls 但带 `reasoning_content`/`reasoning` 的完成体（思考模型 max_tokens 被 reasoning 吃掉是常态）旧版报空内容失败。现 reasoning 视为真实产出，JSON→SSE 折叠补 reasoning_content 帧。
- **修 P3：本地导入 dedup 丢强证据 + mtime 回退 + weak 降级**。同 token 强证据升级旧版把 mtime 回退成旧文件、file/browser/profile 来源错配、弱证据可降级强记录。现强度与新鲜度独立合并：mtime 取新不回退、来源与 mtime 同源同步、weak 只升不降。
- **修 P3：读取器集合非数组（对象形状）静默空表**。`providers:{}`/`apps:{}`/favorites/comments 的 items 为对象时旧版只判 undefined，报 ok:true total:0 无 degraded。现一律标 degraded + errors；真实空数组不误标。
- **修 P3：`delete` 兜底探针 1s 地板穿剩余预算**。`Math.max(1_000, …)` 在剩余预算 <1s/为负时仍打一次 deletion-status。现预算不足跳过探针、明示 `deletionProbeSkipped` 并保留 ambiguous；预算充足时 DONE/BUSY 兜底照旧。
- **修 P3：`comments post`/`app delete` confirm 门缺 `needConfirm:true`**。其余写工具（api_key reset/capabilities set/rollback）都有，口径不齐让模型无法用统一字段识别「需确认」。现补齐机器可读标记。
- **注释损伤修复**：`store.mjs`/`usage.mjs`/`llm.mjs` 四处历史 U+FFFD 造成的重复语句按上下文修复（跨账号泄漏描述、按错误体分类、truthy、DONE 锚定注释）；全库零 FFFD。
- **记录不改（接受项，stream 审计留档）**：gateway SSE 空闲看门狗只认 `data:` 行（keepalive/comment 不续期，与技能 C4 一致）；ws-bridge busy 硬定时器（5403ms 属并行负载时序，探针未稳定复现慢启动误杀，源码未放宽）；ws-bridge `appsEpoch` >64 账号全在途时短暂超容；`releaseFreeGate` gate 不存在时静默（TTL/成功删除兜底）。

## 1.3.14 — 2026-12-12

**第十四轮全面自检版**：三路并行审计（写路径与生成链 / 凭据登录续期存储 / 网关装载与模型声明）+ lead 全量自审，修掉 17 处真实缺陷（P1×1、P2×5、P3×11）。311/311 单测绿（新增 `tests/round16-fixes-1314.test.mjs` 7 条回归）+ `scripts/check.mjs` 离线通过（35 静态模型 / 17 工具 / 4 登录方式）+ 全库零 FFFD。

> 勘误（1.3.15 复核）：本条目早先版本曾把「app_create/remix 形状守卫」「publish slugCheck degraded/auth」列入已修，但 commit `2918729` 实际未落地这两处（编辑未命中真实代码结构）；delete 兜底探针虽改按 `ctx.budgetMs` 计剩余，`min 1s` 地板在预算耗尽时仍穿透。这三项连同续期写盘失败兜底、本地导入 mtime 回退，统一在 **1.3.15** 补全并加回归。本条目计数已据实修正为 17。

- **修 P1：空凭据具名账号认领全局会话文件里的他人令牌（跨账号泄漏）**。具名账号记录存在但凭据全空时 `credentialFingerprint` 返回 `""`，`accountSession` 走 `fp=""` 分支直读全局 `vibex-session.json`，绕过全部归属闸把他人令牌/身份缝进该账号（A 的工具静默烧 B 额度）。现空凭据且无 userId 时直接返回、绝不借全局会话；无账号库的全局兜底分支不受影响。
- **修 P2：模型附件判据漏 pdf（1.3.13 回归）**。`hostModalities` 把 `file/document` 归一成 `pdf` 后，`boolBits` attachment 判据仍按原词检查，纯 PDF 模型 `attachment:false` 被静默关闭附件能力。现补 `pdf` 词，与模态归一同源。
- **修 P2：SSE DONE 子串误判吞流**。正文回显字面 `data:[DONE]` 被旧正则 `/data:\s*\[DONE\]/u` 当终止符，提前 cancel、静默半截答案记 200。现整行锚定 `(?:^|[\r\n])data:[ \t]*\[DONE][ \t]*(?:[\r\n]|$)`，紧凑/Tab/CRLF/无尾换行/跨块半行五形态回归全过，回显不误杀。
- **修 P2：计费通道业务码畸形信封 fail-open（O1 漂移）**。`openApiBizError` 用 `Number(code)` 判 0/200，`Number([])/Number(false)/Number(" ")=0` 把畸形信封当成功（generate submit/query 假成功）。现与 `vibex.call` 同源 numericCode 守卫，畸形码 fail-closed；`switchCodingModel` 同型对齐。
- **修 P2：收养闸拒收时已轮换的一次性 refresh_token 被丢弃**。服务端续期成功即消费旧 seed、滚出新 refresh；若新 access 被收养闸拒（回显/exp 倒退/sub 缺失），新 refresh 旧版不落盘 → 续期链断、下次必 412。现拒收路径浅合并只写 `refreshToken`（不收养 access/他人 sub），链可自愈。
- **修 P2：duck-signal 防御家族全量收口**。`tools.raceSignal` / `usage.raceCancel` / `llm:249` 清理非可选 `removeEventListener` → 缺 remove 的包装对象清理时抛、Promise 永不 settle（工具/额度卡挂死）；`ws-bridge.runOnce` 复用与新建两路径、`usage.raceCancel` 无 typeof 守卫的 `addEventListener` 同步抛（整轮免费对话崩成 internal）。现统一 typeof 守卫 + 可选链，鸭子 signal 只当「不可取消」。
- **修 P3：四读取器 metadata vs 顶层 key 择优（O1 同源）**。`metadata.vibexToken` 无条件压过更新的顶层 key，外部部分写（import/GUI 只改 key）让旧 metadata 停旧 → 静默 412。store/llm/plugin/usage 四处一律两枚皆 web 时取 `newerWebToken`。
- **修 P3：200 业务失败产出 `reason:"ok"` 矛盾对象**。renew/rh-key 在 `result.reason="ok"` 时拼进失败对象，诊断失真。现对齐 authTagged：非 ok 传输真因才用，否则归 `http`。
- **修 P3：decodeJwtShape 接受数组载荷 / tenantOf 畸形 sub 碰撞**。数组载荷被当 claims 占 web 槽；`sub:false→"false"`、`sub:{...}→"[object Object]"` 让不同畸形令牌折叠同一租户串。现数组拒收；sub 只认 string/number，判不了回落令牌哈希。
- **修 P3：isVibexAuthFailure 对畸形 code 强转**。`Number([412])=412` 误判 auth，与 call() 不同源。现与 numericCode 同守卫，数组等畸形值不再强转。
- **修 P3：网关错误信封字符串 error 被吞成 200 透传**。`{"error":"字符串"}` 旧版只认 object → 假成功。现非空字符串 error 归一为 502 业务失败。
- **修 P3：429 一律追加余额文案**。纯限流 429 被贴「余额不足」，宿主当不重试的余额耗尽跳过 failover。现仅命中 insufficient/quota/余额/额度 时追加。
- **修 P3：usage 部分失败缓存粒度**。lite 腿失败而 points 回空 `data:{}`（truthy）时整份按 60s 成功缓存，瞬态失败 60s 内额度窗空白。现按实报腿数分级：双腿 60s / 单腿 30s / 全失败 5s。
- **修 P3：serverRefresh shape 分支覆盖首域证据**。1.3.8 只守了 failure 分支，次域 shape 失败仍覆盖首域 500 真因。现 shape 分支同加 `!last.host && !last.json` 守卫。
- **修 P3：本地导入 dedup 丢强证据 → 多账号排序选错**。同 token 先以裸 JWT weak 出现后，旧文件的 host+key 强证据被 skip，一键导入可能导入错账号。现遇强证据升级已有 weak 记录。
- **修 P3：delete 兜底探针预算写死 45s 穿 ctx.budgetMs**。客户端钳制后删除兜底仍按硬编码 45s 计剩余，预算 6s 时总耗时穿到 14s。现按 `ctx.budgetMs` 计剩余，与 publish/generate 口径一致。
- **修 P3：vibex.call HTTP 层 auth 分支丢 Retry-After**。429/401 带 Retry-After 时 HTTP auth 分支不透传，工具层拿不到退避依据。现与其余三分支同源透传。

## 1.3.13 — 2026-12-11

**第十三轮全面自检版**：三路并行审计（流式/生成通道 / 站点客户端与只读工具 / 装配层与契约面与模型声明）+ lead 自审，修掉 20 处真实缺陷。304/304 单测绿（新增 `tests/round15-fixes-1313.test.mjs` 23 条回归，round14 模态断言同步收紧到宿主词表）+ `scripts/check.mjs` 离线通过（35 静态模型 / 17 工具 / 4 登录方式）+ 全库零 FFFD。

- **修 P2：duck-signal 防御缺口挂死/同步抛（ws-bridge fetchAppMetas）**。只带 `addEventListener` 不带 `removeEventListener` 的鸭子 signal 让 settle 清理抛 TypeError → 单飞 Promise 永久挂死（所有调用方卡到宿主 55s）；只有 `aborted` 字段的对象直接同步抛。现清理全可选链 + typeof 守卫，超时/中止一律走 settle 即时拆定时器/监听器。
- **修 P2：appsEpoch 淘汰挤掉在途账号 → 作废后旧快照复活**。>64 账号压力下 capMap 按插入序淘汰，可把正在途账号的 epoch 键挤出；随后 invalidate 重建 undefined，旧任务写回 `undefined===undefined` 通过 → 刚作废的旧快照写回 memo。现淘汰跳过 appsInflight 在途键（全在途则不淘汰），写回严格比对捕获的 epoch。
- **修 P2：站点客户端吞掉 aborted 真因**。call() 错误文案保留名单只有 network/timeout，aborted 被压成「HTTP 0」误导模型。现保留 aborted（「已取消」如实透出）。
- **修 P2：200 鉴权信封跨路径口径漂移（O1）**。verifyWebToken 认 `detail.code 412 / msg TOKEN_*`，站点 call() 只认顶层 code → 同一失效令牌验真说 auth、工具说 ok。现 call() 成功分支同源跑 isVibexAuthFailure，authRejected:true 可自愈。
- **修 P2：畸形信封 code 强转假成功**。`Number([])/Number("")/Number(false)` 都得 0 → code:[]/""/false 被当成功。现只认数字或可解析非空白数字串的 0/200，其余 fail-closed。
- **修 P2：gallery 跨账号单飞继承 auth 失败**。过期账号 A 创建共享任务，有效账号 B 加入后继承 A 的 auth 失败 → 无谓刷新轮换 refresh_token + 持续失败。现 inflight 记 owner 令牌，加入方遇 auth 且 owner 不同则用自己客户端重发。
- **修 P3：busy 重发后沉默无硬收口**。enterBusy 只排 2.5s 重发，重发后上游再沉默要拖到空闲看门狗（默认 60s）。现 busy 上限硬定时器：到点仍无 framing/delta 即 reason:busy；framing 到达即拆。
- **修 P3：busy 后沉默超时一律记 90s 冷却**。从未吐 delta 的超时本质是回合锁排队，90s 过度惩罚。现 silentBusy（timeout 且 busySince>0 且无 delta）记 20s busy 冷却。
- **修 P3：flatten 第二遍兜底再丢历史不计数**。truncatedChars 欠计、提示头文案与元数据不一致。现累加二次丢弃并按总数重建提示头；room<=0 分支计入提示头外正文长度。恒等式扫描 6 档 system 长度全过。
- **修 P3：免费通道 result 帧计费字段丢弃**。charged_points/billing_status 上游若报则原样透传（未报一律省略，绝不编造；num(undefined)=0 不能当「未报」判据），llm.mjs 流式/非流式出口挂 vibex 命名空间（仅有值时出现）。
- **修 P3：SSE 紧凑 `data:[DONE]` 误报截断**。DONE 正则要求冒号后空格，紧凑写法被当未知行 → vibex_gateway_truncated。现 `/data:\s*\[DONE\]/u`。
- **修 P3：200 信封藏 code 401 缺 kept**。bizFail 分支 401 不带 X-Magpie-Sign-In:kept，纯 key 账号被宿主标死。现与 HTTP 401 同口径恒带 kept。
- **修 P3：app_source 上游 truncated:true 被吞**。部分源码树被当完整树，模型断言「文件不存在」。现透出 truncated:true + 不完整提示；entries 键缺失标 degraded；size 未报省略不填 0。
- **修 P3：code_models/apps/comments 未报字段编造**。quotaMultiplier/sortOrder 未报填 1/0、comments total 用本页条数兜底、providers/apps 键缺失当空。现 optNum 条件省略 + totalNote + degraded 标注。
- **修 P3：account/activities 取消与 auth 口径**。account 四腿任一 auth 即 expired 自愈（旧版只查 wallet 腿）；account/activities 取消统一 ok:false cancelled（旧版 ok:true degraded 或漏判）。
- **修 P3：start/remix 成功后不作废 apps 缓存**。对齐 create/delete：invalidateAppsCache(webToken) 清 memo+池；publishStatics 写入后 capMap 封顶。
- **修 P3：tenantOf 按整枚令牌哈希 → 轮换漂移**。令牌按 epoch 轮换，同账号每次轮换换租户 id 污染埋点。现优先 JWT sub 派生，无 sub 回落令牌哈希。
- **修 P3：clientFor 不消费剩余预算**。刷新后重跑只把 budgetMs 传给 execute，站点客户端一律默认 30s → 慢请求可超宿主 55s 墙钟。现 timeoutMs=max(1000,min(30000,剩余预算))。
- **修 P3：契约面模态数组漏上游词汇**。静态表/动态条目原样透传 file/document（宿主词表只有 text/image/audio/video/pdf），目录降级态 glm-5.4 与 doubao-seed 系 5 模型 PDF 输入不按词表表态。现归一 file/document→pdf（布尔位不变），docs/MODELS.md 明示 cost 为 CNY/1K 原样透传仅供展示。
- **记录不改（接受项）**：activities auth 自愈等待最慢腿（有界 <55s，可选优化）；cost 单位宿主语义待核实（已文档化，不擅自 ×1000）。

## 1.3.12 — 2026-12-11

**第十二轮全面自检版**：三路并行审计（传输层 / 工具层 / 凭据登录续期层）+ 真实目录数据核对，修掉 14 处真实缺陷。281/281 单测绿（新增 `tests/round14-fixes-1312.test.mjs` 14 条回归，round13 缓存判据测试同步收紧）+ `scripts/check.mjs` 离线通过（新增工具 schema 静态闸）+ 全库零 FFFD。

- **修 P1：并发 401 自愈互踩抹掉新 key（llm.mjs）**。1.3.11 的吊销自愈在声明并发 2 下可复现：晚到的 401 无条件清缓存/会话，把刚重建好的唯一完整新 key 抹掉，此后 create 撞 301 只回掩码 → 账号永久卡死只能破坏性 reset。现 compare-and-clear：清之前先看缓存/会话是否已是别人重建的新 key（有则直接用它重发）；只清「等于本请求死 key」的值；宣判 revoked 前再查一次并发写回。实测：修前 `{A:200,B:401,C:401,creates:3}` → 修后 `{A:200,B:200,C:200,creates:2}`。
- **修 P2：纯 API Key 账号 401 缺 kept**。无 webToken 的账号不进自愈分支，旧版裸 401 被宿主标 `signIn:expired` 短路后续请求，reset 指引只出现一次。现 `mapGatewayError` 的 401 恒带 `X-Magpie-Sign-In: kept`（与 web 账号同口径），账号保留、指引可达。
- **修 P2：rate 读错层级**。真实目录 29/30 模型的折扣率在 `pricing.discountRate`，旧版只读顶层 `discountRate` → 全网关模型 rate 缺失。现 pricing 优先、顶层兜底；`null`/空串不编造。
- **修 P2：权威 input_modalities 三层同源**。glm-5.4 的 `file` 模态旧版在拍平时丢失 → document 标志 false → PDF 附件被静默关掉。现 `toModelEntry` 先从权威模态数组派生全部扁平标志（file/pdf→document），`modelEntries`/静态表优先透传权威数组（实测三层 `input.pdf:true`、`attachment:true`）。
- **修 P2：apps 单飞继承首调用方 signal/预算**。共享 GET 任务旧版带第一个调用方的 signal 与超时：A 取消 → 未取消的 B 也拿 aborted；A 预算 30ms → B 的 5s 预算同样 30ms 超时。现共享任务不带任何调用方 signal（30s 共享上限），每个调用方独立 race 自己的预算/取消。
- **修 P2：price-preview 形状守卫**。200 但缺任何价格信息旧版报 ok:true（假成功）；业务错分支漏 note/action/endpoint；未报字段被写死（currency:"CNY"、freeLimit:false）。现缺价如实 ok:false + note；业务错带全上下文；未报字段一律省略。
- **修 P3：invalidate 后 memo 复活**。在途 GET 的写回可把刚作废的旧快照写回 memo。现 epoch 计数守卫写回；`invalidateAppsCache` 连 metaCache 一起清；APP_DELETING 走同一作废路径；`app_action delete` / `app_create` 成功后主动作废 apps 缓存。
- **修 P3：截断提示头被腰斩**。system 长度落在 59894–59923 窄窗口时第二遍兜底把「已丢弃最早的 N 字符」提示头切成残片（30 个长度全复现）。现提示头按原子处理：要么完整保留要么整个丢弃，绝不留残片。
- **修 P3：generate query 超时语义**。查询超时旧版与任务失败同形，模型易当永久失败重新 submit。现 `timed_out:true` + 「稍后用同一 taskId 再 query（不要重新 submit）」指引；业务错分支补 taskId。
- **修 P3：SSO 轮询 sleep 未夹 deadline**。最后一轮可在 deadline-ε 开始再睡 8s（实际 ~188s 才返回，文案称 3 分钟），末段 sleep 期间写入的令牌永不被扫到。现 sleep 夹到剩余预算 + 退出前补扫一次。
- **修 P3：FILE_SCAN_CACHE 判据与淘汰**。失效判据收紧为 mtime+size+ctime+ino（对齐本仓库 json-cache.sameFile，NTFS 同毫秒等长覆盖不再误复用）；满 512 时按插入序淘汰最旧一条而非全清（多浏览器×多 profile 机器 memo 不再 thrashing）。
- **修 P3：seedRefreshToken 双消费**。登录回调铸 seed 与请求/保活续期同时在途时同一枚一次性 refresh_token 被轮换两次（败者 412）。现与 ensureFreshWeb 共用同一把按账号单飞锁（同 taskKey 公式）。
- **修 P3：degraded 空集标注**。目录拉取失败时按新能力位（vision/video/document/webSearch/structuredOutputs/contextCache/reasoning）过滤得到的空集，warning 明确「这些位均为未知、按 false 处理，空集不代表真实无支持」。
- **清理**：删除死代码 `conservativeTable`（无调用方）；store.mjs 注释漂移修正（缓存实为 2s/2s，非 30s/5s）。
- **check.mjs 新增工具 schema 静态闸**：顶层 args 必须 `additionalProperties:false`；嵌套对象 schema 必须显式声明 additionalProperties；enum 必须非空字符串数组。防「schema 与 execute 漂移」类缺陷复发。

## 1.3.11 — 2026-12-11

**第十一轮「能力位 + 效率 + 自愈」版**：三路并行审计（能力位契约 / 效率热路径 / 凭据自愈）重过 1.3.10，修掉 12 处真实缺陷并补齐两项 backlog 功能。267/267 单测绿（新增 `tests/round13-fixes-1311.test.mjs` 20 条）+ `scripts/check.mjs` 离线通过 + 全库零 FFFD。

- **新增 `generate action=price-preview`（只读报价预览）**：`POST {OPENAPI}/price-preview/<endpoint>`，payload 与 submit 完全同构（证据：站点自身资产 `aigc.pb.js:826`）。返回 `estimatedPrice/estimatedPoint/currency/priceText/freeLimit/isFreeThisCall`；失败只报 `ok:false + note`，不阻塞后续 submit、不建任务、不扣费。schema action 枚举同步扩展。
- **能力位全透传（`toModelEntry` / `modelEntries` / `models` 工具）**：`video/document/audioInput/audioOutput/webSearch/structuredOutputs/contextCache` 全部从目录透传；`input_modalities`/`output_modalities` 为权威模态位（布尔标志缺省也不漏）；`web_search.enabled` 对象形状兼容；`modelEntries` 输出五布尔 `capabilities.input/output`（契约 §P4.1）；`models` 工具新增五个布尔过滤位（schema + execute 同步）。不再伪造 `limit.output`（上游未报就不写）。
- **修兜底目录形状不一致**：`fallbackCatalog` 旧版回原始 `capabilities` 形状，工具层读 `model.tools` 得 `undefined`，degraded 模式下 tools/vision/reasoning 过滤全部空集。现统一过 `toModelEntry` 拍平；`KNOWN_NO_TOOLS`（doubao-seed-2.0-pro/lite）声明 `tools:false`（上游实测不支持）。
- **修 429 恒带 Retry-After（契约铁律）**：`mapGatewayError` 上游没给 Retry-After 时补 60s（无 hint 透传路径也补）；上游给了则原样透传不覆盖。
- **修 FREE_PROJECT_LIMIT_REACHED 误判瞬时**：`freeErrorResult` 把项目数上限归入 404 + kept（只搁置该模型，不当 503 退避），hint 进正文。
- **历史截断如实上报**：新增 `flattenMessagesWithMeta` 返回 `{prompt, truncatedChars}`；超限时 prompt 头带「已丢弃最早的 N 字符」提示（预留 64 字符防兜底截断切掉提示头）；`codingChat` 成功帧带 `truncated/truncatedChars`；非流式完成体带 `vibex.truncated`，流式 stop 帧同样带。`flattenMessages` 字符串签名不变（20+ 调用方/测试不受影响）。
- **效率：apps 列表 2s memo + 单飞**：`fetchAppMetas` 加 `appsMemo`（2s TTL）+ `appsInflight`（per-account 单飞），冷路径 5 路并发只打 1 次 GET；`createDefaultApp` 成功后 `invalidateAppsCache`；APP_DELETING 分支同步清 memo。
- **效率：POST 建 app 回完整 meta 直接用**：`resolveAppMeta` / `createPooledApp` 在 `created.meta.host_ip` 非空时直接返回，不再补 GET /apps（冷路径 GET 从 3 次降为 2 次）。
- **效率：LevelDB mtime 复用 + SSO 轮询退避**：`tokensInFile` 按 mtime+size 未变复用上次命中（512 条上限）；SSO 轮询前 30s 保持 2s，之后退避 4s→8s。90 轮全量同步重扫降为「只读真正变过的文件」。
- **效率：MODEL_UNSUPPORTED 重试退避缩短**：固定 3s 改 800ms/1600ms 阶梯（异步激活大概率首轮已生效）。
- **纯 API Key 账号不列 free-***：`provider.models` 读账号库，有账号但全是纯 API Key 时不展开 free-*（必 404 的 5 个条目）；无账号（首装）/有网页令牌时保留。
- **API Key 吊销自动重建**：网关 401 `APIKEY_USER_NOT_FOUND` 且有网页令牌时，清 keyCache/分会话、`ensureApiKey` 重建一次并重发（401 被拒未执行，重发安全）；上游 key 仍在（301 只回掩码）→ 401 + kept + reset 指引，不标账号死。
- **文档纠偏**：registry-entry / context / methods / tools 里「需企业级-共享 API Key」改为「个人 API Key 即可」（1.1.0 起实测）；README backlog 报价预览/能力位细分标已实现；docs/KNOWN_ISSUES ①② 标已解决；AUDIT-20261211 标历史文档；看门狗默认值注释对齐现行 60s/120s。

## 1.3.10 — 2026-12-11

**第十轮「功能面」自检版**：这一轮不修崩溃，补的是「能用但够不到」的功能缺口——媒体上传入口、创建即开能力、并发上限识别，外加验真链省两次 RTT。247/247 单测绿（新增 `tests/round12-fixes-1310.test.mjs` 12 条）+ `scripts/check.mjs` 离线通过 + 全库零 FFFD。

- **新增 `generate` action=upload（解锁 271 个 endpoint）**：`POST {OPENAPI}/media/upload/binary`，multipart 字段 `file` + `fileType` + `apiKey`，头只带 `Authorization`（boundary 交给 fetch）。证据：站点自身资产 `aigc.pb.js` 的 `/api/aigc/upload` 处理器逐字如此调用，并读 `data.download_url`。此前注册表 546 个 endpoint 里 271 个带必填媒体参数（142 视频 / 67 图像 / 26 3D / 9 音频）只能传公网 URL——没有图床时图生视频、图生 3D、语音克隆全部不可用。工具层做路径解析（相对路径按工作目录）、64MB 上限、扩展名推断类型、`download_url` 缺失即失败，返回里直接给「下一步把 downloadUrl 填进 input」。
- **修 `http.request` 把 FormData/Blob 当普通对象 `JSON.stringify`**：非字符串 body 一律序列化成 `"{}"`，上传请求体被清空且看不出原因（上游只回 400）。现 multipart / Blob / ArrayBuffer / TypedArray / ReadableStream 原样透传，且不替调用方写 `content-type`（手写会丢 boundary）。
- **新增 `app_create` 直接带 `enabled_capabilities` / `pinnedHostIp`**：旧路只有「先建项目 → 再 PATCH 能力」，中间那次 PATCH 要带配置版本号，并发写入 409 乐观锁失败后项目已建、能力未开，调用方容易误判创建失败而重duplicate建项目（白占免费配额）。现一次写进创建体；能力项去空去重截 16 条，`pinnedHostIp` 只收 IP 字面量。
- **修 delete 的 deletion-status 兜底只写在文档里**：1.3.9 的 CHANGELOG/CONTRACT §2.1 声称「查 deletion-status 证伪重试」，代码实际只标 `ambiguous` 就返回。现按剩余预算（≤8s）真查一次 `/apps/{id}/deletion-status`：`deleted/done/succeeded/…` → 直接 `ok:true + verified`（别重试）；`deleting/pending/running/…` → 保留 ambiguous 并回 `deletionState/jobId`；探针本身失败则回 `deletionProbeError`。状态判定用集合精确匹配——`deleting` 含子串 `delet`，子串判据会把「正在删」误判成「已删」。
- **修并发上限被当普通失败**：RunningHub 同账号并发 1，超额回 `TASK_QUEUE_MAXED` / `code 421` / `code 1520` / `Concurrency limit reached`。旧版落进通用 hint（空），模型当参数错立刻重提 → 队列越排越长、白烧一轮额度。现无论出现在 HTTP 失败还是 200 信封，统一回 `status:429 + retryAfter + 「上一个任务还在生成中，别连续重提」`，且上游自己给的 `Retry-After` 优先于写死的 60s。
- **效率：`verifyWebToken` 加 `light` 模式**：纯验真（refresh 候选收养、浏览器兜底取令牌、刷新后校验）只要「这个令牌还有效吗」，旧版每次额外付 `/me/wallet-balance` + `/uc/getUserInfo` 两个 RTT，还要在 13s/45s 预算里抢时间。现 `light:true` 只打一条 `/vc/api/capabilities`（三条调用点已切换），显示名仍从 JWT claims 取；登录主流程（一键导入 / 粘贴令牌）保持全量，账号标签与余额不退化。
- **文档纠偏**：1.3.9 条目里「查 deletion-status」按实际实现改回「5xx/408 一律进 ambiguous」，真正的探针落到本版；README 首句「全部站点功能」改为按实测覆盖面表述（17 个工具 / 93 个非管理端契约操作中的 35 个 + OpenAPI 任务通道）。

## 1.3.9 — 2026-12-11

**第九轮自检版**：四条并行审计线重过 1.3.8 + 交叉复核，修掉 14 处真实缺陷，重点在「宿主三行采样注入残留被当问题」「单飞失败死令牌被收养」「共享建 app 加入方超预算」「refresh 候选旧令牌覆盖新令牌」「刷新链穿预算」「限流 Retry-After 丢失」。229/229 单测绿 + `scripts/check.mjs` 离线通过 + 全库零 FFFD。

- **修 P1 宿主采样注入漏剥时区行**：`INJECTION_LINE` 增 `Browser time zone for this request`；纯采样消息不再残留 `Browser time zone…` 被当本轮问题；`system-reminder` 开标签容许带属性。
- **修 P2 renew 单飞加入方收养创建方死令牌**：创建方终局失败返还自己的旧 current，加入方 exp 更旧时会 `adoptable` 通过并把死令牌当新铸；先判 `inflight.reason`，失败即回填真因并返回自己的 current。
- **修 P2 plugin.refresh 候选旧令牌覆盖新令牌**：`scoped !== webToken` 改 `newerWebToken(scoped, webToken) !== webToken`，与 llm.freshWebToken 同源；终局 auth 不再被旧令牌验真 401 掩盖，浏览器自愈可触发。
- **修 P2 共享建 app 加入方超预算**：`resolveAppMeta` 的 `createAppOnce` 加入方按自己剩余预算独立竞速（不 abort 共享任务），到点 reason:timeout，不再跟创建方 8s deadline 等满 3s+。
- **修 P2 刷新链穿预算**：`refreshWebToken` 多腿（双域续期 + access 回落 + 验真）按总预算分摊，每腿 ≤ 1/3、验真吃剩余；实测 1500ms 预算旧版 3003ms 的问题收敛。
- **修 P3 412 判据误伤/漏判**：`llm.runWithRefresh` 的 `\b412\b` 改「412: 码前缀 + `code 412` 断连兜底 + TOKEN_*」，app-412/耗时412毫秒不误伤，真实 close 412 仍可自愈。
- **修 P3 WS 建 app 缓存过期回落注入旧 app**：竞速期间池缓存过期时 base 改用 unshift 前的上游副本、写回存 slice；APP_DELETING 重取补 deadlineAt 链。
- **修 P3 globalThis 裸键抢占**：llm keyTasks / ws appCreateInflight 改命名空间槽 + instanceof 守卫（对齐 renew.slotMap）。
- **修 P3 限流 Retry-After 丢失**：gallery（galleryItems/toolGallery）、rh-key（apiKeyStatus/authTagged）、vibex.call 业务 HTTP 失败分支透传 `status/retryAfter`。
- **修 P3 delete ambiguous 漏 5xx/408**：任何 5xx 或 408 均进 ambiguous，不诱导重提 delete（deletion-status 探针见 1.3.10）。
- **修 P3 setAppLlmProvider 不激活路由**：body 的 `llm_test` 由 false 改 true（对齐 switchCodingModel 实测），app_action 切模型后网页端首聊不再 unsupported。

## 1.3.8 — 2026-12-11

**第八轮自检版**：四条并行审计线重过 1.3.7，修掉 26 处真实缺陷，重点在「注入剥离不再丢真问题」「续期/用量令牌择优与 15s 宿主闸」「WS 预算地板与旧回合直播隔离」「并发建 app 单飞」「写操作结果未知/Retry-After 补齐」。229/229 单测绿（新增 `tests/round10-fixes-138.test.mjs` 18 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 `flattenMessages` 整条丢弃含注入的真问题**：本轮 user 消息 = 真问题 + 追加 `<system-reminder>` 时旧版整条跳过 → 免费通道答上一轮或空转。现 `stripHarnessInjection` 只剥离注入块（闭合/未闭合/采样行），剥离后非空即保留；纯注入消息仍跳过。
- **修 P2 usage 会话旧令牌压过记录新令牌**：`usageHook` 旧版无条件用 `session.webToken` 覆盖记录令牌，会话落后即拿旧令牌探针 → 401 误标 `expired`。现 `newerWebToken` 择优。
- **修 P2 usage 积分源 auth 失败误报瞬态**：`fetchPointSummary` 401/业务 412 旧版与网络失败同文案「稍后自动重试」。现返回 `authFail` 标记，文案明示「不支持积分查询或已轮换」，缓存/窗口守卫区分。
- **修 P2 renew JSON-WAF 403 误判终局 auth**：`isAuthReject` 旧版裸 403 即 auth，WAF JSON 403（无鉴权信封）会让 oneTime refresh 误标账号失效。现 403 须 `isVibexAuthFailure` 信封（对齐 vibex/rh-key/auth）；顺手删掉被覆盖的首域证据死代码。
- **修 P2 renew 单飞加入方 failInfo 不落值**：并发 force 续期时加入方共享任务但 `failInfo` 不回填，宿主晚一轮才知终局。现单飞槽带 `reason`，加入方不可收养时回填。
- **修 P2 renew 复用路径抹盘上 refreshToken**：60s 复用槽命中写盘旧版无条件写 `refreshToken:""`，把盘上仍有效的 refresh 抹掉。现仅在本次真拿到新 refresh 时才写该字段。
- **修 P2 `plugin.refresh` 空串 key 陷阱**：`{key:"", access:<JWT>}` 老记录旧版 `??` 不跳空串 → webToken 取 "" → 续期静默空转。现 `||` 链取 key/access/apiKey 首个非空。
- **修 P2 `plugin.refresh` 总耗时可超宿主 15s 闸**：ensureFreshWeb 双域+access 回落与 verifyWebToken 串联最坏 >15s（实测 16s），迟到结果被宿主丢弃且一次性 refresh 白烧。现整体 13s deadline race（到点 undefined 保留账号），verify 超时钳到剩余预算。
- **修 P2 WS 部署退避循环预算击穿**：sleep 恰落在 deadline（left=0）旧版仍开连接；热池连接在 0<left<1000ms 时被 runOnce 地板抬高照样真发 prompt（白扣额度+90s 冷却）。现入口（热池 <1s 即拒，注入假 WS 的冷连接小预算仍由 runOnce 自身超时收口）、循环醒来后、回退前全部预算守卫。
- **修 P2 busyWaiting 旧回合直播 delta 漏进本轮**：旧版只在 result/error 帧挡 busy，`stream_event`/`assistant` 增量照常转发 → 上一轮回答混入本轮。现 `handleEvent` 顶部 busyWaiting 早退。
- **修 P2 `resolveAppMeta` 自动建 app 无单飞**：GUI 并发探测多模型且账号无 app 时各建一个（最多 5 个）。现与池路径共用 `createAppOnce` 单飞（按账号键），并发首请求 POST /apps 仅一次（回归实测）。
- **修 P2 `api_key create` 唯一缺 ambiguous 的写操作**：502/503/504/超时/断网时 key 可能已建且完整值随未读响应丢失，旧版当普通失败引导重试 → 301 → 破坏性 reset。现 `ambiguousFields` + 「先 status 核对再决定 reset」文案。
- **修 P2 `fail()` 丢 retryAfter**：1.3.7 给 `vibex.call` 接了 429 Retry-After，但 13 个站点工具的 `fail()` 不透传 → 死接线。现透传 `retryAfter`。
- **修 P2 delete 业务码未映射 ambiguous**：`APP_DELETE_RESULT_UNKNOWN`/`APP_DELETING`/`APP_DELETE_PENDING`（CONTRACT.md）旧版当普通失败可重提 delete。现纳入 `ambiguousOf`。
- **修 P3 `seedingTasks` 删除竞态**：并发同 fp 登录旧版无条件 delete 会互删对方登记。现只删自己登记的 promise。
- **修 P3 llm `freshWebToken` 候选只判不等不判更新**：scoped 旧令牌 ≠ token 即被采纳，挡住浏览器新令牌兜底。现 `newerWebToken` 严格更新才采纳。
- **修 P3 llm 412 裸子串误触发**：`code:4123` 等业务码含 "412" 子串旧版触发假刷新烧一次性 refresh。现 `reason:"auth"` 优先 + 词边界正则。
- **修 P3 `numMs` 吞 0**：`busyBudget`/`gateBudget`/`deployBudget` 旧版 `numMs(0)` 回落默认（busyWaitMs:0 仍等 30s）。现 `num` + `max(0)`；`enterBusy` 阈值 `>` 改 `>=`，busyWaitMs:0 立即 busy（回归实测 <2.5s → 即时）。
- **修 P3 codingChat meta 链超时穿透**：串行 meta 请求共用整段 timeoutMs 最坏 2.5× 预算。现 `deadlineAt` 每请求重算剩余。
- **修 P3 `appPoolCache` 引用污染**：缓存 metas 数组被调用方 `unshift` 原地改。现存副本。
- **修 P3 `store.chatKeySource` 空串抹来源**：会话 `chatKeySource:""` 旧版 `??` 覆盖记录真实来源。现取首个非空。
- **修 P3 `toModelEntry` rate 缺数填 0**：`discountRate` null/空串旧版 `Number("")=0` → rate:0（显示成免费）。现缺数省略 rate。
- **修 P3 `loadModels` 缓存区域盲**：单值 lastCatalog 让 HK 预算超时回 CN 目录。现按 region 分键（回归实测）。
- **修 P3 `setAppLlmProvider` body 缺 `llm_test`**：对齐 CONTRACT.md §2 `{provider_id, llm_test}`，补 `llm_test:false`。
- **修 P3 gallery/favorites 条目缺 `appId` 别名**：`trimmed()` 补 appId（下游参数全叫 appId，只回 id 会传错键）。
- **修 P3 `retryPromptSoon` 取消宽限期重发**：cancelling 期间旧版仍重置 promptSent 重发 prompt。现 cancelling 早退。

**遗留（未修，均已评估）**：clearSession 无宿主 logout 钩子（契约无此口）；comments/favorites offset 上游分页语义未实证；WS result 帧 session_id 校验存疑；`newerWebToken` 等 exp 偏向前者（同秒写盘分叉窄触发，recentMap 自愈）；vibex 200 非信封假 ok（apps/favorites 空表形态，无活体证据不动全局 call()）；会话 apiKey 401 回落记录 key（P3 待接线）。

## 1.3.7 — 2026-12-11

**第七轮自检版**：四条并行审计线（接缝/契约 · WS 桥 · HTTP/鉴权/续期 · 工具层）重过 1.3.6，修掉约 45 处真实缺陷，重点在「200+412 业务信封全链路自愈」「续期写盘失败/同秒轮换不丢新令牌」「破坏性写确认门」「结果未知覆盖面」「跨账号两步串号后门」。211/211 单测绿（新增 `tests/round9-fixes-137.test.mjs` 18 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 `verifyWebToken` 200+412 信封假成功**：capabilities 回 `200 + {code:412,TOKEN_INVALID}`（epoch 轮换）旧版判 ok，登录/验真把死令牌当有效。现 `isVibexAuthFailure` 归一 `reason:"auth"`。
- **修 P1 宿主 refresh 终局/瞬态不分**：`plugin.refresh` 无候选时一律吞错，令牌真废也不标 `signIn:"expired"`。现 `ensureFreshWeb` 带 `failInfo`，终局 auth 抛 `{signIn:"expired"}`、瞬态返回 undefined 保留账号；seed 用 `newerWebToken` 择优（会话旧令牌不得压过账号记录新令牌）。
- **修 P1 一次性 refresh_token 首域 5xx/形状漂移仍打第二域**：`serverRefresh` oneTime 旧版只在传输层失败即返，HTTP 5xx/`code:0` 缺 access_token 仍拿已作废 seed 打第二域必 412。现任何非鉴权首域失败（含 5xx/shape）即返真因。
- **修 P1 死 refresh 堵死续期 / 同秒轮换拒收**：refresh_token 已作废但 access 仍有效时旧版恒返回旧 access。现 `ensureFreshWeb` 回落 `serverRefresh(current)`（Bearer access 同样可续）；`adoptable` 的 `<=` 改 `<`——同秒二次 force 续期铸出的等 exp 新令牌不再被拒收致续期链断。
- **修 P1 续期写盘失败回退死令牌**：`ensureFreshWeb`/`seedRefreshToken` 写盘失败旧版返回调用方旧 seed（可能已作废）→ 登录即死。现仍返回新令牌并记复用槽（`unsaved:true`，下次命中再落盘）；复用槽命中写盘失败同样返回槽里新令牌。
- **修 P1 保活定时器清理失效**：Node 定时器无 `.clear` 方法，`if (timer.clear)` 守卫恒不触发，`startKeepalive`/`stopKeepalive` 旧定时器泄漏。现无条件 `clearInterval`。
- **修 P1 loader 占位 key 压掉真 Bearer / 凭据择优**：`loader.fetch` 旧版条件设 authorization，占位 `"vibex-web"` 时不覆盖；`credentials`/`freshWebToken` 会话旧令牌压过记录新令牌。现无条件 `headers.set("authorization", Bearer key)`，读取点嵌套 `newerWebToken` 择优；`ensureApiKey` 写盘失败 `emitWarning`。
- **修 P1 WS 失败回合仍发 prompt / 历史回放污染**：`finish()` 失败带 promptSent 时旧版不通知上游错误，role 宽限帧/onclose 仍可能补发；`message_start` 不清历史 assistant 文本、无 framing 守卫。现失败 `notifyUpstreamError` 取消宽限，`sawFraming` 守卫 + `message_start` 清边界，error 帧 `busyWaiting` 早退。
- **修 P1 `runOnce` 切模型 `callTimeout` 越界 ReferenceError**：`callTimeout` 是 `runCodingPrompt` 闭包，`runOnce` 里不可见，MODEL_UNSUPPORTED 激活路由当场崩。现用本回合 `timeoutMs` 夹 15s 上限。
- **修 P1 免费通道预算耗尽仍开连接**：`runCodingPrompt` 首轮前不查剩余预算，`callTimeout` 1000ms 地板让热池连接白开。现 `left()<=0` 即返「未发起连接」；`codingChat` meta/池拉取透传 `metaTimeout()`+`remaining()` 守卫、建池 `raceBudget` 不 abort 共享任务、候选过滤 `host_ip`、APP_DELETING/MODEL_UNSUPPORTED 各查剩余预算；`switchCodingModel` 200+412 归一 auth + 透传 timeoutMs。
- **修 P1 跨账号两步串号后门**：`accountSession` 纯 apiKey 认领（候选无 webToken）旧版把指纹钉到候选 userId，B 一旦网页登录写 webToken 进同一文件，A 直接命中 B 网页令牌。现只就地借用内容、不迁文件不改指纹；`currentCredential` 删 `!base.userId` 逃逸口，无网页令牌佐证的会话身份一律不收养。
- **修 P2 粘贴登录后台备 key 抢跑 seed 写盘**：后台 `upgradeChat` 微任务读盘必然早于 `successOf` 的 seed 轮换写盘，createConsumer 拿旧 token 吃 412 被吞。现 `seedingTasks` 共享表，后台先 await seed 落盘；`autoChatKey` 鉴权拒绝重读会话新令牌重试一次；写盘失败/needsReset 写会话标记 + 限流告警，local-import/SSO `extra.apiKeyWarning` 暴露。
- **修 P2 裸 403 / JSON-WAF 403 误判鉴权拒绝**：`vibex.call`/`rh-key`/`verifyWebToken` 旧版 HTTP 403 一律 auth，WAF/限流（HTML 或无鉴权字段的 JSON）把有效令牌判死、写工具白刷新重跑。现 403 仅当信封含鉴权码/TOKEN_* msg 才算 auth（对齐 `renew.isAuthReject`）；`rh-key.authTagged` HTTP 200 业务失败 reason 由矛盾的 `"ok"` 归 `"http"`；`vibex.call` 429 透传 Retry-After。
- **修 P2 工具层确认门/结果未知/翻页/降级补齐**：`capabilities set`、`app_action rollback` 补 `confirm:true` 门（覆盖配置/源码，破坏性写）+ ambiguous；`start`/`llm-provider`/`favorites add/remove` 补 ambiguous；`ambiguousOf` 纳入 HTTP 502/503/504（经代理上游可能已执行）；`apps` 补 offset/matched/hasMore；`app_detail` 补 checkpointTotal；`publish` slug 建议失败标 degraded；`generate` query/submit 夹剩余预算 + 429 Retry-After；`comments` 明示 offset 上游语义；`refreshWebToken` 透传 signal/timeoutMs/failInfo（瞬态不再误导「均失效」）+ seed 择优；schema 补 confirm/offset/ultra 描述。
- **修 P2 usage 空串误判 / 部分源静默缺窗**：`{key:"",access:<JWT>}` 老记录 `??` 取空串误标「RunningHub API Key」空窗口，现 `||` 链取首个非空；部分源失败明示「没取到」而非「没有」（Lite/积分分别提示）。
- **修 P3 `loadModels` 不接取消/满 20s 超时**：透传 signal + timeoutMs（默认 15s）夹住底层 fetchCatalog，保留「预算超时后台继续拉填缓存」语义；JWT 脱敏正则头部 `{24,}`→`{8,}`（HS256 头 20 字符也脱敏）。

**已知遗留（仍在清单上）**：① `clearSession` 暂无宿主 logout 钩子接线（契约确认无此钩子，登出残留凭据待宿主提供）；② `comments` offset 上游分页语义未活体实证（已加 `offsetNote` 明示，若上游忽略则翻页仍返回首页）；③ WS `result` 帧未校验 session_id 归属（存疑，待实证）；④ 连接池 `bornAt` 按条目重置（设计如此，非绝对寿命）；⑤ 会话 apiKey 与记录 apiKey 分歧时仍会话优先（401 回落记录 key 的自愈待接线，P3）；⑥ 个别工具仍在 55s 内用固定超时（generate 已夹预算）。

## 1.3.6 — 2026-12-11

**第六轮自检版**：四条并行审计线（接缝/契约 · WS 桥 · HTTP/鉴权/续期 · 工具层）重过 1.3.5，修掉约 30 处真实缺陷，重点在「令牌 epoch 轮换后的自愈」「免费通道总预算收口」「跨账号凭据隔离」「结果未知不诱导重提」。193/193 单测绿（新增 `tests/round8-fixes-136.test.mjs` 14 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 免费通道 200+412 业务信封不自愈**：`fetchAppMetas`/`createDefaultApp` 只看 HTTP 状态，epoch 轮换后上游回 `200 + {code:412,TOKEN_INVALID}` 被当「空项目/建站失败」，「鉴权失败→续期→重跑」永不触发。现用 `isVibexAuthFailure` 归一 `reason:"auth"`。
- **修 P1 WS 取消宽限期仍发 prompt / 抢跑会话帧**：`sendPrompt` 与 `session_info`/`source_turn_ready` 分支没看 `cancelling`，取消后 400ms 宽限里仍可能把 prompt 发出去（替已取消的请求白扣额度）。现三处统一 `!cancelling` 守卫。
- **修 P1 连接池永远空（种子化失效）**：`keepOpen` 要求 `reused` 才入池，全新成功连接一轮结束即被丢弃，池恒 0、复用形同虚设。现 `poolable && ok && readyState===1` 即入池。
- **修 P1 `runCodingPrompt` 内部重试不受总预算约束**：部署退避 sleep、回退新连接、单次执行各自独立计时，外层 `codingChat` 总预算耗尽后内层还在重连/发 prompt。现引入 `hardDeadline/left()/callTimeout()`，退避夹到剩余预算、回退要求 `left()>0 && !aborted`、每次 `runOnce` 带剩余超时；`codingChat` 三处调用透传 `perCallTimeout()/deadlineAt`，闸门排队用 `gateBudget()`。
- **修 P1 共享 apiKey 跨账号认领网页令牌**：`accountSession`/`currentCredential` 把 apiKey 当归属证据，而 apiKey 可被多账号共享（`options.rhApiKey`/本机同一把）——A（userId 缺席）会认领 B 的会话，把 B 的 webToken/userId 串进 A（烧 B 额度）。现仅「候选不含 webToken」的纯 apiKey 会话才允许用 apiKey 认领。
- **修 P1 续期写盘失败后永久用旧 access**：`credentials`/`freshWebToken`/`currentCredential` 直接取记录里的 webToken，服务端已 epoch 轮换、新令牌写盘失败时仍拿旧值打网关必 401。现新增 `newerWebToken(a,b)`（取 JWT exp 更大者）统一择优。
- **修 P2 `readCappedText` 错误/取消吞成空串**：读 body 出错或 abort 时返回 `""`，上层把「读失败」当「空响应」继续，错误真因丢失。现错误/abort 返回 `null`，并接 `signal` 做 abort 竞速 + `reader.cancel()`；`mapGatewayError`/`normalizeGatewayResponse` 透传调用方 signal。
- **修 P2 `normalizeKey` 引号/Bearer/换行误判**：`"Bearer eyJ…"`、内部折断的 JWT、小写 `rh-accesstoken=` cookie 被判成 API Key 或漏认。现循环剥引号+Bearer 到稳定再去空白，cookie 名大小写不敏感。
- **修 P2 `verifyWebToken` 裸 403 误判鉴权拒绝**：CDN/WAF/限流回 403+HTML（json 为 null）被当「令牌已废」白丢续期窗口。现仅 403 且响应体是 JSON 对象才算 auth（对齐 `renew.isAuthReject`）。
- **修 P2 一次性 refresh_token 双域重试烧穿**：`serverRefresh` 首域超时/断网（结果未知，可能已消费并滚出新 token）后仍拿同一枚已作废 seed 打第二域必 412，新 token 永远读不到。现 `oneTime` 标记下首域传输层失败即返回真因，留旧 refresh_token 稍后重试；`ensureFreshWeb`/`seedRefreshToken` 按是否真 refresh_token 接线。
- **修 P2 `autoChatKey` 写盘失败静默吞**：create 成功但 `writeSession` 失败时返回 `needsReset:false`，用户不知道 key 没落盘。现 `needsReset:true` + warning，`upgradeChat` 透传，登录路径 `extra.apiKeyNeedsReset` 暴露。
- **修 P2 后台备 key 用轮换前旧令牌**：粘贴登录后台 `upgradeChat(withLocal, raw)` 拿轮换前的 raw 去 createConsumer 必 412 被 `.catch` 吞。现优先用分会话已落盘的新令牌（`newerWebToken`）。
- **修 P2 `successOf` 备份指纹与主路径分家**：备份 `credentialFingerprint` 没吃 `presetFp`，与 `autoChatKey`/`upgradeChat` 落在不同指纹的 apiKey 分家。现 `presetFp` 优先。
- **修 P2 usage 纯 web 型记录空窗口 / limit-only 不报总量**：网页令牌只在顶层 `key/access`（metadata 缺 `vibexToken`）时不出窗口；厂商只报总量没报已用量时 `limit/unit` 丢失。现认顶层 web 令牌、limit-only 仍报 `limit/unit`（`used` 绝不填 0）。
- **修 P2 工具层「结果未知」诱导重提**：`generate submit` 200 但无 taskId 旧版只说「重试」；`remix`/`api_key reset` 失败丢 ambiguous。现 submit 无 taskId 标 `ambiguous:true` + 先核对控制台文案，remix/reset 透传 `ambiguousFields`（reset 另附旧 key 可能已失效提示）。
- **修 P2 `generate endpoint` 空段/单点段**：`rhart-image-n-pro/.`、`./query` 经 URL 归一打到别的 endpoint，扣费落在非预期模型。现拒绝空段与单点段。
- **修 P3 `activities` 串行超宿主预算**：公告/横幅/作品流先串行再拉作品流，最坏 70s 超宿主 55s。现三路 `Promise.all` 并行。
- **修 P3 `comments` 无 offset / 不本地截断**：只把 limit 交上游、上游不认 limit 就一次性给全量且无法翻页。现透传 offset + 本地按 limit 截断，schema 补 offset；post 文案改「本插件未提供删除接口，需到网页删除；上游有 DELETE 接口」。
- **修 P3 `publish` 带 appId 时策略缺失静默 null**：静态策略/URL 能力取不到不标 degraded，模型读成「没有发布限制」。现补 `degraded/errors`。
- **修 P3 `app_detail` commit 截断 / `models` 钩子丢取消信号 / `http` 对象 body 缺 content-type / `rh-key` 非鉴权失败丢真因 / `releaseFreeGate` 残留 onAbort / `armIdle` 首字节宽限 / `listSessionFingerprints` jsonBase 后缀**：commit 保留全量；`models(_p,ctx)` 透传 `ctx.signal`；对象 body 自动补 `application/json`（显式优先）；`authTagged`/`apiKeyStatus` 透传 timeout/network/http 真因；闸门释放摘除 waiter 的 onAbort；首字节前 idle 宽限取 `max(idle,firstByte)`；非 .json 会话基名按 `${stem}-${fp}` 匹配。

**已知遗留（仍在清单上）**：① `capabilities action=set` 仍无 `confirm` 门；② `budgetMs` 仍只有 `publish` 消费；③ Host 刷新路径的 `metadata` 改写仍可能触发一次指纹漂移认领写入（可自愈）；④ `clearSession` 暂无宿主 logout 钩子接线（登出残留凭据，待宿主提供钩子）。

## 1.3.5 — 2026-12-11

**第五轮自检版**：三条并行审计线（网关登录 / 存储导入 / 工具与额度）重新过一遍 1.3.4，修掉 10 个真实缺陷，其中 3 个 P1 会让登录/自愈/翻页在生产实际失效。179/179 单测绿（新增 `tests/round7-fixes-135.test.mjs` 11 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 粘贴网页令牌 `decodeJwt` 未导入**：`verifyFast` 超时回落（`unverified:true`、无 userId）时，登录路径调用未导入的 `decodeJwt` 直接 `ReferenceError`，粘贴登录当场崩溃。现从 `auth.mjs` 导入；本地解 JWT 的 `sub` 不再依赖网络。
- **修 P1 自动铸的 API Key 写错会话文件**：`autoChatKey` 不带指纹写**全局** `vibex-session.json`，而 `successOf`/loader 只读**分账号**文件 —— 命中非空分会话后全局文件永不被收养，自动创建的 key 读不到，第二次登录 `createConsumer` 命中 301 → 401 `vibex_web_token_is_not_api_key`。现 `fp` 一次算定并贯穿 `upgradeChat`/`autoChatKey`/`successOf`，令牌轮换也不漂移。
- **修 P1 `api_key create` 鉴权失败丢 `reason`/`authRejected`**：`resolveChatKey` 与 create 分支重建对象把 `authTagged` 打好的标记剥掉，令牌轮换后 create 永不触发「刷新后重跑」（create 幂等、重跑安全），与 status 行为不一致。现透传标记并走 `fail()`。
- **修 P1 共享目录 inflight 拖垮短预算调用方**：`fetchCatalog` 第二个调用方直接 await 第一个任务，继承其默认 20s 预算与取消 —— 宿主带 6s 预算进来会等满 20s（`out.late`），已取消者也要等别人完成。现本调用者独立计时/取消，到点回带 `fellBack` 的兜底目录，不 abort 共享请求。
- **修 P2 401/429 与 200 JSON 完成体读取无上限**：错误信封/完成体在 watchdog 之外，上游回个永不结束的 body 就把整次请求挂死。现 `readCappedText` 用 reader 限时读取，到点 `reader.cancel()` 真正关掉底层流（旧 `response.text()` 锁流后 `body.cancel()` 会因已锁定抛错、取消不掉）。
- **修 P2 本机令牌扫描 weak 降级失效**：`tokensInFile` 标了 `weak`、排序也读它，但 `scanLocalTokens` 的 `found.push` 漏传该字段 → 排序恒退化，兜底 JWT 凭更晚 exp 挤掉真令牌。现原样带 `weak`。
- **修 P2 `favorites` 翻页 schema 未接线**：execute 早已支持 `limit`/`offset`，但 schema 没声明且 `additionalProperties:false`，宿主按 schema 生成/校验调用时根本传不进来 —— 1.3.3 的翻页修复在生产不可达。现补 `limit`/`offset` 属性。
- **修 P2 200 业务错误额度判定只看 message**：`insufficient_quota` 在 `error.code` 里、message 是通用文案时漏判 429。现把 `code` 一并纳入匹配。
- **修 P2 免费通道非常规服务端错误掉 502**：`reason ∈ {server,result,meta,switch}` 的非常规 code 旧版落 502 → 宿主把模型判坏并指数重试，与「容器/服务端瞬时故障用 503+kept」相悖。现归 503+kept。
- **修 P3 超额用量 `used` 被整体丢弃**：`tokens_weighted > limit` 时 pct>100，`windowOf` 的 0–100 门槛把 `used` 清空，恰好在超额告警最关键时看不到进度。现钳到 [0,100]，`amount`/`limit` 保留原值。
- **修 P3 监听器/定时器泄漏**：`sleep` 与 `verifyFast` 在宿主长寿命 signal 上挂匿名监听器、8s 预算定时器不清理，SSO 轮询/多次粘贴会一路累积。现具名监听器摘除 + 定时器收口。

**已知遗留（仍在清单上）**：① `capabilities action=set` 仍无 `confirm` 门；② `budgetMs` 仍只有 `publish` 消费；③ Host 刷新路径的 `metadata` 改写仍可能触发一次指纹漂移认领写入（可自愈，多一次写盘）。

## 1.3.4 — 2026-12-11

**第四轮自检版**：清掉 1.3.3 遗留清单里的 4 个真实缺陷（WS 总预算 / close 真因 / 二进制帧 / 凭据缓存污染），外加会话指纹漂移认领与保活告警。168/168 单测绿（新增 `tests/round6-fixes-134.test.mjs` 7 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 WS 桥三段超时叠加**：`timeoutMs` 现在是**整条 `codingChat` 的总预算**（网关侧本来就是总超时），闸门排队（默认 120s）、部署等待（150s）、busy 排队、单次执行、MODEL_UNSUPPORTED 重试退避全部夹到「剩余预算」内；预算在排队前耗尽就直接回 `reason:"timeout"`，不再外层 504 之后内层还在排队/重连/替已取消的请求发 prompt（白扣额度）。实测：预算 400ms 的免费对话 1.4s 收口（`timeout`），旧写法各段独立计时可达数分钟。
- **修 P1 `onerror` 抢在 `onclose` 前面收口**：WebSocket 规范里 error 先于 close，旧版在 error 里立刻 `finish("WebSocket 错误：连接失败")`，紧随其后的 `close{code:1002, reason:"DEPLOY_ERROR"}` 被 `settled` 吞掉 —— 部署等待重试的判据 `/DEPLOY_ERROR|code 1002/` 永远匹配不上，新建 app 的容器还没起来就直接红 ✗。现 error 只记原因并给 close 150ms 宽限，close 带 code/reason 收口；close 不来才用通用错误。
- **修 P2 二进制帧静默丢弃**：`String(event.data)` 把 Blob/ArrayBuffer 变成 `[object Blob]` 再 `JSON.parse` 失败；上游若以二进制发 UTF-8 JSON 就表现为「永远没有输出」。现 ArrayBuffer/TypedArray 走 `TextDecoder`、Blob 走 `.text()` 解码；解析失败计入 `unparsedFrames` 并随失败结果交给上层，不再静默。
- **修 P2 图片/多模态块静默丢弃**：`contentText` 原来把非文本 part 全部丢弃，纯图片消息变成空文本、本轮问题整条消失（模型答上一轮）；「文本+图片」的消息模型完全看不到有图。现补一句可见说明「原含 N 个非文本块…已忽略」，文本部分照常保留。
- **修 P1 凭据缓存被就地改写**：`readJsonCached` 原来把缓存对象本身交给调用方（十来处读取点只要补个默认值就写进缓存），嵌套 `metadata` 也会被污染，2 秒 window 内所有调用方看到被改过的对象，甚至下次写盘把污染字段落进凭据库。现所有出口统一 `structuredClone`（Node <17 走 JSON 往返兜底），首次/命中读都只拿拷贝。
- **修 P2 会话指纹漂移丢 48h refresh_token**：`credentialFingerprint` 优先用 `metadata.userId`，宿主改写/导入账号时字段一旦缺席就退化成凭据哈希，同一账号的会话文件「换了名字」，表现为登录过却未登录、续期时重铸令牌把 48h 窗口清零。现 `accountSession` 按「会话里的 userId → 凭据本体」两级认领旧文件，认出来迁到当前指纹名下并删旧文件；两级都对不上就不认（宁可重登也不串号）。
- **修 P3 保活失败完全静默**：两处裸 catch 让令牌过期表现为「突然未登录」且日志无痕。现按「目录+账号+错误文本」限流 1 小时发一次 `VIBEX_RENEW_FAIL` 告警（令牌片段打码，测试进程不刷），不抛错、不打断其余账号。
- **清理**：移除 WS 桥里的死变量 `deltaText`（只写不读，正文一直取自 `turnText`），相关注释同步校正。

**已知遗留（仍在清单上）**：① `capabilities action=set` 只靠 `expectedConfigRevision` 防并发，没有 `confirm` 门（写操作，需显式确认才动）；② `budgetMs` 仍只有 `publish` 消费；③ Host 刷新路径的 `metadata` 改写仍可能触发一次指纹漂移认领写入（本轮已能自愈，但多一次写盘）。

## 1.3.3 — 2026-12-11

**第三轮自检版**：从三条独立审计线（宿主契约 / 存储与续期 / WS 桥与工具）重新过一遍 1.3.2 的每条路径，修掉 5 个会把错误状态静默成成功的问题 + 一批竞态与泄漏。160/160 单测绿（新增 `tests/round5-fixes-133.test.mjs` 6 条）+ `scripts/check.mjs` 离线通过。

- **修 P1 `generate` 未知 action 掉进付费提交分支**：旧实现只特判 `action === "query"`，其余（`qurey` / `poll` / `cancel` / 拼错）全部落到 submit —— 也就是**真的提交一个计费任务**。现先做白名单校验，且校验在取凭据之前（缺 key 时不会用「缺少 API Key」盖掉「action 写错了」）。
- **修 P1 `activities` 吞掉鉴权失败**：公告接口回 `reason:"auth"` 时旧版仍 `ok:true`，把错误塞进字段里 —— 包装层的「鉴权失败 → 续期 → 重跑」永不触发，用户看到一张空表还以为账号就这么空。现鉴权失败整条 `fail()`，其余子请求失败标 `degraded + errors`。
- **修 P1 `account` / `app_detail` 静默 null**：钱包/Lite/能力/编码用量（或 capabilities/checkpoints）取不到时旧版只把字段置 `null` 仍报 `ok:true`，用户会以为「余额为零 / 这个项目没有功能」，排障也看不出是上游挂了。现标 `degraded + errors`。
- **修 P1 `api_key` 失败不带 `reason:"auth"`**：令牌被轮换后 `create/reset` 只回「失败」，续期链路走不到。现 `code ∈ {401,403,412}` 或 `status ∈ {401,403}` 标 `reason:"auth"`；`create` 另标 `authRejected`（已存在会回 301，重跑安全），**`reset` 不标** —— 自动重跑会把用户刚拿到的 key 当场再作废一次。
- **修 P1 写操作结果未知当普通失败**：`ambiguousOf`（超时/断网/取消）原来只用在 `generate submit`，评论/建项目/删项目结果未知时模型会重试 → 重复发表、重复建项目、白扣额度。现统一 `ambiguous + hint`。
- **修 P1 保活/续期写盘失败谎报**：`/uc/token/refresh` 一旦成功，旧 `refresh_token` 已在服务端轮换作废。旧实现落盘失败就回旧令牌（内存与磁盘「一致」，但两者都已是废凭据，用户被迫重登）。现优先返回**新铸令牌**并在单飞槽里标 `unsaved`。
- **修 P1 `seedRefreshToken` 擦掉 48h refresh**：patch 无条件写 `refreshToken`，取不到时写空串，浅合并会把已有的 refresh_token 抹掉（下次续期必 412）。现只在有值时才写。
- **修 P2 续期单飞按 seed 分裂**：同账号并发续期（工具路径 / 保活 / 宿主 refresh）各自一把锁 → 轮换型 refresh_token 被并发烧穿。现作用域已知时按账号合并，作用域未知才回落到 seed。
- **修 P2 保活定时器不重建**：`startKeepalive` 命中 `globalThis` 槽就复用它，插件 `off`→`on` 后 `fetchImpl` 已换（旧闭包指向已关闭的网关），保活静默失效。现比对 `fetchImpl/intervalMs/aheadMs`，不一致就重建。
- **修 P2 `isAuthReject` 把 CDN 403 当令牌失效**：第二域名（海外域）遇到 WAF/Cloudflare 的 403 时旧版直接判「凭据被拒」并停止尝试。现 403 只在响应体是 JSON 对象时才算拒绝（401/412 不变）。
- **修 P2 连接池 `reuse` 在生产从未生效**：`runCodingPrompt` 三处调用都没传 `reuse:true`，`appPoolCache`/连接池是死代码 —— 每次对话都重新建连、重新挑 app。现全部传 `reuse:true`。
- **修 P2 空闲看门狗被非 delta 帧关掉**：`armIdle` 原来只在 delta 时续期，长工具/编译阶段收到 ready/ping 就停止续期，长时间静默被误杀成超时。现在每帧（除 ping/pong）都续期。
- **修 P2 `ready` 非幂等**：复用连接重连时服务端可能再发 `ready`，旧版会重复 `new_session`（会话被换掉，上下文丢失）。现幂等并清理 settle 定时器。
- **修 P2 免费闸门不响应取消**：`acquireFreeGate` 排队期间完全无视 `signal`，宿主 55s 超时后排队者仍占位，后来者继续排队。现 abort 即时出队（清理定时器与监听器），返回 `reason:"aborted"`。
- **修 P2 重跑守卫过严/过松并存**：`APP_DELETING` / `MODEL_UNSUPPORTED` 重试原来会连跑三遍并重复吐字；收紧成「仅在还没往客户端吐过字时重跑」（promptSent 不再作为条件 —— 这两种错误恰恰都是 prompt 发出后才报）。
- **修 P2 最终正文被 `trim()` 吃掉空白**：成功帧的 `text` 曾 `.trim()`，代码块首行缩进/末尾换行被破坏（Markdown 渲染错位）。现原样保留，并补 `event.result` 兜底。
- **修 P2 未识别帧被静默丢弃**：解析失败的帧与二进制帧（`[object Blob]`）原来直接 return，上游改协议时表现为「一直没输出」。现记录并计入诊断。
- **修 P2 `appPoolCache` 只增不减**：过期条目从不清理（长跑进程里键数只增），且只有 APP_DELETING 分支调 `capMap`。现命中即清过期 + 每次写入 `capMap`。
- **修 P2 `fetchAppMetas` 全 `not_created` 无 reason**：这是建项目后几分钟内的**瞬时**状态，旧版不带 `reason` → 落到 502「该模型坏了」，宿主计入失败率并搁置模型。现 `reason:"busy"`（网关回 503 + `kept`）。
- **修 P2 `publish` 不校验 appId**：唯一漏掉 `badAppId()` 的 app 类工具，`appId=".."` 会被 URL 规范化改写端点。
- **修 P3 `app_source` 路径遍历**：`path` 直接拼进上游 URL，`../..` 可越出项目根。现拒绝含 `..` 段与超长路径。
- **修 P3 `raceSignal` 遇假 signal 抛错**：宿主 ctx 里的取消句柄不一定是真 `AbortSignal`，无 `addEventListener` 时整次工具调用被抛掉。现当「不可取消」处理。
- **修 P3 收藏只能看前 50 条**：固定切片且无翻页，第 51 个收藏永久不可见。现 `limit/offset + hasMore`。
- **修 P3 未报数字填 0**：`trimmed()` 的 `score/pv/favorites` 走 `num()` 默认 0 —— 0 分会显示成「踩」、0 浏览会被当成「没人用」。现 `optNum()` 省略。
- **修 P3 包装层 try/catch 覆盖不全**：刷新调用与刷新后的第二次 `execute` 都在 try 之外，抛错直接逃到宿主（模型只看到「工具崩了」）。现两处都收口成结构化失败。
- **修 P3 工具 `cancelTimer` 泄漏**：`cancelOut` 的 400ms 定时器是匿名闭包变量，成功收口后仍会到点再调一次 `finish`（只靠 `settled` 兜住）。现纳入 `cleanup`。
- **修 P3 排队文案硬编码**：「等待超过 30 秒」写死，且把「忙」贴成额度提示（`FREE_QUOTA_HINT`）会把用户引到完全错误的动作上。现按真实阈值拼秒数，并去掉额度 hint。
- **修 P3 `flattenMessages` 回退到上一轮问题**：只过滤后 `turns` 里的最后一条 user，一旦那条被跳过（空文本 / harness 注入）就静默用**上一轮的问题**当本轮问题。现只有原始最后一条 user 真的进了上下文才算本轮问题，否则宁可不猜。
- **修 P3 `usage` 的 `used` 塞进 raw token 数**：宿主契约里 `used` 是 **0–100 百分比**（份额计算/进度条），`amount/limit/unit` 才是窗口自己的计数。旧版把 `tokens_weighted` 直接塞进 `used` → 进度条爆表。现百分比进 `used`、token 数进 `amount/limit/unit`（数据一点没丢）。
- **修 P3 最终文本与已推增量对账**：最终 `text` 与已推 `pushedBuffer` 既不是前缀也不是后缀时会重复整段拼接；现按「前缀/后缀/去空白前缀」三种关系精确补齐，只补差量。
- **修 P3 积分窗口把「池分组键」当单位**：`/uc/point/summary` 的 `balanceUnit` 实测是 `"30000"` 这类分组键（`activityUnit` 同为 `"30000"`、`paidUnit` 为 `"0"`），不是单位名 —— 旧版照抄进 `unit`，卡片印出「30 30000」，宿主按余额排序时也会把它当不同单位的钱包。现单位固定 `point`，并把真正有用的 `nearestExpireTime` 接成 `resetsAt`（48h 到期积分）。
- **修 P3 `sameStorePath` 只比全等**：符号链接/不同分隔符写法会被判成「不是同一路径」，导致会话文件被写到第二份位置。现再按 basename 兜一层。

**已知遗留（下一轮）**：① WS 桥尚无全局 deadline，`gateWait + deployWait + timeout` 叠加可能超宿主 55s 预算（llm 侧未透传这几个参数）；② 二进制/非 JSON 帧仍按「丢弃」处理，只记录不解析；③ 多模态输入里的 image block 仍被静默丢弃（模型看不到图）；④ `capabilities action=set` 只靠 `expectedConfigRevision` 防并发，没有 `confirm` 门；⑤ `budgetMs` 仍只有 `publish` 消费；⑥ `store.accountSession` 的指纹在 `userId` 与凭据哈希之间切换，宿主改写 `metadata.userId` 后旧会话文件会读不到；⑦ `json-cache` 返回缓存对象本身（调用方可改到缓存）且会把 `found:false` 缓存 2s。

## 1.3.2 — 2026-12-11

**宿主契约对齐版**：直接从 `magpie.exe` 内嵌的 host.js 读出续期/登录的真实调用形状，逐条对照插件实现，修掉 1 个 P0（续期从未生效）+ 3 个 P1 + 6 个 P2/P3。154/154 单测绿（新增 `tests/refresh-contract-132.test.mjs` 4 条）+ `scripts/check.mjs` 离线通过。

- **修 P0 自动续期对 vibex 从未生效**：宿主 `renewAt()` 只给 `type:"oauth"` 且 `expires>0` 的账号排程，而 `save()` 的判定是 `"refresh" in result`。旧版登录结果只带 `key`，落盘成 `type:"api"` → 宿主的调度续期与 `keepSignedIn` 一次都没跑过（只剩插件自己的保活）。现网页令牌账号的结果带 `refresh`（真 refresh_token，没有就用 access 本身，实测 Bearer 照样能续）与毫秒级 `expires`。本机 `plugin-auth.json` 里 vibex 记录确实是 `type:"api"`、无 `expires`、无 `refresh`——即这条链路上从未写过 oauth 形状。

- **修 P0 续期签名用错**：宿主 `renewLocked` 调的是 `provider.auth.refresh(记录对象, provider)`，**不是** `refresh(getAuth)`。旧实现把它当函数调用 → `record is not a function` → 每次续期失败。现兼容两种形态（函数则先 await 取记录），并用记录本身取令牌/账号。
- **修 P0 续期返回不带 `expires`**：宿主拿 `expires` 算下次续期点，缺失时 `renewAt` 返回 0 → 每个请求都来续一次（轮换型 refresh_token 会被烧穿）。现成功路径统一经 `withExpires()` 补毫秒到期时间；**失败**路径仍返回 `undefined`，让宿主走 `failedRenewal` 的指数退避（不谎报续期成功）。
- **修 P1 两条粘贴登录宿主自己弹框**：`keyAsked()` 要求 api 型方法同时有 password prompt 才由插件接管，否则宿主弹自己的 key 框、答案从 `key` 参数进来，`authorize` 收到的 `inputs` 是空的。现已给两条粘贴方法补 `prompts:[{type:"password"}]` 并兼容 `inputs.token ?? inputs.key`。
- **修 P1 空白 apiKey 抹掉已铸 key**：登录写盘 patch 原来无条件写 `apiKey: backupApiKey`，备份为空时把刚铸好的 key 覆盖成空串。现只在有备份时才写。
- **修 P1 工具路径读错目录**：`buildTools()` 没接 `options.directory`，工具与 `auth.refresh` 用的不是同一个会话目录，`plugin-auth.json` 里留着 key 但工具侧永远读不到 refresh_token。现已透传。
- **修 P1 `flattenMessages` 截断丢问题**：超长时原来 `slice(0, MAX)` 从**头部**切，被砍掉的正是末尾的「用户：<本轮问题>」——system 很大时模型答的是上一轮。现优先丢历史、再压 system，本轮问题永远留在尾部。
- **修 P1 `sendPrompt` 不重置帧状态**：busy 重发/重连时 `turnStarted`、`textBlockOpen`、`deltaText` 仍是上一轮的值，新一轮 `message_start` 之前的 delta 会被当本轮内容累计，用户看到两轮正文粘在一起。现每次 prompt 前重置；`send()` 改为返回布尔，连接已断时不再谎报「prompt 已发出」。
- **修 P2 `provider.models` 预算超宿主 `listWait`**：目录请求写死 20s，冷启动必超时 → `out.late`，宿主不采用这次结果（首装用户看到空/旧目录）。现按钩子预算 6s 请求，并在调用方已取消（`ctx.abort`）时直接回兜底目录不发网络。
- **修 P2 共享 inflight 继承首个调用者的 signal**：一个调用方取消会把所有等这份目录的调用一起 abort（别人莫名拿到兜底目录）。现共享请求只用内部预算，取消只在调用入口生效。
- **修 P2 保活只续第一个账号**：`tick` 原来只读 `accountKeys()[0]`，多账号进程里其余账号永不续期。现遍历全部账号，每个账号独立 try/catch。
- **修 P2 `freeCodingEntries` 忽略 region**：免费模型条目的 `api` 永远指向默认域，切到海外域时 URL 还是国内。
- **修 P2 登录后 `userId` 缺失**：粘贴令牌分支的 `userId` 只取验真返回值，验真没回时为空 → 分会话无账号作用域、收养闸会误拒。现回落到 JWT 的 `sub`。
- **修 P2 配额错误大小写敏感**：`/QUOTA|TOKEN_LIMIT|BUDGET/u` 是小写敏感，上游回 `quota_exceeded` 就掉到 502（触发 failover+重试）。现 `/iu`。
- **修 P2 412 重试条件**：加 `!result.promptSent`——prompt 已发给 app 后再重试会把同一轮问题再跑一遍（重复扣额度、会话里两条相同提问）。
- **修 P2 非流式响应体无看门狗**：200 但 body 涓流挂死时 `mapped.text()` 无限等（SSE 分支早有看门狗）。现同一 `idleTimeoutMs` 兜底，到点 504+`kept`。
- **修 P3 `resetsAt` 被 `str()` 变成字符串**：宿主 `when()` 只对数字做秒→毫秒换算，字符串 epoch 会 `Invalid Date` → 重置时间整条丢失。现统一成数字毫秒。
- **修 P3 `request()` 仍可能抛**：`timeoutSignal()` 的 `addEventListener` 在 try 之外、`response.status` 在 catch 里访问——非标准 signal / 非 Response 的 fetch 桩会让它抛出去，破掉「永不抛」的承诺。现两处都收口。
- **修 P3 `credentials()` 的 `??` 链**：`auth.key` 是空串时短路成空、不去看 `access`，老记录会被误判未登录。现改 `||` 链。
- **修 P3 `cancel` 监听器泄漏**：宿主 signal 上挂匿名监听器且永不摘除（长会话越积越多）。现具名并在终态摘除。
- **修 P3 `APP_DELETING` 只清 `metaCache`**：并发池候选表 `appPoolCache` 里还留着已删除的 app，下次挑 app 又选中它。现一并剔除。
- **`deployWaitMs` 透传**：`codingChat` 内部的重试原来一律按默认 150s 判定，外层被取消后里层还在重连。现已透传（llm 会把它压进宿主 55s 预算）。
- **自检脚本放行 app id**：`app-<32hex>` 是上游 app id 形状（示例/错误文案必然出现），不再误报为 API Key。

## 1.3.1 — 2026-12-11

自动续期的**审计修复版**：1.3.0 的续期方向对，但三只独立审计代理交叉核对出 5 个 HIGH + 6 个 MEDIUM 缺陷，全部在本版修掉。150/150 单测绿（新增 `tests/renew-131.test.mjs` 12 条）+ `scripts/check.mjs` 离线通过。

- **修 HIGH 单飞键串号（最严重）**：`ensureFreshWeb` 旧版单飞键是 `fp`（无账号作用域时为空串），且 1.3.1 修前版本还退化成 `seed` 尾段——JWT 尾部是签名，同签名/同前缀会把**别的账号**正在续的那把令牌当成本账号的续期结果返回（实测：分会话里已有更新令牌时，宿主 refresh 被降级回旧令牌）。现改为 `目录|账号指纹|完整 seed`，并在返回前过**收养闸**。
- **新 `adoptable()` 收养闸**：候选令牌必须 ①≠现有令牌 ②带 `sub` 且与账号作用域一致 ③`exp` 不得比手上那把更小。单飞复用 / 60s 复用 / 服务端续期三条路径统一过闸，杜绝令牌降级。
- **修 HIGH 保活绑死第一个账号**：`startKeepalive` 旧版用单个 `globalThis` 定时器闭包捕获首个 `directory/fetchImpl`，多账号/多目录进程只会续第一个账号。现改为按 `directory` 分装的注册表 + `stopKeepalive()`。
- **修 HIGH `globalThis` 裸键**：`__magpieVibexKeepalive` / `__magpieVibexRenewTasks` 改为命名空间键（`magpie.vibex.*`）并校验 `instanceof Map`，别的插件占用同名键不再让 `unref`/`Map` 操作抛。
- **修 HIGH 工具路径不续期**：`llm.credentials()` 的无 `getAuth` 分支（工具调用）旧版完全跳过 `ensureFreshWeb`，第一次工具调用必然拿过期令牌先失败一次。现已接上，并优先读本账号分会话的最新令牌。
- **修 HIGH 登录不存 refresh_token**：`successOf()` 旧版只写 `webToken`，48h 窗口要等到「剩 30min 首次续期」才成立。新 `seedRefreshToken()` 在登录/导入成功时立刻铸一枚并落盘（一次请求，失败不阻塞登录），且登录返回值同步用服务端新铸的 access。
- **修 MEDIUM 写盘失败谎报**：三条续期路径旧版忽略 `writeSession` 返回值——内存以为换过、磁盘仍是旧令牌，下次再续又消耗一次轮换。现落盘失败一律回旧令牌。
- **修 MEDIUM 双域瞎重试**：实测两域共用同一鉴权层（无 Authorization→403 `TOKEN_MISSION`，伪 Bearer→412 `TOKEN_INVALID`，换域结果一致），旧版遇 412 仍跨域再打一次且丢掉首域证据。现只在**非鉴权失败**（网络/超时/5xx/维护）时换域，并保留首域 `host/json`。
- **修 MEDIUM `plugin.refresh` 写宿主记录**：旧版把 `vibexRefreshToken` 塞进合并 metadata，会被宿主写进 `plugin-auth.json`，与「不写 plugin-auth.json」的说明矛盾。refresh_token 现在只落插件自有分会话。
- **修 MEDIUM `refreshWebToken` 文案误导**：旧版只扫本机浏览器，refresh_token 明明有效也报「本机浏览器里没有可用登录态」。现服务端续期优先（`source: "server-refresh"`），失败才扫浏览器，并按实际原因给文案。
- **修 MEDIUM 过期无 refresh 徒劳请求**：access 过期 >5min 且没有 refresh_token 时直接返回（服务端必 412），省两次无用往返。
- **`src/renew.mjs` 注释按实测收紧**：`/uc/token/refresh` 只认 `Authorization: Bearer <seed>`，body / `grant_type` / `rh-client-type` / method 均不参与鉴权。
- **文档**：`docs/KNOWN_ISSUES.md` 补 `epoch` 轮换语义——外部浏览器刷新会让本地副本立刻失效，即使本地 `exp` 未到；「48h 窗口内续过一次就无需浏览器」只在没人抢先用同一账号刷新时成立。

## 1.3.0 — 2026-12-11

自动续期版：**不再需要每天点浏览器**。发现 RH 站点存在 `/uc/token/refresh`（www 与 vibex 双域实测都挂同一套），Bearer 带有效 access 或 refresh_token 即回新 access（+24h）与新 refresh_token（+48h）；每次续期滚动刷新 48h 窗口，只要插件在窗口内跑过一次即可无限续。137/137 单测绿（新增 8 条 renew-auto）+ `scripts/check.mjs` 离线通过 + 真令牌活体验证。

- **新 `src/renew.mjs`**：`serverRefresh()` 双域兜底（www 失败换 vibex，失败如实 `ok:false` 不抛）；`ensureFreshWeb()` 请求路径提前量（剩 <30min 续、单飞去重、sub 归属闸、写回分会话并保留 apiKey）；`startKeepalive()` 进程内单例定时器（30min 巡检，剩 <12h 续，unref 不拖宿主退出）。
- **接三条触发点**：`llm.credentials()` 每次取凭据顺手续；`llm.freshWebToken()` 遇 412 服务端续期优先，旧的浏览器 leveldb 路径仅作兜底；`plugin.auth.refresh()` 宿主调度续期同样服务端优先。全部只写插件自有 `vibex-session-<fp>.json`，不碰 `plugin-auth.json`。
- **实测**：旧 access exp `2026-12-12T07:21:42Z` → 服务端续期后 `2026-12-12T07:54:34Z`，同时首次落盘 `refreshToken` exp `2026-12-13T07:54:34Z`；用 refresh_token 作 Bearer 再次续期成功（证明 48h 窗口自举）。

## 1.2.2 — 2026-12-11

全面自检（第二轮，覆盖 tools 功能面 + 凭据/额度/传输层）后的缺陷修复版。129/129 单测绿 + `scripts/check.mjs` 完全离线通过。本轮重点是一个 P0 凭据泄漏与两个 P1 数据丢失/静默失效。

- **修 P0 凭据泄漏（needToken）**：14 个 `clientFor` 工具的「未登录」分支旧版把 `currentCredential()` 完整对象（含明文 `apiKey`/`webToken`）塞进 `account` 返回体，直接进模型上下文。改为只回白名单身份字段（`accountKey/userId/name/plan/chatReady`），密钥绝不外露。
- **修 P1 api_key 写盘假成功**：`create`/`reset` 旧版不检查 `writeSession` 返回值——完整 key 上游只回一次，写盘失败仍报 `ok:true`「对话已可用」，key 永久丢失（reset 更重：旧 key 已废、新 key 没存）。改为写盘失败如实 `ok:false` + 重试指引；`refreshWebToken` 写盘同样检查。
- **修 P1 publish 吞鉴权失败**：静态策略/URL 能力/就绪度的 `reason:"auth"` 旧版被吞成 `ok:true` 内嵌 null/error，包装层 `isAuthFailure` 见 `ok:true` 放行，412 令牌轮换后永不刷新自愈。改为鉴权失败如实 `fail()`（`ok:false`+`reason:auth`），触发刷新重跑。
- **修 P2 刷新+重跑超预算**：包装层刷新按剩余预算收紧验真超时，重跑按 `remaining` 钳制 `budgetMs`，不再「刷新 30s + 重跑 30s」超宿主 55s 硬限。
- **修 P2 generate 大结果不设防**：`query` 的 `results`/`raw` 与 `submit` 的 `raw` 经 `capPayload` 截断（默认 8k/2k 字符），base64 图像/音频不整块进上下文；status/taskId 缺失补一句话根因。
- **修 P2 favorites 默认写**：传 `appId` 不传 `action` 旧版默认 `add`（PUT 写），与 schema「默认 list」不符；改为默认 `list`，未知 action 显式报错。
- **修 P3 412 误判**：`isAuthFailure` 的 `412` 锚定为码前缀（`412:`），不再命中 appId/计数里的 "412"（app-412、1412）触发无意义刷新。
- **修 P3 凭据分类分歧**：`store.readCredential` 改用 `auth.mjs` 同一个 `isJwt`（三段各 ≥8 字符），消除「store 认 web、loader 认 apiKey」的分类不一致。

**测试**：120 → 129（新增 round4-fixes 共 9：P0 泄漏 / P1 写盘失败+对照 / P1 publish 静态+就绪度鉴权 / P2 favorites 默认 list+未知 action / P2 generate 截断 / P3 412 锚定）。

**留档未改（有意设计或低危，见 KNOWN_ISSUES ⑳）**：`fetchCatalog` 共享 inflight 绑首个调用方 signal（P2，宿主 55s abort + 30s 失败短缓存兜底）；gallery 共享缓存用首调用方 token（公开数据、auth 失败不落缓存）；部分工具非鉴权降级 `ok:true`+null 无 `degraded` 标记；`pickBrowserToken` 同步全量扫 leveldb。

## 1.2.1 — 2026-12-11

1.2.0 留档项收尾版（取消后悬挂 / SSE 跨块 / 登录备份目录），120/120 单测绿 + `scripts/check.mjs` 完全离线通过 + 网关取消竞态活体复测（3 轮取消后下一请求全 200、零 90s 悬挂、零跨回合污染）。

- **修取消后下一请求悬挂（⑲）**：`cancel` 帧并不保证服务端立刻停轮——prompt 已发出后 `aborted`/`timeout` 的 app 记 90s 冷却、`busy` 失败记 20s 冷却（`appCooldowns` 挂 `globalThis` 共享）；`codingChat` 调度优先避开冷却中的 app（`ready = idle && !cooled`），全冷却时挑冷却最早到期的，成功一轮即解除。实测取消后下一请求从「悬挂 90s 撞回合锁/静默排队」降到正常返回。
- **修网关 SSE `[DONE]` 跨块误报截断**：`wrapGatewaySseIdle` 旧版只留 6 字符 tail，`data: [DONE]`（12 字符）跨块被截断就认不出，正常完成被误注入 `vibex_gateway_truncated`；改为保留最后一条不完整行（封顶 64 字符），跨块 `[DONE]` 正确识别。
- **修登录备份固定落 CONFIG_HOME**：`successOf`/`autoChatKey` 旧版 `writeSession(undefined,…)` 无视宿主插件目录；改为透传 `options.directory`，备份与 tools/usage 写同一份会话文件（`vibex-session-<fp>.json`）。

**测试**：116 → 120（新增 round3-fixes T1/T1b/T2/T3 共 4）。

## 1.2.0 — 2026-12-11

全面自检后的缺陷修复版（核心层 + tools 层），110/110 单测绿 + `scripts/check.mjs` 完全离线通过 + 网关 E2E 实测（免费流/非流 200、5 并发全 200 零 502、取消竞态后下一条干净 200、付费 429 文案命中网关 creditWords/brokeWords 立即透传）。

**核心层（llm / ws-bridge / usage / methods / plugin / session / store / http）**
- **修流式宽限期被上游早错误盖掉（N3）**：免费桥 `error`/`result.is_error` 帧经 `onUpstreamError` 永久清掉 role 宽限定时器，不再「3ms 假 ✓ 后 20s 才取消」；流式 `upstreamErrored` 一旦置位不再重 arm。
- **修取消竞态 502**：`cancelPending` 守卫——cancel 已发出后只认 cancel 自己的收尾或真实成功，服务端「nothing to cancel」/迟到错误帧不再盖掉超时真因；abort→499+kept、busy→503+kept（不再误判 429 触发网关指数重试）。
- **修多文本消息回合重复吐字**：`turnText`/`sawDelta` 升为回合级，`message_start` 不重置；流尾去重（`startsWith` 补尾巴，否则补全文）。
- **修 app 池闸门泄漏**：`codingChat` 用 `heldGateKey` 跟踪，`APP_DELETING` 换 app 先释放旧闸再抢新闸；`createPooledApp` 单飞（`globalThis` 共享，无调用方 signal）+ 重取真实 `host_ip` meta；`accountKeyOf` 用 JWT `sub`（缺省 token 尾 24）隔离池/切模型记录。
- **修网关 200 业务信封当成功**：`normalizeGatewayResponse` 解 200 JSON 信封（bizFail→真实 400–599，缺省 502；quota→429+`BALANCE_HINT`+`Retry-After:60`；`wantsStream`+choices→折 SSE）；SSE 走 `wrapGatewaySseIdle`（只认 `data:` 续期、`[DONE]` 主动 cancel、空闲错误帧）。
- **修网关首字节挂死**：`gatewayFetch` TTFB `Promise.race`→504+kept；`mapGatewayError` 保留上游 `Retry-After`。
- **修额度文案不命中网关**：免费 quota 错误拼 `FREE_QUOTA_HINT`（含「余额不足/充值」），网关 `failCredit` 立即透传不指数重试（A3/N5）。
- **修 usage 缺数画 0**：`openAiUsage` 无有限 input/output 返 null；`completionPayload` 条件 usage；积分缺余额省略 display（used-omit-never-0）。
- **修 usage 串号/连坐取消**：缓存/单飞挂 `globalThis`；`raceCancel` 调用方 signal 只取消自己（A 取消不连带 B）；403→kept+note、200+412 信封→kept+note；会话令牌按账号指纹优先。
- **修 N4 账号隔离**：`credentials()` `key??access??apiKey`+userId；`getAuth` 存在且无凭据→空（不回落 store/`keys[0]`）；`freshWebToken` 归属校验（expected≠got→null）；`ensureApiKey` 按指纹单飞。
- **修 refresh 钩子形状**：只续网页令牌、账号作用域、归属校验、返回 `{key,access,metadata}` 无 `type:"success"`、瞬态→undefined；`provider.models` 目录回落标 `FELL_BACK`。
- **修登录备份/升级**：`successOf` 写完整会话备份（webToken+apiKey+userId+name 按指纹）；`verifyFast` 8s 预算 abort 输家；SSO 基线扫描挪 callback；paste-web-token 后台升级 chat key；paste-api-key 去身份缝合。
- **修会话指纹隔离被 env 豁免**：`sessionPath` 的 `VIBEX_SESSION_FILE` 覆盖只换基名，带指纹仍分文件（多账号不串号）。
- **修凭据读取**：`readCredential` `key??access`；`currentCredential` 幽灵 key（未命中账号）→null；`rh-key` create/reset 兼容 `data` 为字符串或 `{apiKey}`；`verifyWebToken` wallet+profile 并行。
- **修传输层**：`numMs` 数值化超时；`timeoutSignal` 移除监听防泄漏；`request` body 读取守卫；`fetchCatalog` 透传 signal + 回落标记；`toModelEntry`/`modelEntries` 透传 `discountRate`→`rate`。
- 超时参数化：`idleTimeoutMs`（默认 60s）/`firstByteMs`（stream 120s / 非流 120s）经 `createLoader` 透传；`package.json magpie.options` 暴露 region/rhApiKey/timeoutMs/idleTimeoutMs/firstByteMs 编辑器示例。

**tools 层（tools / vibex / json-cache / check / docs）**
- **修收藏写错端点**：favorites add 改 `PUT /gallery/favorites/{id}`+`{source:"gallery"}`（上游逐字核对）。
- **修 account 缺数画 0**：`optNum()` 厂商未报一律省略（points/cash/tokens/usedPercent/costYuan）。
- **修鉴权刷新重试无预算**：总预算 45s（`ctx.budgetMs` 可覆盖），刷新耗时计入，剩余 <5s 返首次结果+`retrySkipped:"budget"`。
- **修 publish 串行慢/假成功**：policy/urlCapability 按指纹 TTL 5min 缓存；slugCheck 并入三路并行；每轮 timeout 按剩余预算钳制；预算耗尽→`ok:false+timed_out:true`+部分数据。
- **修缓存不共享/连坐取消**：gallery/json-cache 挂 `globalThis`；共享 fetch 重建无调用方 signal 的 client，各调用方 `raceSignal` 竞速。
- **修多账号工具串号**：16 个用凭据工具加可选 `account_key`，透传 `currentCredential(directory, account_key)`。
- **修工具名带前缀**：17 工具全改短名（account…generate），宿主自加 `magpie-vibex_` 前缀；check 加「不许 vibex_ 前缀」断言。
- **修 generate endpoint 注入**：拒绝路径遍历/绝对 URL/反斜杠（`^[\w.-]+(?:\/[\w.-]+){1,2}$`+显式拒 `..`，兼容上游版本点号/三段端点）。
- **修杂项**：industry 枚举补 `iot`（13 值）；app_action 文案删 `stop`；apps/app_source/comments/activities limit `Math.max(1,…)`；`openApiBizError` 豁免 0/200；models 透传 signal；vibex 网络/超时错误保留传输层真因。
- **新增动作（契约逐字核对，各配离线测试）**：`app_action rollback`（commit 必填）/`remix`；`capabilities set`（乐观锁 expectedConfigRevision）；`comments post`。工具总数保持 17。
- **check.mjs 重写为完全离线**：stub fetch 注入（拦下 GET /v1/models、POST createConsumer 两次真实网络意图）；icon base64 解码 XML 良构校验；工具数 ===17；真令牌检测覆盖任意 alg JWT+32 位 hex key（排除声明合成夹具）。
- 文档：README 删 screenshot 引用、展示名「Free·GLM 5.2」、loader 描述更正、新增 generate 音频/3D 覆盖与 Backlog；MODELS/KNOWN_ISSUES/ACTIVITIES 同步。

**第二轮复核修复（发布前再审发现的回归/残留，各配回归测试）**
- **R1（P1 回归）修 JWT 污染 apiKey 槽**：`successOf` 完整备份只在 `credentialKind(chatKey)==="apiKey"` 时写 `session.apiKey`（web-token 源 JWT 绝不写进 apiKey 槽）；`llm.credentials` 加 `cleanApi` 防御（历史备份/缓存里的 `eyJ…` 一律视为无 key）——否则网关拿 JWT 当 Bearer 出网必 401，且 truthy 假 key 堵死 `ensureApiKey` 自愈。
- **R6（P1）修 tools 刷新不验归属**：`refreshWebToken` 收养前强制双方 userId 已知且相等（与 `llm.freshWebToken` 同判据），浏览器登录的是 B 时拒绝写进 A 的分会话，不串号烧错账号额度。
- **R2（P2）修 refresh 覆盖顶层 API Key**：混合账号（顶层真 API Key + metadata.vibexToken）只续 metadata 网页令牌，不用 JWT 覆盖顶层 key/access；归属闸对齐 llm（双方 userId 必须已知且相等）。
- **R3（P2）修网关超时不 abort 输家**：`gatewayFetch` 自建 AbortController 合并调用方 signal，超时真正掐掉底层 fetch（停止上游继续生成计费/连接悬挂），返回 504+kept。
- **R4（P2）修网关 SSE 截断假成功**：`wrapGatewaySseIdle` 上游中途断开/提前结束且未收 `[DONE]` → 注入 `vibex_gateway_truncated` error 帧再收尾，不让半截正文静默记 200。
- **R5（P2/N6）修网关空正文假成功**：`sseFromGatewayCompletion` 与非流式两路对「无 content 且无 tool_calls」的 200 完成体 → 502 `empty_content`（免费通道已有守卫，网关通道补齐）。
- 低优先残留同批清：重建 SSE Response 删 `content-encoding/content-length`（fetch 已解码，gzip 标记骗客户端）；`openAiUsage`/`buildWindows` 显式 null/空串视为「厂商未报」（`Number(null)=0` 不再误画假 0）；app 池拉取失败回落短 TTL 30s（不锁死并发池 60s）；`sessionPath` env 基名非 `.json` 也追加指纹后缀；busy 超时注释 429→503 对齐实际。

**测试**：69 → 116（新增 core-fixes 14、ws-bridge multimsg、tools-fixes/publish/gallery-cache/actions 23、round2-fixes R1–R6 共 6 等）。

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
