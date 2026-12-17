// VibeX 站内「AI 写代码」WebSocket 桥：吃每日免费加权额度（lite 档），不花钱。
// 协议全部来自 2026-12-10 本机实测（wss://vibex.runninghub.cn/app-ws/<app_id>/ws）：
//   init_root -> ready -> new_session -> (约1.2s 或 session_info) -> prompt
//   输出 claude_event(stream_event/content_block_delta/text_delta)，结束认 result（done 不是结束）。
// 铁律：token 绝不进日志/返回值；WebSocketImpl 可注入供测试。

import { API, FREE_PROMPT_CHAR_BUDGET, FREE_QUOTA_HINT, WEB_ORIGIN } from "./context.mjs"
import { decodeJwt, vibexHeaders } from "./auth.mjs"
import { isQuotaText } from "./errors.mjs"
import { describeError, isVibexAuthFailure, num, numMs, request, str } from "./http.mjs"
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { CONFIG_HOME } from "./store.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
// 1.3.3：额度耗尽的分类只写一份 —— 同一条件有两种帧形态（error 帧 / result.is_error 帧），
// 分开判会让其中一条落到 502，宿主把它当「模型坏了」反复指数重试。
function quotaClassify(text, fallbackReason = "server") {
  const body = str(text)
  if (!isQuotaText(body)) return { reason: fallbackReason }
  // 把额度文案拼进 error，让网关 429 体命中 creditWords+brokeWords（failCredit 立即透传，不指数重试）
  return { reason: "quota", hint: FREE_QUOTA_HINT, error: `${body} · ${FREE_QUOTA_HINT}` }
}
const WS_BASE = `${WEB_ORIGIN.replace(/^http/u, "ws")}/app-ws`
const CWD = "/workspace/app"
const PING_INTERVAL_MS = 20_000
const SESSION_SETTLE_MS = 1_200
// H4：空闲看门狗 60s（只在真实 text delta 到达时续期）；首字节看门狗 stream/非流都 120s——
// 免费慢模型（qwen-3.8-max/doubao/glm）首个真实 token 实测 15-85s，非流式 20s 会误杀健康请求。
// M8：app 回合锁 busy 等待自己的独立上限（到点如实 503+kept，不无限排队）。
const IDLE_TIMEOUT_MS = 60_000
const FIRST_BYTE_STREAM_MS = 120_000
const FIRST_BYTE_NONSTREAM_MS = 120_000
const BUSY_WAIT_CAP_MS = 30_000

// 账号键：userId（JWT sub）优先——令牌按 epoch 轮换也不碎片化缓存/连接池；解不出才用 token 尾 24 位。
const accountKeyOf = (token) => str(decodeJwt(str(token))?.sub) || str(token).slice(-24)

/**
 * GET /vc/api/apps 取第一个 app，组装 init_root 需要的 meta。
 * 返回 { ok:true, meta } 或 { ok:false, error, reason? }。
 */
export async function fetchAppMeta({ token, fetchImpl, signal, timeoutMs } = {}) {
  const all = await fetchAppMetas({ token, fetchImpl, signal, timeoutMs })
  if (!all.ok) return all
  const meta = all.metas[0]
  if (!meta) return { ok: false, error: "账号下没有 VibeX 项目，请到 https://vibex.runninghub.cn 新建一个", reason: "no_apps" }
  return { ok: true, meta }
}

// GUI/网关会并发探测多个模型，而「app 回合锁」是 1 app = 1 轮。
// 因此把账号下的所有 running app 作为并行池：每个并发请求占一个 app，池空才排队。
const APP_POOL_TTL_MS = 60_000
// 并行 app 上限：GUI 一次并发探测 5 个模型，每个并发请求占一个 app（回合锁 1 app = 1 轮）。
// 免费通道按 app 池并发；默认 5 与 GUI 一次探测模型数对齐，可用环境变量微调（1–10）。
const MAX_PARALLEL_APPS = Math.min(10, Math.max(1, num(process.env.MAGPIE_VIBEX_MAX_APPS, 5)))
const appPoolCache = (globalThis.__magpieVibexAppPool ??= new Map())
// 1.3.11（效率）：fetchAppMetas 本身过去无缓存无单飞——resolveAppMeta 与 codingChat
// 冷路径背靠背打两遍 GET /apps；GUI 5 并发探测实测 11 次。加 2s memo + 按账号单飞，
// createDefaultApp / APP_DELETING 清缓存时同步作废。
const APPS_MEMO_TTL_MS = 2_000
const appsMemo = (globalThis.__magpieVibexAppsMemo ??= new Map())
const appsInflight = (globalThis.__magpieVibexAppsInflight ??= new Map())
// 1.3.12：代际计数——invalidate 时 +1；在途 GET 回写前比对代际，不一致就丢弃，
// 否则「作废后旧快照复活 memo」，2s 内并发请求再次选中已删 app（审计探针 resurrected:true）。
const appsEpoch = (globalThis.__magpieVibexAppsEpoch ??= new Map())
// 1.3.18：在途 GET 撞上作废时，旧快照虽不写回 appsMemo，却仍会交给调用方——
// codingChat 拿它回写 metaCache（5min）/appPoolCache（60s）会让已删 app 复活。
// 给这种快照打标记，调用方据此跳过共享缓存回写（本轮仍可用，APP_DELETING 分支自愈）。
const STALE_APPS = Symbol.for("magpie.vibex.staleApps")
function bumpAppsEpoch(key) {
  appsEpoch.set(key, (appsEpoch.get(key) ?? 0) + 1)
  // 1.3.13：淘汰跳过有在途任务的账号——否则「bump 后条目被挤出」时 get 回落 undefined，
  // 与捕获值巧合相等，旧快照可回写（>64 账号窄窗口）。在途键全保留时允许短暂超容（受并发数约束）。
  while (appsEpoch.size > 64) {
    let evicted = false
    for (const k of appsEpoch.keys()) {
      if (!appsInflight.has(k)) {
        appsEpoch.delete(k)
        evicted = true
        break
      }
    }
    if (!evicted) break
  }
}
export function invalidateAppsCache(token) {
  const key = accountKeyOf(token)
  bumpAppsEpoch(key)
  appsMemo.delete(key)
  appPoolCache.delete(key)
  // 1.3.12：metaCache（5min）也要清——它指向被删 app 时下一轮免费请求仍白跑一轮 APP_DELETING。
  metaCache.delete(key)
}

// 1.3.21：平台会把空闲容器停机（status_cached 翻 not_created，但 app 条目仍在、created_at 是旧的）。
// 旧版把「全 not_created」一律当新建冷启动的瞬时态只等不唤醒——停机旧容器永远没人 /start，
// 免费通道卡死 503「都在部署中」（实测 2026-12-12：8 个 app 全 not_created、created_at 12-10/12-11）。
// 这里对「创建已久却 not_created」的停机容器主动 POST /start（createDefaultApp 同款端点）：
// fire-and-forget + 按账号单飞 + 冷却，绝不阻塞探测请求；409 APP_LIFECYCLE_BUSY / 客户端超时都视为
// 已触发（服务端会继续部署，实测），只有真鉴权拒绝才如实上报 reason:auth 接上现成自愈。
const APP_WAKE_SLOT = "magpie.vibex.appWake"
const appWakeInflight = globalThis[APP_WAKE_SLOT] instanceof Map ? globalThis[APP_WAKE_SLOT] : (globalThis[APP_WAKE_SLOT] = new Map())
const APP_WAKE_AT_SLOT = "magpie.vibex.appWakeAt"
const appWakeAt = globalThis[APP_WAKE_AT_SLOT] instanceof Map ? globalThis[APP_WAKE_AT_SLOT] : (globalThis[APP_WAKE_AT_SLOT] = new Map())
const WAKE_COOLDOWN_MS = 90_000
// created_at 早于该窗口仍 not_created = 被停机的旧容器（新建冷启动一般 2-10 分钟内就绪）。
const STALE_APP_MS = 10 * 60_000
const WAKE_START_BUDGET_MS = 12_000
// 停机容器 /start 后超过该窗口仍 not_created：不再永久等，自动建一个新项目。
const STALE_REPLACE_MS = 10 * 60_000
const STALE_WAKE_SLOT = "magpie.vibex.staleWakeAt"
const staleWakeAt = globalThis[STALE_WAKE_SLOT] instanceof Map ? globalThis[STALE_WAKE_SLOT] : (globalThis[STALE_WAKE_SLOT] = new Map())
const WAKE_STATE_FILE = process.env.VIBEX_WAKE_STATE || join(CONFIG_HOME, "magpie", "vibex-app-wake.json")
let wakeStateLoaded = false
function loadWakeState() {
  if (wakeStateLoaded) return
  wakeStateLoaded = true
  if (process.env.NODE_TEST_CONTEXT && !process.env.VIBEX_WAKE_STATE) return
  try {
    if (!existsSync(WAKE_STATE_FILE)) return
    const parsed = JSON.parse(readFileSync(WAKE_STATE_FILE, "utf8"))
    const cutoff = Date.now() - 7 * 24 * 3600_000
    for (const [key, value] of Object.entries(parsed ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value >= cutoff && !staleWakeAt.has(key)) staleWakeAt.set(key, value)
    }
  } catch {
    // 状态文件损坏不影响主流程
  }
}
function saveWakeState() {
  if (process.env.NODE_TEST_CONTEXT && !process.env.VIBEX_WAKE_STATE) return
  try {
    mkdirSync(dirname(WAKE_STATE_FILE), { recursive: true })
    const tmp = `${WAKE_STATE_FILE}.${process.pid}.tmp`
    const cutoff = Date.now() - 7 * 24 * 3600_000
    const state = Object.fromEntries([...staleWakeAt].filter(([, at]) => Number.isFinite(at) && at >= cutoff))
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 })
    renameSync(tmp, WAKE_STATE_FILE)
  } catch {
    // 写盘失败只影响跨进程自愈，不影响本次请求
  }
}

// 测试 beforeEach 复位（globalThis 缓存与配套记录同寿命，V6）。
export function resetAppWake() {
  appWakeInflight.clear()
  appWakeAt.clear()
  staleWakeAt.clear()
  wakeStateLoaded = true
}

export async function wakeStoppedApps({ token, fetchImpl, appIds } = {}) {
  const key = accountKeyOf(token)
  const ids = [...new Set((Array.isArray(appIds) ? appIds : []).map((id) => str(id)).filter(Boolean))].slice(0, MAX_PARALLEL_APPS)
  if (!ids.length) return { ok: false, reason: "input" }
  if (Date.now() - (appWakeAt.get(key) ?? 0) < WAKE_COOLDOWN_MS) return { ok: false, reason: "cooldown" }
  let task = appWakeInflight.get(key)
  if (task) return task
  appWakeAt.set(key, Date.now())
  task = (async () => {
    let triggered = 0
    for (const id of ids) {
      const res = await request({
        url: `${API}/apps/${encodeURIComponent(id)}/start`,
        method: "POST",
        headers: vibexHeaders(token, { "content-type": "application/json" }),
        body: {},
        fetchImpl,
        timeoutMs: WAKE_START_BUDGET_MS
      })
      if (isVibexAuthFailure(res.json)) return { ok: false, reason: "auth", triggered }
      // 409（已有 start 在跑）/ 超时 / 网络断：服务端仍会部署，视为已触发。
      triggered += 1
    }
    return { ok: true, triggered }
  })().finally(() => appWakeInflight.delete(key))
  appWakeInflight.set(key, task)
  return task
}

// 1.3.12：共享单飞任务不继承任何调用方的 signal/预算（fetchCatalog 1.3.5 / createAppOnce 同款铁律）——
// 旧版首个调用方的 signal/timeoutMs 原样进共享任务：A 取消 → 未取消的 B 也拿 aborted；
// A 只剩 30ms → 5s 预算的 B 同样 30ms 超时。现在共享任务固定宽超时、无 signal，
// 每个调用方按自己的预算/取消独立竞速。
const APPS_SHARED_TIMEOUT_MS = 30_000
export async function fetchAppMetas(options = {}) {
  const key = accountKeyOf(options.token)
  const cached = appsMemo.get(key)
  if (cached && Date.now() - cached.at < APPS_MEMO_TTL_MS) return cached.value
  if (options.signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }
  let job = appsInflight.get(key)
  if (!job) {
    // 1.3.13：捕获原始值（可能 undefined）并严格相等比对——旧版 ??0 会把「条目被 capMap 淘汰」
    // 误当成「从未作废」（undefined??0 === 0），>64 账号时旧快照可巧合回写。
    // undefined===undefined 仍放行从未作废的账号；bump 后被淘汰 → undefined ≠ 数字 → 保守丢弃。
    const epoch = appsEpoch.get(key)
    job = fetchAppMetasUncached({ token: options.token, fetchImpl: options.fetchImpl, timeoutMs: APPS_SHARED_TIMEOUT_MS })
      .then((value) => {
        // 只缓存成功结果；失败（auth/busy）不缓存，避免把瞬时错误粘住 2s。
        // 任务启动后发生过作废（代际变了）就不回写，防旧快照复活。
        if (value.ok && appsEpoch.get(key) === epoch) {
          appsMemo.set(key, { value, at: Date.now() })
          capMap(appsMemo)
        } else if (value.ok) {
          // 1.3.18：快照可能含已删 app——打标记，codingChat 不得拿它回写 metaCache/appPoolCache。
          try { value[STALE_APPS] = true } catch {}
        }
        return value
      })
      .finally(() => appsInflight.delete(key))
    appsInflight.set(key, job)
  }
  const waitMs = Math.max(1, num(options.timeoutMs, APPS_SHARED_TIMEOUT_MS))
  return await new Promise((resolve) => {
    // 1.3.13：timeout/abort 两路也走 settle——旧版直接 resolve，timer 与 abort 监听器
    // 要等共享任务结束（最长 30s）才清理，长命 signal 上白白挂着闭包。
    const settle = (value) => {
      clearTimeout(timer)
      // 1.3.13：duck-signal 硬化（对齐 http.mjs）——包装对象可能只有 addEventListener 没有
      // removeEventListener，非可选调用会在 resolve 前抛 → 外层 Promise 永不 settle（永久挂死）。
      options.signal?.removeEventListener?.("abort", onAbort)
      resolve(value)
    }
    const timer = setTimeout(
      () => settle({ ok: false, error: "获取项目列表超出本调用预算（共享任务仍在后台进行）", reason: "timeout" }),
      waitMs
    )
    if (timer.unref) timer.unref()
    const onAbort = () => settle({ ok: false, error: "已取消", reason: "aborted" })
    if (typeof options.signal?.addEventListener === "function") {
      options.signal.addEventListener("abort", onAbort, { once: true })
    }
    job.then(settle, (err) => settle({ ok: false, error: str(err?.message || err) || "获取项目列表失败", reason: "network" }))
  })
}

async function fetchAppMetasUncached({ token, fetchImpl, signal, timeoutMs } = {}) {
  const result = await request({
    url: `${API}/apps`,
    headers: vibexHeaders(token),
    fetchImpl,
    signal,
    timeoutMs
  })
  if (!result.ok) {
    return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  }
  // 1.3.6：上游 200 也可能藏 412/TOKEN_INVALID 业务信封（epoch 轮换后本地 exp 未到）。
  // 旧版只看 result.ok → 空 metas 被当「没有项目」→ 拿死令牌 POST /apps 试写、且错误文案不含 412
  // → llm 侧 412 刷新重试永不触发，免费通道瘫痪不自愈。归一成 reason:auth 接上现成自愈。
  if (isVibexAuthFailure(result.json)) {
    return { ok: false, error: "VibeX 登录态无效或已过期（业务码 412）", reason: "auth", status: result.status }
  }
  const json = result.json
  const apps = Array.isArray(json?.apps)
    ? json.apps
    : Array.isArray(json?.data?.apps)
      ? json.data.apps
      : Array.isArray(json)
        ? json
        : []
  // status_cached 实测会翻转：running=容器在跑，created=刚建待部署，not_created=容器没起来（坏）。
  // deleting / not_created 一律跳过——选中 not_created 会连吃 DEPLOY_ERROR。
  const usable = apps.filter(
    (entry) => entry && typeof entry === "object" && !/delet|not_created/iu.test(str(entry.status_cached || entry.status))
  )
  if (apps.length > 0 && usable.length === 0) {
    // 1.3.21：区分「新建冷启动」与「旧容器被平台停机」。后者只等不唤醒会永久卡死 503，
    // 对创建已久的停机容器主动 /start（fire-and-forget，单飞+冷却），再如实报瞬时 busy。
    const now = Date.now()
    const staleIds = apps
      .filter((a) => {
        const t = Date.parse(str(a?.created_at))
        return Number.isFinite(t) && now - t > STALE_APP_MS
      })
      .map((a) => str(a.app_id))
      .filter(Boolean)
    if (staleIds.length) {
      loadWakeState()
      const account = accountKeyOf(token)
      const blockedUntil = staleWakeAt.get(`${account}:blocked`) ?? 0
      if (blockedUntil > Date.now()) {
        return {
          ok: false,
          reason: "blocked",
          error: "VibeX 账号已被限制使用免费编码能力（USER_PERMISSION_BLOCKED）；请改用网关模型，或更换账号"
        }
      }
      const slot = `${account}:${staleIds[0]}`
      const firstSeen = staleWakeAt.get(slot) ?? 0
      let createError = ""
      // 第一次只记录并启动；超过 10 分钟仍 not_created 说明旧容器起不来，自动建新项目。
      if (firstSeen && Date.now() - firstSeen >= STALE_REPLACE_MS) {
        const replaceSlot = `${account}:replace`
        if (Date.now() - (staleWakeAt.get(replaceSlot) ?? 0) >= WAKE_COOLDOWN_MS) {
          staleWakeAt.set(replaceSlot, Date.now())
          saveWakeState()
          const created = await createDefaultApp({
            token,
            fetchImpl,
            timeoutMs: Math.max(5_000, Math.min(20_000, num(timeoutMs, 20_000)))
          })
          if (created.ok && str(created.meta?.host_ip)) {
            staleWakeAt.delete(slot)
            saveWakeState()
            return { ok: true, metas: [created.meta], replaced: true }
          }
          if (created.ok) {
            return {
              ok: false,
              error: "旧容器未恢复，已自动创建新项目；新容器部署中，稍后重试",
              reason: "busy",
              starting: true,
              retryAfterMs: 15_000
            }
          }
          if (created.reason === "auth") return created
          createError = str(created.hint) || str(created.error)
          if (/USER_PERMISSION_BLOCKED|权限.*限制|限制使用/u.test(createError)) {
            staleWakeAt.set(`${account}:blocked`, Date.now() + 24 * 3600_000)
            saveWakeState()
            return {
              ok: false,
              reason: "blocked",
              error: `VibeX 账号已被限制使用免费编码能力：${createError}；请改用网关模型，或更换账号`
            }
          }
        }
      } else if (!firstSeen) {
        staleWakeAt.set(slot, Date.now())
        saveWakeState()
      }
      const wake = await wakeStoppedApps({ token, fetchImpl, appIds: staleIds })
      if (wake?.reason === "auth") return { ok: false, error: "VibeX 登录态无效或已过期", reason: "auth" }
      const waited = Date.now() - (staleWakeAt.get(slot) ?? Date.now())
      const etaSeconds = createError ? 600 : Math.max(30, Math.round((STALE_REPLACE_MS - waited) / 1000))
      return {
        ok: false,
        error: `VibeX 项目容器已停机（not_created），已自动触发启动；预计 ${Math.ceil(etaSeconds / 60)} 分钟内恢复，超时会自动新建项目${createError ? `（自动新建失败：${createError}）` : ""}`,
        reason: "busy",
        starting: true,
        retryAfterMs: 15_000,
        etaSeconds
      }
    }
    // 1.3.3：新建项目后几分钟内必然全部 not_created/deleting，是瞬时态（createDefaultApp 已顺手 /start）。
    // 必须带瞬时的 reason 语义。旧写法不带 reason → codingChat 回落 "meta" → llm 侧没有 meta 分支
    // → 落到 502「该模型坏了」，宿主计入失败率并把它搁置，用户看到红 ✗ 且短时间内不再尝试。
    return { ok: false, error: "VibeX 项目容器都在部署中（not_created），稍后重试", reason: "busy" }
  }
  const metas = usable
    .map((app) => ({
      app_id: str(app.app_id),
      name: str(app.name),
      app_type: str(app.app_type),
      image: str(app.image),
      host_ip: str(app.host_ip),
      // 服务端要的是「容器端口 -> 宿主端口」的对象映射（实测缺了/给数组都报 meta.host_ports required）
      host_ports: app.host_ports && typeof app.host_ports === "object" ? app.host_ports : {},
      created_at: str(app.created_at),
      pocketbase_url: str(app.pocketbase_url),
      running: str(app.status_cached || app.status) === "running"
    }))
    .filter((m) => m.app_id)
  // running 优先（容器已就绪，握手最快）
  metas.sort((a, b) => Number(b.running) - Number(a.running))
  return { ok: true, metas }
}

/**
 * PATCH /vc/api/apps/<app_id>/llm-provider 切编码模型。
 * 免费档实测 provider_id：free-qwen-3.8-flash-next / free-deepseek-v4.1-flash /
 * free-glm-5.2 / free-qwen-3.8-max / "0"（Free-Doubao2.1 Pro）。
 */
export async function switchCodingModel({ token, appId, providerId, llmTest = false, fetchImpl, signal, timeoutMs } = {}) {
  const id = str(appId)
  if (!id) return { ok: false, error: "appId is required", reason: "input" }
  const result = await request({
    url: `${API}/apps/${encodeURIComponent(id)}/llm-provider`,
    method: "PATCH",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    // llm_test:true 会让服务端校验并激活该模型的代理路由（实测 free-qwen-3.8-max
    // 未激活时 prompt 报 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED，激活一次后 false 也通）。
    body: { provider_id: str(providerId), llm_test: Boolean(llmTest) },
    fetchImpl,
    signal,
    timeoutMs
  })
  if (!result.ok) {
    return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  }
  // 上游 200 也可能藏业务错误信封（code/msg），必须解 body 归一。
  // 1.3.7：与 fetchAppMetas/createDefaultApp 一致——200+412 信封归一 reason:auth，
  // 否则落 502「模型坏了」且鉴权自愈断链（epoch 轮换后 PATCH llm-provider 必中）。
  if (isVibexAuthFailure(result.json)) {
    return { ok: false, error: `VibeX 登录态无效或已过期（${describeError(result)}）`, reason: "auth", status: result.status }
  }
  const code = result.json?.code
  if (code !== undefined && code !== null) {
    // 1.3.14：与 vibex.call/openApiBizError 同源 numericCode——畸形码（[]/false/空白串）
    // 旧版 Number 强转 0 当「切换成功」，编码路由未验证即放行（fail-open）。
    const numeric =
      (typeof code === "number" || (typeof code === "string" && code.trim() !== "")) && Number.isFinite(Number(code))
    if (!numeric || (Number(code) !== 0 && Number(code) !== 200)) {
      return { ok: false, error: describeError(result), reason: "http", status: result.status }
    }
  }
  return { ok: true }
}

/**
 * 账号下没有 app 时自动建一个默认 web 项目（免费通道的载体）。
 * 实测 POST /vc/api/apps {name, app_type:"web"} 即返回完整 app（含 host_ip/host_ports）。
 */
export async function createDefaultApp({ token, fetchImpl, signal, timeoutMs, deadlineAt } = {}) {
  // 1.3.8：POST 与 start 串行共用同一 timeoutMs 会把预算累加穿（2×）——有绝对 deadline 时
  // 每个请求前重算剩余，整条链总耗时夹在 deadline 内。
  const tl = () => (num(deadlineAt, 0) > 0 ? Math.max(1_000, deadlineAt - Date.now()) : timeoutMs)
  const result = await request({
    url: `${API}/apps`,
    method: "POST",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    body: { name: "magpie-vibex", app_type: "web" },
    fetchImpl,
    signal,
    timeoutMs: tl()
  })
  if (!result.ok) return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  // 1.3.6：同 fetchAppMetas——200+412 信封必须归一 reason:auth，否则「自动创建项目失败：没有 app_id」
  // 文案不含 412，llm 侧刷新重试不触发。
  if (isVibexAuthFailure(result.json)) {
    return { ok: false, error: `VibeX 登录态无效或已过期（${describeError(result)}）`, reason: "auth", status: result.status }
  }
  const app = result.json?.app_id ? result.json : result.json?.app || result.json?.data
  if (!app?.app_id) {
    // 1.3.11：200 业务失败信封（如 FREE_PROJECT_LIMIT_REACHED）旧版被吞成「没有 app_id」+ reason:meta，
    // llm 侧按 503 瞬时错误退避重试；这里原样保留上游 code/msg 并按 reason:http 走确定性错误分支。
    const code = str(result.json?.code ?? result.json?.errorCode)
    const msg = str(result.json?.msg ?? result.json?.message ?? result.json?.errorMessage)
    if (code && !["0", "200"].includes(code)) {
      return {
        ok: false,
        error: `自动创建项目失败：${code}: ${msg || "上游业务错误"}`,
        reason: "http",
        status: result.status,
        ...(code === "FREE_PROJECT_LIMIT_REACHED" ? { hint: "免费档项目数已达上限：删除/发布一个旧项目，或升级会员后再建。" } : {})
      }
    }
    return { ok: false, error: "自动创建项目失败：响应里没有 app_id", reason: "meta" }
  }
  // 建完顺手 start 容器（一般失败不致命：平台可能已自动拉起）。
  // 1.3.7：但 start 的鉴权拒绝必须透传——死令牌被吞掉会返回「ok 的未启动容器」，下一轮 prompt 白吃 DEPLOY_ERROR 退避。
  const started = await request({
    url: `${API}/apps/${encodeURIComponent(str(app.app_id))}/start`,
    method: "POST",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    body: {},
    fetchImpl,
    signal,
    timeoutMs: tl()
  })
  if (isVibexAuthFailure(started.json)) {
    return { ok: false, error: "VibeX 登录态无效或已过期（业务码 412）", reason: "auth", status: started.status }
  }
  // 新 app 已入列表：作废 2s memo，下一次 fetchAppMetas 会看到它（不影响本次直接用 POST meta）。
  invalidateAppsCache(token)
  // 返回新 app 自己的 meta（host_ip/host_ports 是新容器的，绝不能借第一个 app 的——P2）。
  return {
    ok: true,
    appId: str(app.app_id),
    meta: {
      app_id: str(app.app_id),
      name: str(app.name),
      app_type: str(app.app_type),
      image: str(app.image),
      host_ip: str(app.host_ip),
      host_ports: app.host_ports && typeof app.host_ports === "object" ? app.host_ports : {},
      created_at: str(app.created_at),
      pocketbase_url: str(app.pocketbase_url),
      running: str(app.status_cached || app.status) === "running"
    }
  }
}

// OpenAI 风格 content：字符串或 [{type:"text",text}] 数组。
// 1.3.4：非文本块（图片/音频）不再静默丢弃——只发「文本 + 图片」的请求原来会被当成空文本整条跳过，
// 本轮问题直接消失（或模型答上一轮）；现在补一句说明，模型与用户都能看出「图没被看到」。
function contentText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    let dropped = 0
    const text = content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && part.type === "text") return str(part.text)
        if (part && typeof part === "object" && str(part.type)) dropped += 1
        return ""
      })
      .join("")
    if (!dropped) return text
    const note = `[以下消息原含 ${dropped} 个非文本块（图片/音频等），免费编码通道只支持文本，已忽略]`
    return text ? `${text}\n${note}` : note
  }
  return ""
}

// harness 往 messages 里塞的注入内容（时间采样 / 系统提醒 / 耗时），不是用户真问题。
// 1.3.8：旧版用「整条消息命中即丢」——`/<system-reminder/` 无锚点，真问题 + 追加 reminder
// （DSH/magpie 系宿主常见形态）会被整条丢弃，本轮问题消失 → 模型答上一轮或回 input 错（502）。
// 现改为「剥离注入内容、保留真问题」：删 system-reminder 块与行首 Time sampled/Elapsed 行，
// 仅当剥离后为空才跳过该消息。
// 1.3.9：真实宿主采样块是三行——Time sampled / Browser time zone for this request / Elapsed since。
// 旧版漏掉中间那行，纯采样消息剥离后残留 "Browser time zone…" 被当本轮真问题（免费通道去答时区指令）。
const INJECTION_LINE = /^(?:Time sampled while preparing turn|Browser time zone for this request|Elapsed since)[^\n]*$/gimu
function stripHarnessInjection(text) {
  let value = str(text)
  if (!value) return ""
  // 1.3.9：开标签容许带属性（<system-reminder type="x">）——真实宿主当前无此形态，预防漂移。
  value = value.replace(/<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/giu, "")
  value = value.replace(/<system-reminder(?:\s[^>]*)?>[\s\S]*$/iu, "") // 闭合的尾部 reminder 块
  value = value.replace(INJECTION_LINE, "")
  return value.replace(/\n{3,}/gu, "\n\n").trim()
}

// 上游编码智能体对 prompt 总长有硬限（超长直接断连/报错），拍平时留出截断预算。
const MAX_PROMPT_CHARS = FREE_PROMPT_CHAR_BUDGET
const PROMPT_STYLE =
  "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。"

/**
 * 把 OpenAI 风格 messages 拍平成一段 prompt：
 *   system 最前（「系统要求：」前缀）→ 历史按「用户：/助手：」交替 → 最后一条 user 是本轮问题。
 * M6：跳过 harness 注入消息；总长超限时从最旧的历史开始截断（system 与本轮问题优先保留）。
 */
export function flattenMessages(messages) {
  return flattenMessagesWithMeta(messages).prompt
}

// 从尾部保留 n 个字符，避免把代理对（emoji/生僻字）切成两个半个 UTF-16 单元。
function tailChars(text, n) {
  const value = str(text)
  let start = Math.max(0, value.length - Math.max(0, n))
  if (start > 0) {
    const code = value.charCodeAt(start)
    if (code >= 0xdc00 && code <= 0xdfff) start += 1
  }
  return value.slice(start)
}

// 1.3.11：把截断元数据和 prompt 一起返回，供 codingChat 透传给上游/宿主。
// 不改 flattenMessages 的字符串签名（既有 20+ 调用方/测试依赖它）。
export function flattenMessagesWithMeta(messages) {
  const list = Array.isArray(messages) ? messages : []
  const systems = []
  const turns = []
  // 1.3.3：先记住「原始最后一条 user 消息」的位置。旧写法只看过滤后 turns 里的最后一条 user，
  // 一旦那条被跳过（空文本 / harness 注入），会**静默回退到上一轮的问题** —— 模型答非所问且毫无提示。
  let lastUserRaw = -1
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (str(list[index]?.role) === "user") {
      lastUserRaw = index
      break
    }
  }
  let lastUser = -1
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    const role = str(message?.role)
    let text = contentText(message?.content).trim()
    const calls = role === "assistant" && Array.isArray(message?.tool_calls)
      ? message.tool_calls.filter((call) => call && typeof call === "object" && (str(call.id) || str(call.function?.name)))
      : []
    // 1.5.0：assistant 的 tool_calls 消息通常 content:null，旧版直接 continue，
    // 工具调用名/参数/调用 id 全部丢失，回灌后模型不知道哪条结果对应哪次调用。
    if (!text && calls.length > 0) {
      text = calls.map((call) => {
        const name = str(call.function?.name) || "工具"
        const args = str(call.function?.arguments)
        return `[调用 ${name} id=${str(call.id) || "?"} 参数=${args || "{}"}]`
      }).join("\n")
    }
    if (!text) continue
    if (role === "system" || role === "developer") systems.push(text)
    else if (role === "assistant") turns.push({ role: "assistant", text, isCall: calls.length > 0 })
    else if (role === "user") {
      // 1.3.8：剥离注入内容后保留真问题（旧版整条丢弃会吞掉「真问题 + 追加 reminder」）。
      const cleaned = stripHarnessInjection(text)
      if (!cleaned) continue // 纯注入消息既不进历史也不当本轮问题
      turns.push({ role: "user", text: cleaned })
      // 只有原始最后一条 user 真的进来了，才算「本轮问题」；否则宁可不猜。
      if (index === lastUserRaw) lastUser = turns.length - 1
    }
    else if (role === "tool" || role === "function") {
      const label = str(message?.name) || str(message?.tool_call_id) || "工具"
      turns.push({ role: "tool", text: `[${label} 工具结果 id=${str(message?.tool_call_id) || "?"}]\n${text}` })
    }
  }
  if (systems.length === 0 && turns.length === 0) return { prompt: "", truncatedChars: 0 }
  const systemPart = systems.length > 0 ? `系统要求：\n${systems.join("\n")}` : ""
  // 1.5.0：标准工具回灌轮是 [user, assistant(tool_calls), tool, tool]，末尾不是 user。
  // 旧版只把 lastUser 当本轮问题，slice(0,lastUser) 把其后的工具调用/结果整段丢掉，
  // 模型收到的还是原问题，于是反复调同一个工具。末尾有工具轮时保留全部 turns。
  const tailTurns = lastUser >= 0 ? turns.slice(lastUser + 1) : []
  const continuation = tailTurns.some((turn) => turn.role === "tool" || turn.isCall)
  const history = continuation ? turns : lastUser >= 0 ? turns.slice(0, lastUser) : turns
  const lastPart = continuation ? "" : lastUser >= 0 ? `用户：${turns[lastUser].text}` : ""
  const followUp = continuation ? "请基于以上工具结果继续回答，直接给出最终答复。" : ""
  const roleName = (role) => (role === "user" ? "用户" : role === "tool" ? "工具" : "助手")
  let historyPart =
    history.length > 0
      ? `对话历史：\n${history.map((turn) => `${roleName(turn.role)}：${turn.text}`).join("\n")}`
      : ""
  let truncatedChars = 0
  const baseBudget = MAX_PROMPT_CHARS - PROMPT_STYLE.length - systemPart.length - lastPart.length - followUp.length - 8
  // 截断提示本身要占位：不预留的话，拼上提示后总长又超限，下面兜底截断会把提示头切掉（实测）。
  const MARKER_RESERVE = 64
  if (historyPart && baseBudget <= 0) { truncatedChars = historyPart.length; historyPart = "" }
  else if (historyPart.length > baseBudget) {
    const budget = baseBudget - MARKER_RESERVE
    if (budget <= 0) { truncatedChars = historyPart.length; historyPart = "" }
    else {
      truncatedChars = historyPart.length - budget
      historyPart = tailChars(historyPart, budget) // 保留最近的历史
    }
  }
  // 1.3.11：截断必须可观测——旧版静默丢最旧历史，宿主按 limit.context=1M 永不压缩，
  // 模型答非所问且没有任何提示。把丢失字数写进 prompt 头，并让调用方能读到 truncatedChars。
  const truncMarker = (n) => `[提示：对话历史超出本通道上限，已丢弃最早的 ${n} 字符]\n`
  if (truncatedChars > 0) historyPart = truncMarker(truncatedChars) + historyPart
  // 上游是「AI 写代码」智能体：不加指令会对寒暄类问题生成超长回答/拒绝回答（实测 "hi" 142 秒）
  let out = [PROMPT_STYLE, systemPart, historyPart, lastPart, followUp].filter(Boolean).join("\n\n")
  if (out.length > MAX_PROMPT_CHARS) {
    // 1.3.2（P1）：原来从**头部**切 out.slice(0, MAX) —— 被切掉的正是末尾的「用户：<本轮问题>」，
    // 模型于是答的是上一轮（system 很大时必现）。正确优先级：先丢历史，再压 system，本轮问题永远留。
    const tail = [systemPart, lastPart, followUp].filter(Boolean).join("\n\n")
    const room = MAX_PROMPT_CHARS - PROMPT_STYLE.length - tail.length - 4
    let keepHistory = ""
    if (room > 0 && historyPart) {
      if (truncatedChars > 0) {
        // 1.3.12：提示头是原子单元——窄窗口（system 恰 59894–59923 字符）里第二遍兜底
        // 旧版从尾截取会把提示头腰斩成无头残片。放不下整个提示就整个丢（truncatedChars 元数据仍可观测）。
        const markerLen = truncMarker(truncatedChars).length
        const body = historyPart.slice(markerLen)
        if (room >= markerLen) {
          const keepBody = tailChars(body, room - markerLen)
          // 1.3.13：第二遍额外丢弃的字符累加进 truncatedChars（旧版欠计，窄窗口实测少报 32），
          // 提示头用更新后的总数重建，prompt 内文案与元数据一致。
          truncatedChars += body.length - keepBody.length
          keepHistory = truncMarker(truncatedChars) + keepBody
        } else {
          truncatedChars += body.length
        }
      } else {
        keepHistory = tailChars(historyPart, room)
        truncatedChars += historyPart.length - keepHistory.length
      }
    } else if (historyPart) {
      // room<=0：整段历史（含提示头）都放不下——只计真实历史字符，提示头本身不算历史。
      truncatedChars += truncatedChars > 0 ? historyPart.length - truncMarker(truncatedChars).length : historyPart.length
    }
    out = [PROMPT_STYLE, keepHistory, tail].filter(Boolean).join("\n\n")
    // 连 prompt 风格 + system + 问题都放不下时，从尾部保留（问题 > 风格）
    if (out.length > MAX_PROMPT_CHARS) out = tailChars(out, MAX_PROMPT_CHARS)
  }
  return { prompt: out, truncatedChars }
}

/**
 * 完整编码对话：可选切模型 → 连接 → init_root → ready → new_session → prompt → 收集 → result。
 * 成功 { ok:true, text, usage, sessionId, costUsd, durationMs }；
 * 失败 { ok:false, error, reason, hint? }。
 */
export async function runCodingPrompt(options = {}) {
  const deployWaitMs = num(options.deployWaitMs, 150_000)
  // 1.3.6：内部重试（部署退避 / 整条回退）必须按「剩余总预算」重算单轮 timeoutMs，
  // 否则每次 runOnce 都拿同一个全额预算再跑一遍，codingChat 总预算被拖穿（外层已 504 里层还在重连）。
  // deadlineAt 由 codingChat 传入（绝对毫秒）；缺省时以本轮 timeoutMs 为硬上限。
  const hardDeadline =
    num(options.deadlineAt, 0) > 0 ? num(options.deadlineAt, 0) : Date.now() + numMs(options.timeoutMs, 180_000)
  const left = () => Math.max(0, hardDeadline - Date.now())
  const callTimeout = () => Math.max(1_000, Math.min(numMs(options.timeoutMs, 180_000), left()))
  const deadline = Math.min(Date.now() + deployWaitMs, hardDeadline)
  // 1.3.7/1.3.8：预算已耗尽就不开连接。热池连接（未注入 WebSocketImpl）在剩余不足 runOnce 的
  // 1000ms 地板时仍会在几百毫秒内真发 prompt（白扣额度+90s 冷却）——一并守卫；注入假 WS 的
  // 冷连接小预算仍照常跑 runOnce 由其自身超时收口（不预empt）。
  if (left() <= 0 || (left() < 1_000 && typeof options.WebSocketImpl !== "function")) {
    return { ok: false, error: "免费通道总预算已耗尽（未发起连接）", reason: "timeout" }
  }
  let first = await runOnce({ ...options, timeoutMs: callTimeout() })
  // 新建 app 的容器要几分钟才部署好：这段窗口里 init_root 会被拒 DEPLOY_ERROR / WS 直接 1002。
  // 官方客户端就是不断重连等容器起来，这里退避重试直到容器就绪或超时。
  while (
    !first.ok &&
    !first.deltasEmitted &&
    !first.promptSent &&
    Date.now() < deadline &&
    left() > 0 &&
    !(options.signal?.aborted) &&
    options.reuse !== false &&
    typeof options.WebSocketImpl !== "function" &&
    (first.reason === "closed" || first.reason === "network" || first.reason === "server") &&
    /DEPLOY_ERROR|code 1002/iu.test(str(first.error))
  ) {
    await sleep(Math.min(num(options.deployBackoffMs, 8000), Math.max(0, deadline - Date.now())))
    // 1.3.8：sleep 可能恰好落在 hardDeadline——复查剩余预算，不足地板就停，不再开连接发 prompt。
    if (left() < 1_000) break
    first = await runOnce({ ...options, timeoutMs: callTimeout() })
  }
  // 连接复用被服务端掐掉（closed/network）时，整条回退到全新连接再试一次；
  // 但本轮已吐过 delta 就不能整条重跑（会把完整答案再吐一遍），如实返回失败。
  // H5：prompt 已经发出去后服务端可能已执行（计费/写代码）——连接掉了也只能如实 503，绝不重跑（双扣费）。
  if (
    !first.ok &&
    !first.deltasEmitted &&
    !first.promptSent &&
    left() >= 1_000 &&
    !(options.signal?.aborted) &&
    (first.reason === "closed" || first.reason === "network") &&
    options.reuse !== false &&
    typeof options.WebSocketImpl !== "function"
  ) {
    return await runOnce({ ...options, reuse: false, timeoutMs: callTimeout() })
  }
  return first
}

// —— 连接池：把跑完一轮的健康 WS 留着复用，省掉 TLS+init_root+new_session 的 ~3-5 秒 ——
// M2：池/模型缓存/切模型记录挂 globalThis，网关与 GUI 双份加载共享同一份（不再各泄漏一套）；
// 放回池即登记定时驱逐（空闲连接不会 ping 到天荒地老），并给池容量封顶。
const POOL_TTL_MS = 4 * 60_000
const POOL_MAX = 4
const META_TTL_MS = 5 * 60_000
const connectionPool = (globalThis.__magpieVibexPool ??= new Map())
const lastSwitch = (globalThis.__magpieVibexLastSwitch ??= new Map())
const metaCache = (globalThis.__magpieVibexMetaCache ??= new Map())
const freeGates = (globalThis.__magpieVibexFreeGates ??= new Map())
const poolKey = (token, meta) => `${str(meta?.app_id)}:${accountKeyOf(token)}`

// metaCache/lastSwitch 容量封顶：账号键再多也不无限长（Map 迭代 = 插入序，淘汰最旧）。
export function capMap(map, max = 64) {
  while (map.size > max) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
}

// —— 取消/忙冷却（1.2.1）：cancel 帧并不保证服务端立刻停轮（实测取消后同 app 下一请求
// 撞回合锁或静默排队，悬挂 30-90s）。prompt 已发出后 aborted/timeout 的 app 记 90s 冷却、
// busy 失败的 app 记 20s 冷却；调度优先避开冷却中的 app，成功一轮即解除。挂 globalThis 共享。
const CANCEL_COOLDOWN_MS = 90_000
const BUSY_COOLDOWN_MS = 20_000
const appCooldowns = (globalThis.__magpieVibexCooldowns ??= new Map())
function markCooldown(appId, key, ms) {
  appCooldowns.set(`${str(appId)}:${key}`, Date.now() + ms)
  capMap(appCooldowns)
}
function cooledUntil(appId, key) {
  const k = `${str(appId)}:${key}`
  const until = appCooldowns.get(k) ?? 0
  if (until <= Date.now()) {
    if (until) appCooldowns.delete(k)
    return 0
  }
  return until
}

function evictPoolEntry(entry) {
  if (!entry) return
  if (entry.evictTimer) {
    clearTimeout(entry.evictTimer)
    entry.evictTimer = null
  }
  if (entry.pingTimer) {
    clearInterval(entry.pingTimer)
    entry.pingTimer = null
  }
  try {
    if (entry.ws?.readyState !== 3) entry.ws.close()
  } catch {
    // 已断开
  }
}

function putPooled(key, entry, ttlMs = POOL_TTL_MS) {
  const old = connectionPool.get(key)
  if (old) evictPoolEntry(old)
  connectionPool.delete(key)
  entry.evictTimer = setTimeout(() => {
    if (connectionPool.get(key) === entry) connectionPool.delete(key)
    evictPoolEntry(entry)
  }, ttlMs)
  if (entry.evictTimer.unref) entry.evictTimer.unref()
  connectionPool.set(key, entry)
  // 容量封顶：超出就从最久没用的开始驱逐（Map 迭代 = 插入序）
  while (connectionPool.size > POOL_MAX) {
    const oldestKey = connectionPool.keys().next().value
    const victim = connectionPool.get(oldestKey)
    connectionPool.delete(oldestKey)
    evictPoolEntry(victim)
  }
}

function takePooled(token, meta) {
  const key = poolKey(token, meta)
  const entry = connectionPool.get(key)
  if (!entry) return null
  connectionPool.delete(key)
  if (entry.evictTimer) {
    clearTimeout(entry.evictTimer)
    entry.evictTimer = null
  }
  const stale = Date.now() - entry.bornAt > POOL_TTL_MS || entry.ws?.readyState !== 1
  if (stale) {
    evictPoolEntry(entry)
    return null
  }
  return entry
}

async function runOnce({
  token,
  meta,
  text,
  providerId,
  signal,
  truncatedChars = 0,
  timeoutMs = 120_000,
  idleTimeoutMs,
  firstByteMs,
  busyWaitMs,
  onDelta,
  onPromptSent,
  onUpstreamError,
  WebSocketImpl,
  fetchImpl,
  reuse
} = {}) {
  // 测试注入假 WebSocket 时不启用连接池，保持用例确定性
  const poolable = Boolean(reuse) && typeof WebSocketImpl !== "function"
  if (!str(meta?.app_id)) return { ok: false, error: "meta.app_id is required", reason: "meta" }
  if (!str(meta?.host_ip)) return { ok: false, error: "meta.host_ip required (non-empty string)", reason: "meta" }
  const prompt = str(text)
  if (!prompt) return { ok: false, error: "prompt text is required", reason: "input" }
  if (signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }

  if (providerId) {
    // 同 app 同模型 60s 内不重复 PATCH（省一次 RTT + 一个失败面）；模型变了或过期才切。
    const switchKey = `${str(meta.app_id)}:${accountKeyOf(token)}`
    const last = lastSwitch.get(switchKey)
    if (!(last && last.providerId === providerId && Date.now() - last.at < 60_000)) {
      // 1.3.7：切模型 PATCH 用本回合预算夹一个上限（callTimeout 是 runCodingPrompt 的闭包，runOnce 里不可见）。
      const switched = await switchCodingModel({ token, appId: meta.app_id, providerId, fetchImpl, signal, timeoutMs: Math.min(15_000, Math.max(1_000, numMs(timeoutMs, 120_000))) })
      if (!switched.ok) return { ok: false, error: switched.error, reason: switched.reason || "switch" }
      lastSwitch.set(switchKey, { providerId, at: Date.now() })
      capMap(lastSwitch)
    }
    if (signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }
  }

  const WS = typeof WebSocketImpl === "function" ? WebSocketImpl : globalThis.WebSocket
  if (typeof WS !== "function") {
    return { ok: false, error: "当前运行时没有 WebSocket 实现", reason: "runtime" }
  }
  const url = `${WS_BASE}/${encodeURIComponent(str(meta.app_id))}/ws`

  return await new Promise((resolve) => {
    let ws = null
    let settled = false
    let reused = null
    let sawDelta = false
    // 全回合累计文本：一回合可能有多条 assistant 文本消息（工具调用前后各一段），
    // message_start 只重置「当前消息」的边界，绝不重置回合累计（否则兜底补发会重复吐字）。
    let turnText = ""
    let assistantText = ""
    let lastAssistantText = ""
    // 回合边界：只收「本轮 message_start 之后、text 块打开期间」的 delta。
    // 实测服务端会把上一回合的整段回答作为游离 delta 重放（无 content_block_start  framing），
    // 不按块过滤就会把旧答案拼在新答案前面（「好的2」「2我是你的建站小助手…」）。
    let turnStarted = false
    let textBlockOpen = false
    // 1.3.7：本轮是否见过 stream_event framing——用于区分「纯非流式 assistant 兜底」与「framing 回合里的重放帧」。
    let sawFraming = false
    let sessionRequested = false
    let promptSent = false
    let settleTimer = null
    let pingTimer = null
    let timeoutTimer = null
    // 服务端 app 级回合锁：上一轮还在跑时 prompt 会被拒（SOURCE_TURN_RUNNING / SOURCE_SESSION_ACTIVE，
    // 文案「上一轮对话仍在进行中」）。官方客户端的做法是排队等 source_turn_ready/done 再重发，这里照做。
    let busyWaiting = false
    let busyTimer = null
    // 1.3.13：busy 上限硬定时器——旧版只在 error 帧到达时查阈值（懒阈值），重发后上游沉默
    // 就再没有 error 帧，busyWaitMs 形同虚设（只能等 60s 空闲看门狗收口）。
    let busyHardTimer = null
    let busySince = 0
    let cancelling = false
    // cancel 收尾期间服务端的回应（如 "nothing to cancel"）绝不能盖掉真实超时/取消原因（P1 竞态）。
    let cancelPending = null
    // H4 看门狗：首字节（stream/非流都 120s）→ 首个真实 delta 后换成空闲看门狗（真实 delta 才续期，
    // keepalive/ping 不算）；总时长另设硬上限（宿主 options.timeoutMs 经 numMs 读入，0/空串回落默认）。
    const idleMs = numMs(idleTimeoutMs, IDLE_TIMEOUT_MS)
    const firstByteLimitMs = numMs(firstByteMs, typeof onDelta === "function" ? FIRST_BYTE_STREAM_MS : FIRST_BYTE_NONSTREAM_MS)
    // 1.3.7：busyWaitMs 用 num（0 合法）——codingChat 预算耗尽时传 0 意图「不许再等 busy」，
    // numMs(0,def) 会回落 30s 让钳制失效。
    const busyCapMs = Math.max(0, num(busyWaitMs, BUSY_WAIT_CAP_MS))
    let idleTimer = null
    let firstByteTimer = null
    // 1.3.3：cancel 的 400ms 收尾定时器也要留在 cleanup 能清的槽里（原来是个匿名闭包变量，
    // 成功收口后仍会到点再调一次 finish，只靠 settled 兜住）。
    let cancelTimer = null
    // 1.3.4：onerror 先于 onclose 到达（规范 fail 算法），立刻收口会把 1002/DEPLOY_ERROR 真因
    // 压成「连接失败」。error 只记原因 + 短宽限，close 带着 code/reason 来收口。
    let errorGraceTimer = null
    let lastErrorMessage = ""
    // 1.3.4：解析不了的帧计数（二进制/非 JSON）。静默丢弃会让「上游改协议」表现为一直无输出。
    let unparsedFrames = 0
    // 1.5.0：协议漂移诊断——坏帧/未知 type 不再完全静默，保留最近原始帧供调试。
    const unknownTypes = new Set()
    const rawFrameRing = []
    const noteRawFrame = (raw) => {
      const text = typeof raw === "string" ? raw : str(raw)
      if (!text) return
      rawFrameRing.push(text.slice(0, 500))
      if (rawFrameRing.length > 8) rawFrameRing.shift()
    }

    const onAbort = () => cancelOut("已取消", "aborted")

    function cleanup({ keepOpen = false } = {}) {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (busyTimer) {
        clearTimeout(busyTimer)
        busyTimer = null
      }
      if (busyHardTimer) {
        clearTimeout(busyHardTimer)
        busyHardTimer = null
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (idleTimer) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
      if (firstByteTimer) {
        clearTimeout(firstByteTimer)
        firstByteTimer = null
      }
      if (cancelTimer) {
        clearTimeout(cancelTimer)
        cancelTimer = null
      }
      if (errorGraceTimer) {
        clearTimeout(errorGraceTimer)
        errorGraceTimer = null
      }
      if (!keepOpen && pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort)
      if (!keepOpen) {
        try {
          if (ws && ws.readyState !== 3) ws.close()
        } catch {
          // close 失败不影响结果
        }
      }
    }

    function finish(value) {
      if (settled) return
      // cancel 已发出：只认 cancelOut 自己的收尾结果（或真实成功），
      // 服务端对 cancel 的报错/迟到的错误帧一律忽略——否则 "nothing to cancel" 会盖掉超时真因变 502。
      if (cancelling && value !== cancelPending && !(value && value.ok)) return
      settled = true
      // 失败结果带上「本轮是否已吐过 delta / prompt 是否已发出」：供外层回退判断——
      // 已吐过不能整条重跑（重复全文）；prompt 已发出后连接掉了也不能重跑（服务端可能已执行 = 双扣费，H5）。
      if (value && !value.ok) {
        if (value.deltasEmitted === undefined) value.deltasEmitted = sawDelta
        if (value.promptSent === undefined) value.promptSent = promptSent
        // 1.3.4：坏帧计数随失败结果交给上层（诊断用；成功回合不带无关字段）
        if (unparsedFrames > 0 && value.unparsedFrames === undefined) value.unparsedFrames = unparsedFrames
        if (unknownTypes.size > 0 && value.unknownTypes === undefined) value.unknownTypes = [...unknownTypes].slice(0, 20)
        if (rawFrameRing.length > 0 && value.rawFrames === undefined) value.rawFrames = rawFrameRing.slice()
        // 1.3.7：prompt 已发出后的任何失败（含 onclose/超时，不只 error 帧）都通知上层取消 role 宽限——
        // 否则容器部署中 WS 以 1002 关闭（无 error 帧）时宽限 3s 到点提交 200，桥内退避重连最终失败
        // 只能走 SSE error 帧，真实 503 被吞、网关无法 failover、探测假 ✓。
        if (promptSent) notifyUpstreamError(str(value.error))
      }
      // 1.2.1：prompt 已发出后 aborted/timeout → 服务端回合可能还在跑，记冷却让调度避开这个 app；
      // busy（回合锁被别人占着）记短冷却；成功一轮说明回合已结束，立即解除冷却。
      if (value && !value.ok && promptSent && (value.reason === "aborted" || value.reason === "timeout")) {
        // 1.3.13：busy 重发后上游沉默到超时且从未吐过 delta——本轮大概率没被执行（回合锁仍被占），
        // 记 20s busy 冷却；旧版一律 90s 过度惩罚该 app。已吐过 delta 的仍按 90s（服务端回合可能还在跑）。
        const silentBusy = value.reason === "timeout" && busySince > 0 && !sawDelta
        markCooldown(meta?.app_id, accountKeyOf(token), silentBusy ? BUSY_COOLDOWN_MS : CANCEL_COOLDOWN_MS)
      } else if (value && !value.ok && value.reason === "busy") {
        markCooldown(meta?.app_id, accountKeyOf(token), BUSY_COOLDOWN_MS)
      } else if (value && value.ok) {
        appCooldowns.delete(`${str(meta?.app_id)}:${accountKeyOf(token)}`)
      }
      // 复用连接且本轮成功：把连接连 ping 一起放回池子，供下一轮直接发 prompt。
      // 1.3.6：去掉 `reused` 条件——池只能由 finish→putPooled 填充，而旧写法要求 reused 为真才入池，
      // 全新连接成功一轮永不入池 → 池永远空、takePooled 永远 null，复用仍是死代码（每轮照付 TLS+init_root）。
      const keepOpen = Boolean(poolable && value?.ok && ws && ws.readyState === 1)
      cleanup({ keepOpen })
      if (keepOpen) {
        putPooled(poolKey(token, meta), { ws, pingTimer, bornAt: Date.now() })
      }
      resolve(value)
    }

    function send(frame) {
      // 1.3.2：返回「是否真的写进 socket」。原来恒 undefined，sendPrompt 里 promptSent=true 与
      // onPromptSent 无论有没有发出去都会触发 —— 连接已断时 llm 会先发 role 帧、等 55 秒才超时，
      // 上层看到的却是「prompt 已发送」。
      try {
        if (ws && ws.readyState === 1) {
          ws.send(JSON.stringify(frame))
          return true
        }
      } catch {
        // 发送失败由 onerror/onclose/超时兜底
      }
      return false
    }

    function cancelOut(error, reason) {
      if (settled || cancelling) return
      cancelling = true
      cancelPending = { ok: false, error, reason }
      send({ type: "cancel" })
      // 留 400ms 让服务端真正处理 cancel 再关连接：立刻 close 会让上一轮继续跑，
      // 下一条请求撞 app 回合锁（SOURCE_TURN_RUNNING）。期间服务端的 cancel 回应只作日志，不作结果。
      if (cancelTimer) clearTimeout(cancelTimer)
      cancelTimer = setTimeout(() => {
        cancelTimer = null
        finish(cancelPending)
      }, 400)
      if (cancelTimer.unref) cancelTimer.unref()
    }

    // 上游错误一到达就通知上层（llm 的 role 宽限帧据此立即取消——N3：错误先于宽限 → 真实状态码，
    // 绝不让桥内 busy/激活重试的 ≥3s 窗口把失败吞成 HTTP 200 假 ✓）。
    function notifyUpstreamError(message) {
      if (typeof onUpstreamError !== "function") return
      try {
        onUpstreamError(str(message))
      } catch {
        // 回调异常不影响主流程
      }
    }

    // —— H4 看门狗：首字节 / 空闲（只在真实 text delta 时续期） ——
    function armFirstByte() {
      if (firstByteTimer) clearTimeout(firstByteTimer)
      if (settled) return
      firstByteTimer = setTimeout(() => cancelOut("超时（未收到首字节）", "timeout"), firstByteLimitMs)
      if (firstByteTimer.unref) firstByteTimer.unref()
    }
    function disarmFirstByte() {
      if (firstByteTimer) {
        clearTimeout(firstByteTimer)
        firstByteTimer = null
      }
    }
    function armIdle() {
      if (idleTimer) clearTimeout(idleTimer)
      if (settled) return
      // 1.3.6：首个真实 delta 到达前，空闲窗口不得短于首字节窗口——否则慢首包免费模型（15-85s）
      // 会被 60s 空闲看门狗先于 120s 首字节看门狗误杀（1.3.3 全帧续期的副作用）。
      const wait = sawDelta ? idleMs : Math.max(idleMs, firstByteLimitMs)
      idleTimer = setTimeout(() => cancelOut("超时（空闲看门狗）", "timeout"), wait)
      if (idleTimer.unref) idleTimer.unref()
    }

    function sendPrompt() {
      // 1.3.6：cancelling 宽限期内绝不再发 prompt——cancelOut 已决定取消，这 400ms 里到达的
      // session_info / source_turn_ready 若仍调 sendPrompt，会替已取消的请求真发 prompt（白扣免费额度、
      // 占 app 回合锁、还记 90s 冷却）。
      if (promptSent || settled || cancelling) return
      promptSent = true
      // 兜底文本只认本轮 prompt 之后到达的 assistant 帧（busy 重发后旧值必须清掉）
      assistantText = ""
      lastAssistantText = ""
      turnText = ""
      sawDelta = false
      // 1.3.2（P1）：帧状态必须随每次 prompt 重置。busy 重发 / 会话重连时 turnStarted 与 textBlockOpen
      // 仍是上一轮的 true，新一轮 message_start 之前到达的 delta 会被当成本轮内容累计进兜底文本，
      // 用户看到「上一轮的回答 + 这一轮」粘在一起。
      turnStarted = false
      textBlockOpen = false
      sawFraming = false
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (!send({ type: "prompt", text: prompt, permission_mode: "dontAsk" })) {
        // 没写进 socket：撤销「已发送」，交给 onclose/超时路径如实报错，别让上层以为在等模型。
        promptSent = false
        return
      }
      if (!sawDelta) armFirstByte() // 从 prompt 发出起算首字节窗口
      // 通知上层「prompt 已发出」：llm 据此在短宽限后发 role 帧。
      // 注意这不是服务端 ack——上游早期错误（busy/模型未激活）会经 onUpstreamError 清掉宽限（N3）。
      if (typeof onPromptSent === "function") {
        try {
          onPromptSent()
        } catch {
          // 回调异常不影响主流程
        }
      }
    }

    // app 级回合锁被占用：等一会儿重发 prompt（官方客户端排队重发的等价实现）。
    // M8：busy 等待有独立上限（默认 30s），到点如实 503+kept（reason busy，瞬时不判账号坏），不无限排队。
    function enterBusy() {
      if (settled || cancelling) return
      if (!busySince) busySince = Date.now()
      // 1.3.8：`>=` 而非 `>`——busyWaitMs:0（不许再等）时 elapsed 0 >= 0 立即 busy，
      // 旧版 `>` 让 0 阈值先排一轮 2.5s 重试才判 busy。
      if (Date.now() - busySince >= busyCapMs) {
        // 1.3.3：秒数按真实阈值拼（busyWaitMs 可被调用方改），并且不再挂额度 hint——
        // 「忙」被贴成「额度用完」会把用户引到完全错误的动作上。
        finish({
          ok: false,
          error: `上一轮对话仍在进行中（app 回合锁等待超过 ${Math.round(busyCapMs / 1000)} 秒）`,
          reason: "busy"
        })
        return
      }
      busyWaiting = true
      disarmFirstByte() // 排队期间服务端活着，首字节窗口暂停（由 busy 上限兜底）
      retryPromptSoon(2_500)
      // 1.3.13：硬定时器兜底——重发后上游彻底沉默（无 error 帧、无 framing/delta）时，
      // 到 busyCapMs 仍如实 reason:busy 收口，不再拖到空闲看门狗。本轮已开始执行
      // （sawFraming/sawDelta）则让位给正常超时路径，不把慢启动的真回合误判成 busy。
      if (busyHardTimer) clearTimeout(busyHardTimer)
      const leftBusy = Math.max(0, busyCapMs - (Date.now() - busySince))
      busyHardTimer = setTimeout(() => {
        busyHardTimer = null
        if (settled || cancelling || sawFraming || sawDelta) return
        finish({
          ok: false,
          error: `上一轮对话仍在进行中（app 回合锁等待超过 ${Math.round(busyCapMs / 1000)} 秒）`,
          reason: "busy"
        })
      }, leftBusy)
      if (busyHardTimer.unref) busyHardTimer.unref()
    }

    function retryPromptSoon(delayMs) {
      if (busyTimer) clearTimeout(busyTimer)
      busyTimer = setTimeout(() => {
        busyTimer = null
        if (settled) return
        // 1.3.8：取消宽限期内不再重置 promptSent/重发——旧版把 promptSent 抹成 false，
        // finish 据此跳过 90s 冷却与 notifyUpstreamError（取消/超时恰落在 busy 重试窗口时）。
        if (cancelling) return
        busyWaiting = false
        promptSent = false
        sendPrompt()
      }, delayMs)
      if (busyTimer.unref) busyTimer.unref()
    }

    function handleEvent(event) {
      // 历史回放阶段也可能带 claude_event，prompt 发出前一律不收，防历史混进输出。
      if (!promptSent) return
      // 1.3.8：busy 排队期间旧回合可能继续直播 framing/delta——与 result/error 守卫对称，
      // 一律不收，否则旧回合 delta 漏进本轮 onDelta（前缀对账随之失真：重复或污染）。
      if (busyWaiting) return
      const type = str(event?.type)
      if (type === "stream_event") {
        const inner = event.event
        sawFraming = true
        // 1.3.13：本轮已开始执行——busy 硬定时器到此让位（正常超时路径接管）。
        if (busyHardTimer) {
          clearTimeout(busyHardTimer)
          busyHardTimer = null
        }
        if (inner?.type === "message_start") {
          // 1.3.7：本轮 message_start 之前累计的 assistant 文本疑似上一回合重放（游离 assistant 帧
          // 与游离 delta 同源）——清掉，兜底链宁可落 event.result 也不答上一轮。
          if (!turnStarted) {
            assistantText = ""
            lastAssistantText = ""
          }
          turnStarted = true
          textBlockOpen = false
          // sawDelta/turnText 是回合级状态：多文本消息回合不重置（否则兜底补发重复吐字、deltasEmitted 误判）。
          return
        }
        if (inner?.type === "content_block_start") {
          if (turnStarted && inner.content_block?.type === "text") textBlockOpen = true
          return
        }
        if (inner?.type === "content_block_stop") {
          textBlockOpen = false
          return
        }
        if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta") {
          const chunk = str(inner.delta.text)
          if (chunk && turnStarted && textBlockOpen) {
            sawDelta = true
            turnText += chunk
            disarmFirstByte() // 首字节已到：换成空闲看门狗
            armIdle() // H4：真实 delta 才续期（keepalive/pong 不续）
            if (typeof onDelta === "function") {
              try {
                onDelta(chunk)
              } catch {
                // 回调异常不影响收集
              }
            }
          }
        }
        return
      }
      if (type === "assistant") {
        // 1.3.7：已见 stream framing 但本轮 message_start 未到的 assistant 帧是上一回合重放，丢弃。
        // 纯非流式回合（完全没有 stream_event）不受影响，assistant 兜底照常。
        if (sawFraming && !turnStarted) return
        const parts = event.message?.content
        if (Array.isArray(parts)) {
          const text = parts
            .filter((part) => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
          assistantText += text
          if (text) {
            lastAssistantText = text
            // 有真实文本输出（非流式兜底路径）：也算首字节到达
            disarmFirstByte()
            armIdle()
          }
        }
        return
      }
      if (type === "result") {
        // busy 等待期间到达的 result 属于还在跑的旧回合，绝不是本轮结果——直接丢弃，
        // 否则会把旧答案当本轮返回（sawDelta=false 时兜底文本还是跨回合累计的旧值）。
        if (busyWaiting) return
        if (event.is_error) {
          const errText = str(event.result) || "编码会话返回错误"
          notifyUpstreamError(errText)
          if (errText.includes("上一轮对话仍在进行中")) {
            enterBusy()
            return
          }
          // 1.3.3：result 帧的额度耗尽与 error 帧同源，走同一套分类（否则永久性失败被判成 502 反复重试）
          finish({ ok: false, error: errText, ...quotaClassify(errText, "result") })
          return
        }
        finish({
          ok: true,
          // 1.3.3：
          // ① 不再 trim()——消费方（llm.mjs:912）靠「finalText 是 pushedBuffer 的前缀」判断还差多少，
          //    delta 原样透传（可能带尾随换行/空格），这里一 trim 前缀关系就断，整段答案被重发一遍。
          // ② 兜底链补上 event.result：本轮没有任何 delta 通过过滤器、也没有 assistant 帧时，
          //    上游其实已经生成并计费，旧写法回空串 → 上游 502 empty_content。
          text: sawDelta ? turnText : assistantText || lastAssistantText || str(event.result),
          ...(truncatedChars > 0 ? { truncated: true, truncatedChars } : {}),
          usage: event.usage ?? null,
          sessionId: str(event.session_id),
          costUsd: num(event.total_cost_usd),
          durationMs: num(event.duration_ms),
          // 1.3.13：上游 result 帧若带计费字段则原样透传（未报一律省略，绝不编造）——
          // 免费通道虽不扣钱，对账真值以流式出口为准（O13），留字段不丢信息。
          // num(undefined) 回落 0，不能用来判「未报」——只认有限数字/非空白数字串。
          ...(event.charged_points !== undefined && event.charged_points !== null && String(event.charged_points).trim() !== "" && Number.isFinite(Number(event.charged_points))
            ? { chargedPoints: Number(event.charged_points) }
            : {}),
          ...(str(event.billing_status).trim() ? { billingStatus: str(event.billing_status).trim() } : {})
        })
      }
    }

    function handleFrame(frame) {
      if (settled) return
      const type = str(frame?.type)
      // 1.3.3：除 ping/pong 外的任何上游帧都是「还活着」的证据。旧版只在真实 text delta 上续期，
      // 编码智能体在跑构建/读写文件时能安静超过 60s，健康的一轮就被空闲看门狗掐掉了。
      if (type !== "ping" && type !== "pong") armIdle()
      if (type === "ready") {
        // 1.3.3：ready 必须幂等。服务端重发 ready（重连回放 init_root 回包）时旧写法会再发一次
        // new_session —— 正在生成的回合被服务端重置，答非所问；顺带覆盖 settleTimer 泄漏一个定时器。
        if (sessionRequested) return
        sessionRequested = true
        send({ type: "new_session" })
        if (settleTimer) clearTimeout(settleTimer)
        settleTimer = setTimeout(sendPrompt, SESSION_SETTLE_MS)
        if (settleTimer.unref) settleTimer.unref()
        return
      }
      if (type === "session_info") {
        // 只在 new_session 之后才认 session_info，历史回放的会话信息不提前触发 prompt。
        if (sessionRequested && !promptSent && !cancelling) sendPrompt()
        return
      }
      if (type === "error") {
        // 1.3.7：busy 排队等旧回合期间到达的 error 帧属于旧回合（如旧回合额度耗尽），
        // 绝不能 finish 掉本轮请求——与 result 帧的 busyWaiting 守卫对称。
        if (busyWaiting) return
        const message = str(frame?.message, "服务端错误")
        const code = str(frame?.code)
        notifyUpstreamError(code && code !== message ? `${message} (${code})` : message)
        // app 级回合锁：上一轮还在跑。不报错，排队等空闲再重发（对齐官方客户端；超上限如实 503+kept）。
        if (code === "SOURCE_TURN_RUNNING" || code === "SOURCE_SESSION_ACTIVE" || message.includes("上一轮对话仍在进行中")) {
          enterBusy()
          return
        }
        // 1.3.3：分类与 result 帧共用（quotaClassify），中文额度文案也认。
        const value = { ok: false, error: code && code !== message ? `${message} (${code})` : message }
        const cls = quotaClassify(`${message} ${code}`, "server")
        value.reason = cls.reason
        if (cls.reason === "quota") {
          value.hint = cls.hint
          value.error = `${value.error} · ${cls.hint}`
        }
        finish(value)
        return
      }
      if (type === "source_turn_ready" || (type === "done" && busyWaiting)) {
        // 上一轮结束、app 空闲：立即重发本轮 prompt（已决定取消则绝不重发）
        if (busyWaiting && !settled && !cancelling) {
          busyWaiting = false
          if (busyTimer) {
            clearTimeout(busyTimer)
            busyTimer = null
          }
          // 1.3.13：回合锁已释放——busy 硬定时器让位给正常执行超时，别把慢启动的真回合误判 busy。
          if (busyHardTimer) {
            clearTimeout(busyHardTimer)
            busyHardTimer = null
          }
          promptSent = false
          sendPrompt()
        }
        return
      }
      if (type === "claude_event") {
        handleEvent(frame.event)
        return
      }
      // pong / history_start / history_user / history_end / done：忽略。done 不是本轮结束标志。
      if (type && !["ping", "pong", "history_start", "history_user", "history_end", "done"].includes(type)) {
        unknownTypes.add(type)
        noteRawFrame(JSON.stringify(frame))
      }
    }

    function parseFrame(raw) {
      let frame = null
      try {
        frame = JSON.parse(raw)
      } catch {
        unparsedFrames += 1
        noteRawFrame(raw)
        return
      }
      handleFrame(frame)
    }

    function attachHandlers() {
      // R19：Blob.text() 是异步的；同一帧的 JSON.parse / handleFrame 仍须按 WS 到达顺序执行。
      // 旧版各 Blob 独立竞速，慢的 message_start 可晚于后续 delta/result 落地，真输出被边界守卫丢弃。
      // onerror/onclose 也入同一队列：真实 WS 的 close 在所有 message 之后，坏帧计数/真因须先落地。
      let frameQueue = Promise.resolve()
      const enqueue = (fn) => {
        frameQueue = frameQueue.then(fn).catch(() => {
          // 单帧处理异常不得毒化顺序队列（后续帧仍须按序处理）。
          unparsedFrames += 1
        })
      }
      ws.onmessage = (event) => {
        const data = event?.data
        enqueue(async () => {
          if (settled) return
          if (typeof data === "string") {
            parseFrame(data)
            return
          }
          // 1.3.4：二进制帧按 UTF-8 JSON 试解；同步 ArrayBuffer/TypedArray 也走同一顺序队列。
          if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
            try {
              parseFrame(new TextDecoder().decode(data))
            } catch {
              unparsedFrames += 1
            }
            return
          }
          if (data && typeof data.text === "function") {
            try {
              parseFrame(await data.text())
            } catch {
              unparsedFrames += 1
            }
            return
          }
          if (data !== undefined && data !== null) unparsedFrames += 1
        })
      }
      ws.onerror = (event) => {
        // 1.3.4：error 先于 close（规范 fail 算法）且不带 code。旧写法在这里立刻收口，
        // 把随后 close 的 1002/DEPLOY_ERROR 真因压成「连接失败」——部署等待重试的判据
        // /DEPLOY_ERROR|code 1002/ 永远匹配不上，新建 app 直接红 ✗ 而不是等容器就绪。
        // 现在只记原因 + 150ms 宽限，让 close 带 code/reason 收口；close 不来才用通用错误。
        enqueue(() => {
          lastErrorMessage = str(event?.message, "") || lastErrorMessage
          if (errorGraceTimer || settled) return
          errorGraceTimer = setTimeout(() => {
            errorGraceTimer = null
            finish({ ok: false, error: `WebSocket 错误：${lastErrorMessage || "连接失败"}`, reason: "network" })
          }, 150)
          if (errorGraceTimer.unref) errorGraceTimer.unref()
        })
      }
      ws.onclose = (event) => {
        enqueue(() => {
          if (errorGraceTimer) {
            clearTimeout(errorGraceTimer)
            errorGraceTimer = null
          }
          const code = num(event?.code, 0)
          const reason = str(event?.reason, "")
          const detail = reason ? `: ${reason}` : lastErrorMessage ? `: ${lastErrorMessage}` : ""
          finish({ ok: false, error: `连接已关闭（code ${code}${detail}）`, reason: "closed" })
        })
      }
    }

    if (poolable) reused = takePooled(token, meta)

    try {
      if (reused) {
        // 复用模式：连接已握手、ping 在跳，直接发 prompt（回合边界由 message_start/content_block framing 保证）
        ws = reused.ws
        pingTimer = reused.pingTimer
        timeoutTimer = setTimeout(() => cancelOut("超时", "timeout"), numMs(timeoutMs, 120_000))
        if (timeoutTimer.unref) timeoutTimer.unref()
        armFirstByte()
        if (signal) {
          if (signal.aborted) {
            cancelOut("已取消", "aborted")
            return
          }
          // 1.3.14：鸭子 signal 可能没有事件接口——无守卫的 addEventListener 同步抛，
          // 整轮免费对话被归成 internal（对齐 fetchAppMetas/freeGate 的 typeof 守卫）。
          if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true })
        }
        attachHandlers()
        // 复用连接也必须 new_session：跳过会让智能体带着上一轮会话状态答非所问（实测复现）
        sessionRequested = true
        send({ type: "new_session" })
        settleTimer = setTimeout(sendPrompt, SESSION_SETTLE_MS)
        if (settleTimer.unref) settleTimer.unref()
        return
      }
      ws = new WS(url, {
        headers: {
          Cookie: `Rh-Accesstoken=${str(token)}`,
          Origin: WEB_ORIGIN
        }
      })
    } catch (error) {
      resolve({ ok: false, error: `WebSocket 连接失败：${str(error?.message, String(error))}`, reason: "network" })
      return
    }

    timeoutTimer = setTimeout(() => cancelOut("超时", "timeout"), numMs(timeoutMs, 120_000))
    if (timeoutTimer.unref) timeoutTimer.unref()
    armFirstByte() // H4：连接建立即起首字节看门狗（握手挂死也能收口）
    pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS)
    if (pingTimer.unref) pingTimer.unref()
    if (signal) {
      if (signal.aborted) {
        cancelOut("已取消", "aborted")
        return
      }
      // 1.3.14：鸭子 signal 守卫（同复用路径）。
      if (typeof signal.addEventListener === "function") signal.addEventListener("abort", onAbort, { once: true })
    }
    attachHandlers()
    ws.onopen = () => {
      send({ type: "init_root", cwd: CWD, meta })
    }
  })
}

/**
 * loader 入口：meta 缺省时先 fetchAppMeta；messages 拍平后走 runCodingPrompt。
 * 返回形状与 runCodingPrompt 一致。
 */
// M8：免费通道同账号串行闸门（app 回合锁是 1/app，插件侧再抢并发只会撞 SOURCE_TURN_RUNNING）。
// 排队超时 → 503+kept（reason busy），由调用方如实返回；闸门挂 globalThis，网关/GUI 双份加载共享。
async function acquireFreeGate(gateKey, waitMs, signal) {
  let gate = freeGates.get(gateKey)
  if (!gate) {
    gate = { active: false, queue: [] }
    freeGates.set(gateKey, gate)
  }
  if (!gate.active) {
    gate.active = true
    return true
  }
  // 1.3.3：排队要能被取消 —— 否则 abort 之后请求还在队列里干等（最多 waitMs），
  // 轮到自己时还会替一个已取消的请求真发 prompt。取消 = 出队 + 放弃（不把闸门转给下一位）。
  if (signal?.aborted) return false
  return await new Promise((resolve) => {
    const waiter = { resolve, signal }
    waiter.timer = setTimeout(() => {
      const index = gate.queue.indexOf(waiter)
      if (index >= 0) gate.queue.splice(index, 1)
      signal?.removeEventListener?.("abort", waiter.onAbort)
      resolve(false)
    }, waitMs)
    if (waiter.timer.unref) waiter.timer.unref()
    if (typeof signal?.addEventListener === "function") {
      waiter.onAbort = () => {
        const index = gate.queue.indexOf(waiter)
        if (index >= 0) gate.queue.splice(index, 1)
        clearTimeout(waiter.timer)
        resolve(false)
      }
      signal.addEventListener("abort", waiter.onAbort, { once: true })
    }
    gate.queue.push(waiter)
  })
}

function releaseFreeGate(gateKey) {
  const gate = freeGates.get(gateKey)
  if (!gate) return
  const next = gate.queue.shift()
  if (next) {
    clearTimeout(next.timer)
    // 1.3.6：成功移交也要摘掉排队时挂的 abort 监听器（超时/abort 路径都摘了，唯独这条漏），
    // 否则长命/复用 signal 上每个排队成功的请求都留一个闭包（MaxListenersExceededWarning + 内存）。
    next.signal?.removeEventListener?.("abort", next.onAbort)
    next.resolve(true)
    return
  }
  gate.active = false
  freeGates.delete(gateKey)
}

// 取 app meta；账号下没有 app 时自动建一个再取（免费通道必须有载体 app）。
// 1.3.11（效率）：改为一次 fetchAppMetas 并把整份列表随结果带回（metas），
// codingChat 直接拿它填并发池——原来「resolveAppMeta 取第一个 + codingChat 再拉全列表」
// 冷路径背靠背两遍 GET /apps；POST 建 app 已回完整 meta 时不再回读列表。
async function resolveAppMeta({ token, fetchImpl, signal, timeoutMs, deadlineAt }) {
  const tl = () => (num(deadlineAt, 0) > 0 ? Math.max(1_000, deadlineAt - Date.now()) : timeoutMs)
  let all = await fetchAppMetas({ token, fetchImpl, signal, timeoutMs: tl() })
  let fetched = all.ok
    ? all.metas[0]
      ? { ok: true, meta: all.metas[0], metas: all.metas }
      : { ok: false, error: "账号下没有 VibeX 项目，请到 https://vibex.runninghub.cn 新建一个", reason: "no_apps" }
    : all
  // 1.3.18：旧快照标记随结果透传，codingChat 据此跳过 metaCache 回写。
  if (fetched.ok && all[STALE_APPS]) fetched[STALE_APPS] = true
  // 1.3.7：按结构化 reason 触发建 app（中文子串只作旧形状兜底）——文案改动不再静默断掉新账号自动建 app。
  if (!fetched.ok && (fetched.reason === "no_apps" || str(fetched.error).includes("没有 VibeX 项目"))) {
    // 1.3.8：复用按需建 app 的单飞锁——新账号 GUI 并发探测多个 free-* 模型时，各调用 metaCache 均 miss
    // → 各自 fetchAppMeta 得 no_apps → 各自 POST /apps，在用户账号里留下多余容器 app。
    // 1.3.9：共享任务按加入方自己的剩余预算独立竞速（不 abort 共享任务，别的调用方还在等它）——
    // 旧版直接 await，加入方预算 500ms 却跟着创建方 8s deadline 等满 3s+（6× 预算，外层早已 504）。
    const createBudget = tl()
    const created = await raceCreate(createAppOnce({ token, fetchImpl, timeoutMs: createBudget, deadlineAt, key: accountKeyOf(token) }), createBudget)
    if (!created) return { ok: false, error: "建 app 超出本调用剩余预算（共享任务仍在后台进行）", reason: "timeout" }
    if (!created.ok) return created
    // POST /apps 已返回完整 meta（host_ip/host_ports）：直接用，不再补 GET /apps。
    if (str(created.meta?.host_ip)) {
      fetched = { ok: true, meta: created.meta, metas: [created.meta] }
    } else {
      // 兜底：POST 没回 host_ip（旧上游形状）才回读列表。
      all = await fetchAppMetas({ token, fetchImpl, signal, timeoutMs: tl() })
      fetched = all.ok
        ? all.metas[0]
          ? { ok: true, meta: all.metas[0], metas: all.metas }
          : { ok: false, error: "账号下没有 VibeX 项目，请到 https://vibex.runninghub.cn 新建一个", reason: "no_apps" }
        : all
      if (fetched.ok && all[STALE_APPS]) fetched[STALE_APPS] = true
    }
  }
  return fetched
}
// 1.3.9：共享建 app 任务的加入方竞速器（到点/异常回 null，不 abort 共享任务）。
function raceCreate(task, ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), Math.max(0, ms))
    if (timer.unref) timer.unref()
    task.then(
      (value) => { clearTimeout(timer); resolve(value) },
      () => { clearTimeout(timer); resolve(null) }
    )
  })
}
// 按需建 app 的单飞锁（跨模块实例共享）：并发探测全忙时只建一个，绝不 check-then-act 各建各的超上限。
// 共享任务不继承首个调用者的 signal——A 取消不连带 B；创建本身有 request 内部超时兜底。
// 1.3.9：命名空间槽 + instanceof 守卫（对齐 renew.slotMap）——裸键 ??= 被他插件占成非 Map 时 .get 抛。
const APP_CREATE_SLOT = "magpie.vibex.appCreate"
const appCreateInflight = globalThis[APP_CREATE_SLOT] instanceof Map ? globalThis[APP_CREATE_SLOT] : (globalThis[APP_CREATE_SLOT] = new Map())
// 1.3.8：meta 路径与池路径共用同一把单飞锁、同一返回形状（createDefaultApp 的 {ok,appId,meta}），
// 避免两条路径各存形状不同的任务互相污染。
function createAppOnce({ token, fetchImpl, timeoutMs, deadlineAt, key }) {
  let task = appCreateInflight.get(key)
  if (!task) {
    task = createDefaultApp({ token, fetchImpl, timeoutMs, deadlineAt }).finally(() => appCreateInflight.delete(key))
    appCreateInflight.set(key, task)
  }
  return task
}
async function createPooledApp({ token, fetchImpl, key }) {
  const created = await createAppOnce({ token, fetchImpl, key })
  if (!created.ok) return null
  // 1.3.11（效率）：POST /apps 已回完整 meta（host_ip/host_ports）时直接用，不再回读列表。
  if (str(created.meta?.host_ip)) return created.meta
  const listed = await fetchAppMetas({ token, fetchImpl })
  const fresh = listed.ok ? listed.metas.find((m) => str(m.app_id) === created.appId) : null
  return fresh || null
}

export async function codingChat({
  token,
  messages,
  providerId,
  meta,
  signal,
  timeoutMs,
  idleTimeoutMs,
  firstByteMs,
  busyWaitMs,
  gateWaitMs,
  // 1.3.2：app 部署等待要能透传；1.3.4 起不再依赖调用方自己夹预算 —— 见下方 budgetMs。
  deployWaitMs,
  onDelta,
  onPromptSent,
  onUpstreamError,
  WebSocketImpl,
  fetchImpl
} = {}) {
  let appMeta = meta
  const key = accountKeyOf(token)
  // 1.3.4：timeoutMs 从「单次 runOnce 硬上限」升级为**整条 codingChat 的总预算**（网关侧本来就是总超时）。
  // 旧写法里 meta 拉取、闸门排队 120s、部署等待 150s、单轮执行 180s 各自独立计时，串起来可达数分钟，
  // 而宿主/网关只给几十秒~180s：外层已经 504 取消，里层还在排队重连、甚至替已取消的请求发 prompt（白扣额度）。
  // 现在统一算一次剩余预算，闸门排队、部署等待、单轮执行、busy 排队一律夹到剩余时间内，耗尽立即如实返回。
  const budgetMs = numMs(timeoutMs, 180_000)
  const startedAt = Date.now()
  const remaining = () => Math.max(0, budgetMs - (Date.now() - startedAt))
  const perCallTimeout = () => Math.max(1_000, Math.min(numMs(timeoutMs, 180_000), remaining()))
  // 1.3.8：numMs 把 0 当缺省——调用方传 busyWaitMs:0（不许再等 busy）会被回落 30s。
  // 与 runOnce 的 num(0 合法) 契约对齐：0 就是 0。
  const gateBudget = () => Math.min(Math.max(0, num(gateWaitMs, 120_000)), remaining())
  const deployBudget = () => Math.min(Math.max(0, num(deployWaitMs, 150_000)), remaining())
  const busyBudget = () => Math.min(Math.max(0, num(busyWaitMs, BUSY_WAIT_CAP_MS)), remaining())
  // 1.3.7：meta 阶段每个 HTTP 都吃剩余预算（旧版各挂默认 30s，串起来 90s+ 外层早已 504）。
  const metaTimeout = () => Math.max(1_000, remaining())
  const budgetExhausted = () => ({ ok: false, error: `免费通道总预算（${Math.round(budgetMs / 1000)} 秒）在准备阶段已耗尽`, reason: "timeout" })
  // 共享建 app 任务不继承本调用方预算（别的调用方还在等它）——照 llm.fetchCatalog 模式独立竞速，
  // 到点回退现有 metas，不 abort 共享任务。
  const raceBudget = (task, ms) =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), Math.max(0, ms))
      if (timer.unref) timer.unref()
      task.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        () => {
          clearTimeout(timer)
          resolve(null)
        }
      )
    })
  if (!appMeta || !str(appMeta.app_id)) {
    const hit = metaCache.get(key)
    if (hit && Date.now() - hit.at < META_TTL_MS) {
      appMeta = hit.meta
    } else {
      if (remaining() <= 0) return budgetExhausted()
      const fetched = await resolveAppMeta({ token, fetchImpl, signal, timeoutMs: metaTimeout(), deadlineAt: startedAt + budgetMs })
      if (!fetched.ok) return { ok: false, error: fetched.error, reason: fetched.reason || "meta" }
      appMeta = fetched.meta
      // 1.3.18：作废窗口内的旧快照不得回写 metaCache（5min TTL 会让已删 app 长期复活）。
      if (!fetched[STALE_APPS]) {
        metaCache.set(key, { meta: appMeta, at: Date.now() })
        capMap(metaCache)
      }
    }
  }
  const { prompt, truncatedChars } = flattenMessagesWithMeta(messages)
  if (!prompt) return { ok: false, error: "messages 里没有可用的文本内容", reason: "input" }
  // 并行池：GUI/网关会同时探测多个模型，而 app 回合锁是 1 app = 1 轮。
  // 取「当前没有在跑的 app」；全忙且池未满就按需建一个（首次慢，之后常驻复用）。
  const poolHit = appPoolCache.get(key)
  // 1.3.3：这里原来只在 APP_DELETING 分支里 capMap 一次，过期条目永久留在共享 Map 里
  // （键数 = 账号数，长跑进程只增不减）。命中即判过期并顺手删掉。
  let metas = null
  // 1.3.18：池快照是否来自作废窗口内的旧 GET——建 app 回落 upstreamBase 时据此决定是否回写共享池。
  let upstreamStale = false
  if (poolHit) {
    if (Date.now() - poolHit.at < APP_POOL_TTL_MS) metas = poolHit.metas.slice()
    else appPoolCache.delete(key)
  }
  if (!metas) {
    if (remaining() <= 0) return budgetExhausted()
    const listed = await fetchAppMetas({ token, fetchImpl, signal, timeoutMs: metaTimeout() })
    // 1.3.7：池拉取的鉴权拒绝直接透传——旧版吞成空 metas 拿缓存 meta 先跑一轮才暴露 auth，自愈延迟。
    if (!listed.ok && listed.reason === "auth") return { ok: false, error: listed.error, reason: "auth" }
    metas = listed.ok ? listed.metas.slice() : []
    upstreamStale = Boolean(listed[STALE_APPS])
    // ③：失败回落短 TTL（30s），不让一次拉取失败把并发池锁死整整 60s。
    // 1.3.8：缓存存副本——下面 metas.unshift(appMeta) 会原地改数组，旧版把 metaCache 的旧 app
    // （可落后上游 5 分钟、已删/已停）注入共享池，TTL 内被并发请求当「上游在列」候选选中。
    // 1.3.18：作废窗口内的旧快照不得回写共享池（60s TTL 内并发请求会再次选中已删 app）。
    if (!upstreamStale) {
      appPoolCache.set(key, { metas: metas.slice(), at: listed.ok ? Date.now() : Date.now() - APP_POOL_TTL_MS + 30_000 })
      capMap(appPoolCache)
    }
  }
  // 1.3.9：建 app 竞速回落用的「上游纯净列表」必须在 unshift 本地 appMeta 之前快照——否则竞速期间
  // 池缓存过期时 base 回含 unshift 旧 app 的 metas 并以全新 60s TTL 写回，把已删/已停的 metaCache
  // 旧 app 重新注入共享池（1.3.8 的副本修复在此分支重现）。
  const upstreamBase = metas.slice()
  if (!metas.some((m) => str(m.app_id) === str(appMeta.app_id))) metas.unshift(appMeta)
  const idle = (m) => !freeGates.get(`${str(m.app_id)}:${key}`)?.active
  // 1.2.1：冷却中的 app（刚取消/刚 busy）优先避开——服务端回合可能还在跑，抢它只会悬挂。
  const ready = (m) => idle(m) && !cooledUntil(m.app_id, key)
  // 1.3.7：host_ip 为空的候选（created 未部署）不参与选择——选中它 runOnce 立即 meta 错（503），
  // 不如在忙但有效的 running app 上排队。
  const candidates = metas.filter((m) => str(m.host_ip))
  let picked = candidates.find(ready)
  if (!picked && metas.length < MAX_PARALLEL_APPS && remaining() > 0) {
    const createdMeta = await raceBudget(createPooledApp({ token, fetchImpl, key }), remaining())
    if (createdMeta) {
      const hit = appPoolCache.get(key)
      const hitFresh = Boolean(hit && Date.now() - hit.at < APP_POOL_TTL_MS)
      // 1.3.9：缓存过期回落 upstreamBase（unshift 前的上游副本）而非含旧 app 的 metas；写回存 slice。
      const base = hitFresh ? hit.metas.slice() : upstreamBase.slice()
      if (!base.some((m) => str(m.app_id) === str(createdMeta.app_id))) base.push(createdMeta)
      metas = base
      // 1.3.18：upstreamBase 来自作废窗口内的旧快照且无新鲜池命中时，不得回写共享池（本轮仍可用）。
      if (hitFresh || !upstreamStale) {
        appPoolCache.set(key, { metas: metas.slice(), at: Date.now() })
        capMap(appPoolCache)
      }
      picked = metas.filter((m) => str(m.host_ip)).find(ready)
    }
  }
  // 全在冷却但闸门空闲：回合可能已结束，仍可用——挑冷却最早到期的（最可能已跑完）。
  if (!picked) {
    const idleApps = candidates.filter(idle)
    idleApps.sort((a, b) => cooledUntil(a.app_id, key) - cooledUntil(b.app_id, key))
    picked = idleApps[0]
  }
  if (!picked) picked = candidates[0] || appMeta
  appMeta = picked
  // heldGateKey 只释放自己真正持有的闸门（APP_DELETING 换 app 时先释放旧闸再抢新闸）。
  let gateKey = `${str(appMeta.app_id)}:${key}`
  let heldGateKey = null
  // 1.3.3：排队期间客户端可能已经取消（流式取消很常见）。不接取消 = 请求白挂到闸门 120s 到期，
  // 更糟的是闸门轮到自己后还会替一个已取消的请求发 prompt（白扣额度）。
  if (signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }
  // 1.3.4：总预算在排队前就耗尽（meta 拉取/建池吃掉）→ 如实超时，不再白排 120s 闸门。
  if (remaining() <= 0) {
    return { ok: false, error: `免费通道总预算（${Math.round(budgetMs / 1000)} 秒）在排队前已耗尽`, reason: "timeout" }
  }
  const acquired = await acquireFreeGate(gateKey, gateBudget(), signal)
  if (!acquired) {
    return signal?.aborted
      ? { ok: false, error: "已取消", reason: "aborted" }
      : remaining() <= 0
        ? { ok: false, error: `免费通道总预算（${Math.round(budgetMs / 1000)} 秒）已耗尽：等不到项目空闲`, reason: "timeout" }
        : { ok: false, error: "免费通道排队超时（免费模型同一项目串行执行），请稍后重试", reason: "busy" }
  }
  heldGateKey = gateKey
  try {
    let result = await runCodingPrompt({
      token,
      meta: appMeta,
      text: prompt,
      providerId,
      signal,
      truncatedChars,
      // 1.3.3：连接池在过去是死代码——只有测试传 reuse，生产入口从不传，于是每轮都重新
      // TLS + init_root + new_session（注释宣称省下的那 3-5 秒从未省下）。
      reuse: true,
      timeoutMs: perCallTimeout(), deadlineAt: startedAt + budgetMs,
      idleTimeoutMs,
      firstByteMs,
      busyWaitMs: busyBudget(),
      deployWaitMs: deployBudget(),
      onDelta,
      onPromptSent,
      onUpstreamError,
      WebSocketImpl,
      fetchImpl
    })
    // 缓存里的 app 已被删除/正在删除（APP_DELETING / APP_NOT_FOUND）：丢缓存重取 app 再试一次。
    // 实测 2026-12-10：旧 app 被删后 metaCache 仍指向它，所有免费模型红 ✗「APP_DELETING」。
    // 1.3.3：重跑必须证明「本轮还没往客户端吐过字」——否则用户会看到
    // 「第一段 + 第二段 + 又一遍完整答案」，而且白扣一次免费额度（与 412 重试的守卫一致）。
    // 注意不能要求「prompt 未发出」：APP_DELETING / MODEL_UNSUPPORTED 恰恰都是 prompt 已发之后才报，
    // 那时 prompt 根本没被执行（app 已删 / 路由未激活），重跑不会重复计费。
    if (!result.ok && !result.deltasEmitted && /APP_DELETING|APP_NOT_FOUND/iu.test(str(result.error))) {
      // 1.3.7：预算耗尽就不再重取 app/重抢闸门/重跑（旧版无 remaining 检查，白发一轮 PATCH+runOnce）。
      if (remaining() <= 1_000) return result
      metaCache.delete(key)
      capMap(metaCache)
      // 2s apps memo 里也可能还留着已删 app，一并作废（代际 +1 拦住在途 GET 的旧快照回写）。
      bumpAppsEpoch(key)
      appsMemo.delete(key)
      // 1.3.2：既要清 metaCache，也要清**并发池候选表**——appPoolCache 里还留着这个已删除的 app，
      // 下次挑 app 又会选中它（freeGates 冷却一过就中招），表现为「修好了又开始红 APP_DELETING」。
      const stalePool = appPoolCache.get(key)
      if (stalePool?.metas) {
        appPoolCache.set(key, {
          metas: stalePool.metas.filter((m) => str(m.app_id) !== str(appMeta.app_id)),
          at: stalePool.at
        })
        capMap(appPoolCache)
      }
      const fresh = await resolveAppMeta({ token, fetchImpl, signal, timeoutMs: metaTimeout(), deadlineAt: startedAt + budgetMs })
      if (fresh.ok && str(fresh.meta.app_id) !== str(appMeta.app_id)) {
        const oldEntry = connectionPool.get(poolKey(token, appMeta))
        if (oldEntry) {
          connectionPool.delete(poolKey(token, appMeta)) // 旧 app 的池条目作废
          evictPoolEntry(oldEntry)
        }
        releaseFreeGate(heldGateKey)
        heldGateKey = null
        gateKey = `${str(fresh.meta.app_id)}:${key}`
        // 1.3.6：换 app 重抢闸门也要接取消（旧版漏传 signal，已 abort 的请求仍干等到预算耗尽误判 busy）。
        const reacquired = await acquireFreeGate(gateKey, gateBudget(), signal)
        if (!reacquired) {
          result = signal?.aborted
            ? { ok: false, error: "已取消", reason: "aborted" }
            : remaining() <= 0
              ? { ok: false, error: `免费通道总预算（${Math.round(budgetMs / 1000)} 秒）已耗尽：等不到项目空闲`, reason: "timeout" }
              : { ok: false, error: "免费通道排队超时（免费模型同一项目串行执行），请稍后重试", reason: "busy" }
        } else {
          heldGateKey = gateKey
          appMeta = fresh.meta
          if (!fresh[STALE_APPS]) {
            metaCache.set(key, { meta: appMeta, at: Date.now() })
            capMap(metaCache)
          }
          result = await runCodingPrompt({
            token,
            meta: appMeta,
            text: prompt,
            providerId,
            signal,
            truncatedChars,
            timeoutMs: perCallTimeout(), deadlineAt: startedAt + budgetMs,
            idleTimeoutMs,
            firstByteMs,
            busyWaitMs: busyBudget(),
            deployWaitMs: deployBudget(),
            onDelta,
            onPromptSent,
            onUpstreamError,
            WebSocketImpl,
            fetchImpl
          })
        }
      } else if (!fresh.ok) {
        result = { ok: false, error: fresh.error, reason: fresh.reason || "meta" }
      }
    }
    // 模型代理路由没激活（VIBEX_CODING_PROXY_MODEL_UNSUPPORTED）：用 llm_test:true 激活再重试。
    // 激活是异步生效的，首次重试可能仍报 unsupported → 退避 3s 再激活+重试，最多 3 轮。
    for (
      let attempt = 0;
      attempt < 3 &&
      !result.ok &&
      !result.deltasEmitted &&
      /MODEL_UNSUPPORTED/iu.test(str(result.error)) &&
      providerId;
      attempt += 1
    ) {
      // 1.3.4：每轮都吃退避 + 一次执行，总预算管住这条循环（否则 3 次重试能把 180s 预算拖穿）。
      // 1.3.7：首轮（attempt 0）也查剩余预算——旧版只查 attempt>0，预算耗尽仍白发一次 PATCH + 1s runOnce。
      if (remaining() <= 1_000) break
      if (attempt > 0) {
        // 1.3.11（效率）：激活是异步生效的，固定 3s 退避实测白等（fast 上游 3.0s / slow 6.6s）。
        // 改 800ms/1600ms 阶梯：首轮重试大概率已生效，未生效再等长一点。
        await sleep(Math.min(attempt === 1 ? 800 : 1_600, remaining()))
      }
      const act = await switchCodingModel({ token, appId: appMeta.app_id, providerId, llmTest: true, fetchImpl, signal, timeoutMs: metaTimeout() })
      if (!act.ok) break
      result = await runCodingPrompt({
        token,
        meta: appMeta,
        text: prompt,
        providerId,
        signal,
        truncatedChars,
        timeoutMs: perCallTimeout(), deadlineAt: startedAt + budgetMs,
        idleTimeoutMs,
        firstByteMs,
        busyWaitMs: busyBudget(),
        deployWaitMs: deployBudget(),
        onDelta,
        onPromptSent,
        onUpstreamError,
        WebSocketImpl,
        fetchImpl
      })
    }
    return result
  } finally {
    if (heldGateKey) releaseFreeGate(heldGateKey)
  }
}

// 测试入口（池驱逐 / 共享实例 / 闸门）：不参与运行时契约
export const poolInternals = {
  connectionPool,
  metaCache,
  appsMemo,
  appsInflight,
  appPoolCache,
  lastSwitch,
  freeGates,
  appCooldowns,
  staleWakeAt,
  markCooldown,
  cooledUntil,
  putPooled,
  takePooled,
  evictPoolEntry,
  acquireFreeGate,
  releaseFreeGate,
  accountKeyOf,
  POOL_MAX,
  POOL_TTL_MS,
  STALE_REPLACE_MS
}
