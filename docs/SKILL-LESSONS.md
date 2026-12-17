# magpie-vibex 对 dsh-plugin-dev 技能的反哺（N1–N6）

> **1.5.0 更新**：免费通道的文本工具桥已删除。本文 N1–N6 的应用池/激活/宽限/指纹经验仍适用；任何“把模型文本 JSON 转成客户端 `tool_calls`”的做法不要再参考。

> 本文件是插件作者从 1.1.4 → 1.1.11 实战中提炼、已整合进 `dsh-plugin-dev/references/battle-tested.md` 的 N 章坑位。随插件发布，方便任何 fork / 审计者直接看到「哪些坑是这套代码独有的、技能原先没有的」。

## N1 · 服务端「1 会话 = 1 回合锁」时，GUI 并发探测必须配应用池（🔴 灾难级：GUI 全红）

- **现象**：插件供多个模型，GUI/网关同时探测每个模型时 4/5 红 ✕，toast `429 免费通道同账号串行排队超时（30秒）`；串行探测却 5/5 200 真文本。
- **根因**：上游编码通道的回合锁（`SOURCE_TURN_RUNNING` / `session busy`）粒度是**每个 app/会话**，不是每账号。插件把账号下第一个 app 当唯一通道 → 并发请求全抢它 → 后到的排队 30s。技能 §4 原只说 `maxConcurrency` 默认 1，没覆盖「同一 provider 下多个实体各自可并发 1、插件需按实体池化」这层。
- **正确写法**：`fetchAppMetas()` 列全部可用实体（跳过 `not_created`/`deleting`，`running` 优先）；并发请求按「当前闸门空闲的实体」抢占；池未满且全忙时按需 `createDefaultApp()` 补一个，上限与 GUI 一次探测模型数对齐（`MAX_PARALLEL_APPS=5`），建好常驻复用；实体全忙才排队，上限 120s，到点返 503+`X-Magpie-Sign-In:kept`（瞬时），别返 429（会误判额度/配额）。池按账号缓存 60s 挂 `globalThis`。
- **实证**：修复前账号只有 1 个 running app + 1 死，4/5 红 ✕；修复后建满 5 个 app，并发 5/5 真文本（deepseek 19.1s / doubao 36.4s / glm 53.6s / qwen-flash 64.2s / qwen-max 82.1s）。commit `4840d70`。

## N2 · 上游模型「未激活」异步生效，一次 PATCH 后立刻重试仍失败（🟠）

- **现象**：某模型首调 `400 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED`；PATCH `/llm-provider {llm_test:true}` 后马上重试还是同样错误；约 3-10s 后再试才成功。
- **根因**：`llm_test:true` 触发服务端**异步**激活代理路由，PATCH 200 只代表请求受理，不代表路由已就绪。
- **正确写法**：失败后做退避重试循环（3 次、间隔 3s），每次重发 PATCH+prompt；只对 `MODEL_UNSUPPORTED` 类错误重试，别对鉴权/额度重试。同实体同模型 60s 内缓存 PATCH 结果避免每请求一次 RTT，但 `MODEL_UNSUPPORTED` 命中时立即失效缓存。

## N3 · 慢模型的 role 宽限帧：探测 ✓ 与「假 ✓」的分界（🔴）

- **现象**：模型 15-85s 才出首个真实 token，GUI ~23s 探测超时 → 红 ✕；但若一返回 200 SSE 就先发 role 帧，又会把上游「马上失败」的请求假报 ✓（A1 头号灾难）。
- **正确写法**：两阶段判断——prompt 已被服务端真正接收后启动 `graceTimer=3000ms`；首个真实 delta 到达立刻发 role；宽限期内收到上游错误则清 timer、不发 role、走真实状态码；宽限期满无错才发 role。等价于「确认握手成功 → 3s 宽限 → 乐观 role」，不是「连接成功就 ✓」。与 A1 两阶段流叠加。
- **实测**：role 帧从「等满生成 160s 级」降到 promptSent+3s；早期错误仍先于宽限 → 如实 ✗。

## N4 · 多账号「第一个账号」取凭据 = 静默串号烧额度（🔴）

- **现象**：账号 A 登录后插件正常；导入账号 B 后，B 的请求实际走 A 的 token / API key，烧 A 额度。
- **根因**：凭据池 `accountKeys(store)[0]` + 全局单文件 session + loader 没拿到 `getAuth()` 的账号记录。
- **正确写法**：`currentCredential(directory, accountKey)` 精确选号；按凭据指纹（userId，缺省 SHA-256 前 16 位）分 session/metaCache/连接池/切模型记录文件；loader 以 `getAuth()` 记录为唯一真源，全局 session 仅同指纹收养；写 session tmp+rename 原子、0600。

## N5 · 额度错误必须拼进文案，才能命中宿主 creditWords（🟠）

- **现象**：上游报 `FREE_LLM_QUOTA_EXCEEDED`，插件却回 502；网关按 429 重试的分支永远不触发。
- **根因**：网关按错误体文案分类（creditWords + brokeWords），只改 `reason:"quota"` 不改 error 文案没用。
- **正确写法**：判定 quota/free-limit 时把厂商原文 + 本地提示（「今日免费额度已用完，明天 0 点重置或切 pro」）拼进 `error.message` → 429 + `Retry-After:60`。**厂商没报的 used/limit 不填 0**。

## N6 · 非流式空正文 = 假 ✓，`provider test` 会骗人（🔴）

- **正确写法**：非流式 `str(result.text)===""` → 502 `empty_content`；流式首字节前失败走真实状态码，不吞成 SSE 200。

---

## 已整合进技能的具体位置

| 文件 | 变更 |
|---|---|
| `dsh-plugin-dev/SKILL.md` | 坑库 126→132 条、交付自检 57→62 项，§9 表格加 N 章说明 |
| `dsh-plugin-dev/references/battle-tested.md` | 统计总览加 N1–N6、正文新增 N 章、自检清单加 5 条勾选项、元信息增补记录 |

这 6 条是**原技能没有、由本插件实战补出**的模式；其余 126 条均已在技能内（错误码分层/两阶段流/看门狗/usage used 铁律/能力声明闸门等），本插件只是应用与验证。
