import { API, UC } from "./context.mjs"
import { isVibexAuthFailure, num, request, str } from "./http.mjs"
import { bizCodeOf, credentialKind, vibexHeaders, newerWebToken } from "./auth.mjs"
import { accountSession } from "./store.mjs"

// 额度卡片：只有拿到 VibeX 网页令牌才有数据（RunningHub API Key 本身查不到配额）。
// 两条铁律：厂商报了 used 就原样给；没报额度就省略 used，绝不填 0。
// 缓存/单飞挂 globalThis：网关与 GUI 双份加载共享（D5），不再各打各的上游。
const CACHE_TTL = 60_000
const cache = (globalThis.__magpieVibexUsage ??= new Map())
const inflight = (globalThis.__magpieVibexUsageInflight ??= new Map())

// 1.3.2：上游 reset_at 可能是 epoch 秒/毫秒数字，也可能是 ISO 串。宿主 when() 只对 number 做
// 秒→毫秒换算，字符串数字会 Invalid Date。这里统一成「数字毫秒」或原样 ISO 串。
function toWhen(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value
  }
  const text = str(value).trim()
  if (!text) return undefined
  if (/^\d{9,13}$/u.test(text)) {
    const epoch = Number(text)
    return epoch < 1e11 ? epoch * 1000 : epoch
  }
  return text
}

function windowOf({ id, name, label, used, amount, limit, unit, balance, display, aside, resetAt, resetsAt }) {
  // 契约权威字段是 name/resetsAt（resetAt 宿主不认）。
  // 1.3.3：宿主 usage 契约写得很明确——`used` 是 **0–100 的百分比**，
  // 「窗口自己的计数」走 `amount / limit / unit`（原文：“amount? / limit? / unit?
  // (the window's own count, when it counts in amounts: amount of limit used, in unit)”）。
  // 旧版把 raw token 数塞进 used（例如 1234567），GUI 按百分比渲染 → 进度条爆表。
  const window = { id, name: name || label, ...(display ? { display } : {}) }
  if (Number.isFinite(used) && used >= 0 && used <= 100) window.used = used
  if (Number.isFinite(amount)) {
    window.amount = amount
    if (Number.isFinite(limit) && limit > 0) window.limit = limit
    if (unit) window.unit = unit
  } else if (Number.isFinite(limit) && limit > 0 && unit) {
    // 只有总量没有已用量：仍要把它报给宿主（路由按 unit 比较）
    window.limit = limit
    window.unit = unit
  }
  // 预付费钱包（积分）：没有总量，按契约用 balance，不给 used
  if (Number.isFinite(balance)) {
    window.balance = balance
    if (unit) window.unit = unit
  }
  if (aside) window.aside = aside
  const reset = resetsAt || resetAt
  if (reset) window.resetsAt = reset
  return window
}

async function fetchPointSummary({ token, fetchImpl, signal }) {
  const result = await request({
    url: `${UC}/point/summary`,
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: {},
    timeoutMs: 12_000,
    fetchImpl,
    signal
  })
  if (result.status === 401 || isVibexAuthFailure(result.json)) return { authFail: true }
  // 1.3.16：成功码走 bizCodeOf（fail-closed）——旧版 Number(code) 把 [0]/false/" " 强转成 0，
  // 畸形信封的 data 被当真实积分余额画进额度窗（编造读数）。缺失码仍不算成功。
  if (!result.ok || !result.json || bizCodeOf(result.json.code) !== 0) return null
  return result.json.data ?? null
}

async function fetchLiteUsage({ token, fetchImpl, signal }) {
  const result = await request({ url: `${API}/me/lite-usage`, headers: vibexHeaders(token), timeoutMs: 12_000, fetchImpl, signal })
  // 契约 §P4.3/B6：只有真 401 才 expired；403（欠费/WAF/无权）必须 kept——
  // expired 是粘性标记，一次误判长期红卡。
  if (result.status === 401) return { authFail: true }
  if (result.status === 403) return { kept: true, note: "VibeX 额度接口返回 403（无权/风控），登录态保留" }
  if (!result.ok || !result.json) return null
  // 200 也可能藏业务失效信封（412 令牌轮换等）：归一为 kept+提示，不当数据也不误标 expired。
  if (isVibexAuthFailure(result.json)) {
    return { kept: true, note: "VibeX 网页令牌已轮换/失效，请重新一键导入本机登录态（对话通道会自动自愈）" }
  }
  return result.json
}

function buildWindows({ lite, points }) {
  // ③：显式 null/空串视为「厂商未报」（Number(null)=0 会误判报了 0 → 画假 0）。
  // 1.3.17：改走 bizCodeOf 单一来源（与 auth/renew/http/rh-key 的 fail-closed 同口径）——旧版裸 Number(v)
  // 把 []/false/" " 强转成 0（Number([])=0、Number(false)=0、Number(" ")=0 全有限），畸形值被当「厂商报了 0」
  // → used=0 / balance=0 / display "0 point" 全是编造读数（契约6：未报数值省略不编造）。bizCodeOf 对
  // 非数字非空白数字串一律 NaN，{} 本就 NaN，真实 0/"0" 仍 finite 照报。
  const reported = (v) => Number.isFinite(bizCodeOf(v))
  // /me/lite-usage 的字段可能在信封顶层，也可能在 data 里：两种都认，避免额度卡整块空白
  const liteData = lite && typeof lite === "object" && lite.data && typeof lite.data === "object" ? lite.data : lite
  const windows = []
  if (liteData && !liteData.kept && !liteData.authFail) {
    const used = num(liteData.tokens_weighted)
    const limit = num(liteData.daily_token_limit_weighted)
    // 铁律：厂商没报 used（tokens_weighted 缺失）就绝不写 used=0（0=已用尽会误路由）
    const hasUsed = reported(liteData?.tokens_weighted)
    const hasLimit = limit > 0
    // 1.3.5：超额（used>limit）时 pct 会 >100，windowOf 的 0–100 门槛把 used 整个丢掉，
    // 恰好在最需要进度指示的超额告警时刻消失。钳到 [0,100] 再给 used；amount/limit 保留原值。
    const pct = hasUsed && hasLimit ? Math.min(100, Math.max(0, Number(((used / limit) * 100).toFixed(2)))) : undefined
    windows.push(
      windowOf({
        id: "vibex-lite-daily",
        label: "VibeX 每日 Lite 额度",
        // 契约：used 只放百分比；窗口自己的计数走 amount / limit / unit（1.3.3，旧版把 raw token
        // 塞进 used → GUI 按百分比渲染，进度条爆表）。两套都给：份额用 used，明细用 amount/limit。
        used: pct,
        amount: hasUsed ? used : undefined,
        // 1.3.6：limit/unit 不再闸在 hasUsed 上——厂商只报总量没报已用量时，windowOf 的 limit-only
        // 分支（「只有总量没有已用量仍要报给宿主」）旧版永远走不到，实报的每日总量被丢光。
        limit: hasLimit ? limit : undefined,
        unit: hasUsed || hasLimit ? "tokens" : undefined,
        display: hasUsed
          ? `${(used / 10_000).toFixed(1)} 万${hasLimit ? ` / ${(limit / 10_000).toFixed(0)} 万` : ""} tokens`
          : undefined,
        aside: reported(liteData.cost_yuan) ? `≈¥${num(liteData.cost_yuan).toFixed(2)}` : undefined,
        // 1.3.2：别用 str() 把 epoch 数字变成字符串——宿主 when() 只对 number 做「秒→毫秒」换算，
        // 字符串 "1765900000" 会走 Date 构造 → Invalid Date → 整条重置时间被丢掉。
        resetsAt: toWhen(liteData.reset_at)
      })
    )
  }
  if (points && !points.authFail) {
    // 厂商没报余额就不画「0 point」（缺数省略，不编造）。
    const hasBalance = reported(points.balancePoint)
    const balance = num(points.balancePoint)
    // 1.3.3：上游 `balanceUnit` **不是单位名**，是「积分池分组键」（实测 balanceUnit:"30000"、
    // paidUnit:"0"，而 activityUnit 同为 "30000"），当单位显示会印出「30 30000」。单位固定 point，
    // 分组键不进展示；最近过期时间才是用户真需要的信息（48h 到期积分）。
    const expireAt = toWhen(points.nearestExpireTime)
    windows.push(
      windowOf({
        id: "vibex-points",
        label: "RunningHub 积分余额",
        // 契约：预付费钱包没有总量 → 用 balance + unit（宿主据此在账号间按余额排序，plugins#3950）
        balance: hasBalance ? balance : undefined,
        unit: hasBalance ? "point" : undefined,
        resetsAt: expireAt,
        display: hasBalance
          ? `${balance.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} point`
          : undefined,
        aside: [
          points.billingVersion ? `计费版本 ${str(points.billingVersion)}` : "",
          expireAt ? "最近一批积分即将到期" : ""
        ]
          .filter(Boolean)
          .join(" · ") || undefined
      })
    )
  }
  return windows
}

// 调用方取消只竞速自己的等待，不 abort 共享任务（A 取消不连带 B；共享 fetch 有内部超时兜底）。
function raceCancel(promise, signal) {
  // 1.3.14：鸭子 signal 防御（对齐 tools.raceSignal/http.timeoutSignal）——没有事件接口就当
  // 「不可取消」，旧版直接 addEventListener 同步抛 → usage 整卡报错；只有 add 没有 remove 的
  // 包装对象在清理时抛 → Promise 永不 settle（额度卡挂死）。
  if (!signal || typeof signal.addEventListener !== "function") return promise
  if (signal.aborted) return Promise.resolve({ cancelled: true })
  return new Promise((resolve) => {
    const onAbort = () => resolve({ cancelled: true })
    signal.addEventListener("abort", onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener?.("abort", onAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener?.("abort", onAbort)
        resolve({ error: String(error?.message ?? error) })
      }
    )
  })
}

/**
 * usage(getAuth, provider, {signal})：getAuth 给的是 magpie 账号记录。
 * 记录里 metadata.vibexToken 是「网页令牌 / 一键导入」登录时存下的站点令牌；
 * 同账号分会话里若有更新的轮换令牌，优先用它（记录可能滞后，loader/tools 已自愈）。
 */
export function usageHook({ fetchImpl, directory } = {}) {
  return async (getAuth, _provider, { signal } = {}) => {
    const record = (await getAuth?.()) ?? {}
    const metadata = record?.metadata && typeof record.metadata === "object" ? record.metadata : {}
    // 1.3.14：metadata 与顶层两枚皆 web 时按 exp 择优（与 store/llm/plugin 四读取器同源）。
    const topKey = str(record?.key).trim() || str(record?.access).trim() || str(record?.apiKey).trim()
    // 1.3.16：与 store.readCredential / llm.credentials 同口径 trim——旧版 str() 不 trim，
    // vibexToken:"   " 是 truthy，绕过「无网页令牌」早退，拿空白 Bearer 白打两次上游并把 plan 报成 VibeX。
    const metaWeb = str(metadata.vibexToken ?? record?.vibexToken).trim()
    const topWeb = credentialKind(topKey) === "web" ? topKey : ""
    let token = metaWeb && topWeb ? (newerWebToken(metaWeb, topWeb) || metaWeb) : (metaWeb || topWeb)
    if (!token) {
      return { plan: "RunningHub API Key", windows: [] }
    }
    // 1.3.18：与 store/plugin 同源 trim——宿主记录 userId 带前后空白（accounts import 补字段 /
    // GUI 编辑 metadata）时，accountSession 的 sameUser 比对失配、指纹漂移认领失效，
    // usage 拿过期记录令牌探针 401 → 粘性 signIn:expired 红卡（对话通道已 trim 不受影响）。
    const userId = str(metadata.userId).trim()
    const { session } = accountSession(directory, { webToken: token, userId })
    // 1.3.8：与 store/llm 一致择优——会话旧令牌不得无条件压过宿主记录新令牌。
    // ensureFreshWeb 写盘失败仍返回新令牌（1.3.7）→ refresh 写进记录、会话停在旧 token，
    // 旧版 usage 拿旧 token 探针 401 → 粘性 signIn:expired 红卡，而对话通道（择优）正常。
    if (str(session.webToken)) token = newerWebToken(str(session.webToken).trim(), token) || token
    if (signal?.aborted) return { plan: "VibeX", windows: [], error: "已取消" }
    const now = Date.now()
    const cached = cache.get(token)
    if (cached && cached.expiresAt > now) return cached.value
    let task = inflight.get(token)
    if (!task) {
      task = (async () => {
        const [lite, points] = await Promise.all([
          fetchLiteUsage({ token, fetchImpl }),
          fetchPointSummary({ token, fetchImpl })
        ])
        return { lite, points }
      })().finally(() => inflight.delete(token))
      inflight.set(token, task)
    }
    const fetched = await raceCancel(task, signal)
    if (fetched?.cancelled) return { plan: "VibeX", windows: [], error: "已取消" }
    const lite = fetched?.lite
    const points = fetched?.points
    // 真 401 才标 expired（网络抖动/5xx 不标，让宿主下次重试）；额度卡如实告知需重登。
    if (lite?.authFail) {
      const value = { plan: "VibeX", windows: [], signIn: "expired", error: "VibeX 网页登录态已过期，请重新一键导入本机登录态" }
      cache.set(token, { value, expiresAt: now + 5_000 })
      return value
    }
    if (lite?.kept) {
      const value = { plan: "VibeX", windows: [], signIn: "kept", error: str(lite.note) }
      cache.set(token, { value, expiresAt: now + 5_000 })
      return value
    }
    // 1.3.8：积分源的鉴权失败（vibex 域令牌在 UC 恒 412 / 已轮换）与真瞬态区分——
    // 旧版一律归 null 并宣称「网络/上游瞬时失败，稍后自动重试」，该类账号每个 TTL 永久打一次
    // 无效请求 + 永久误导文案。现 fetchPointSummary 对 auth 失败返 {authFail:true}，据此改文案。
    const pointsAuthFail = Boolean(points?.authFail)
    const pointsData = pointsAuthFail ? null : points
    // 1.3.14：points 腿回空 data:{} 仍是 truthy——旧版把「lite 失败 + points 空对象」按 60s
    // 成功缓存，瞬态失败 60s 内额度窗空白。按实报腿数分级 TTL：双腿 60s / 单腿 30s / 全失败 5s。
    const pointsReal = Boolean(pointsData) && typeof pointsData === "object" && Object.keys(pointsData).length > 0
    const realLegs = (lite ? 1 : 0) + (pointsReal ? 1 : 0)
    const value = {
      plan: str(metadata.plan) || (pointsData?.billingVersion ? `RH ${str(pointsData.billingVersion)}` : "VibeX"),
      windows: buildWindows({ lite, points: pointsData })
    }
    // 1.3.7：部分源失败要明示「没取到」而非「没有」——旧版静默缺窗，GUI/路由无从分辨。
    if (!lite && !pointsData) {
      value.error = pointsAuthFail
        ? "Lite 额度本次没取到；此令牌不支持积分查询或已轮换（积分窗口省略）"
        : "额度本次没取到（网络/上游瞬时失败），稍后自动重试"
    } else if (!lite) {
      value.error = "Lite 每日额度本次没取到（网络/上游瞬时失败），积分窗口照常；稍后自动重试"
    } else if (!pointsReal) {
      value.error = pointsAuthFail
        ? "此令牌不支持积分查询或已轮换，积分窗口省略（Lite 额度窗口照常）"
        : "RunningHub 积分本次没取到（网络/上游瞬时失败），Lite 额度窗口照常；稍后自动重试"
    }
    cache.set(token, { value, expiresAt: now + (realLegs === 2 ? CACHE_TTL : realLegs === 1 ? 30_000 : 5_000) })
    while (cache.size > 64) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
    return value
  }
}