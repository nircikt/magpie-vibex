import { UC } from "./context.mjs"
import { num, request, str } from "./http.mjs"
import { vibexHeaders } from "./auth.mjs"
import { API } from "./context.mjs"

// 额度卡片：只有拿到 VibeX 网页令牌才有数据（RunningHub API Key 本身查不到配额）。
// 两条铁律：厂商报了 used 就原样给；没报额度就省略 used，绝不填 0。
const CACHE_TTL = 60_000
const cache = new Map()

function windowOf({ id, name, label, used, limit, unit, display, aside, resetAt, resetsAt }) {
  // 契约权威字段是 name/resetsAt（resetAt 宿主不认）；used 与 limit 解耦：
  // 厂商报了 used 就原样给，limit 缺失用 display/aside 兜，绝不因 limit 缺失丢 used。
  const window = { id, name: name || label, ...(display ? { display } : {}) }
  if (Number.isFinite(used)) {
    window.used = used
    if (Number.isFinite(limit) && limit > 0) window.limit = limit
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
  if (!result.ok || !result.json || Number(result.json.code) !== 0) return null
  return result.json.data ?? null
}

async function fetchLiteUsage({ token, fetchImpl, signal }) {
  const result = await request({ url: `${API}/me/lite-usage`, headers: vibexHeaders(token), timeoutMs: 12_000, fetchImpl, signal })
  if (result.status === 401 || result.status === 403) return { authFail: true }
  if (!result.ok || !result.json) return null
  return result.json
}

function buildWindows({ lite, points }) {
  // /me/lite-usage 的字段可能在信封顶层，也可能在 data 里：两种都认，避免额度卡整块空白
  const liteData = lite && typeof lite === "object" && lite.data && typeof lite.data === "object" ? lite.data : lite
  const windows = []
  if (liteData) {
    const used = num(liteData.tokens_weighted)
    const limit = num(liteData.daily_token_limit_weighted)
    // 铁律：厂商没报 used（tokens_weighted 缺失）就绝不写 used=0（0=已用尽会误路由）
    const hasUsed = Number.isFinite(Number(liteData?.tokens_weighted))
    const hasLimit = limit > 0
    const pct = hasUsed && hasLimit ? Number(((used / limit) * 100).toFixed(2)) : undefined
    windows.push(
      windowOf({
        id: "vibex-lite-daily",
        label: "VibeX 每日 Lite 额度",
        // limit 缺失时仍原样报 used（raw tokens），不丢厂商数据
        used: pct !== undefined ? pct : (hasUsed ? used : undefined),
        limit: pct !== undefined ? 100 : undefined,
        unit: pct !== undefined ? "%" : (hasUsed ? "tokens" : undefined),
        display: hasUsed
          ? `${(used / 10_000).toFixed(1)} 万${hasLimit ? ` / ${(limit / 10_000).toFixed(0)} 万` : ""} tokens`
          : undefined,
        aside: liteData.cost_yuan ? `≈¥${num(liteData.cost_yuan).toFixed(2)}` : undefined,
        resetAt: str(liteData.reset_at) || undefined
      })
    )
  }
  if (points) {
    const balance = num(points.balancePoint)
    windows.push(
      windowOf({
        id: "vibex-points",
        label: "RunningHub 积分余额",
        display: `${balance.toLocaleString("zh-CN", { maximumFractionDigits: 2 })} ${str(points.balanceUnit) || "point"}`,
        aside: points.billingVersion ? `计费版本 ${str(points.billingVersion)}` : undefined
      })
    )
  }
  return windows
}

/**
 * usage(getAuth)：getAuth 给的是 magpie 账号记录。
 * 记录里 metadata.vibexToken 是本插件「网页令牌 / 一键导入」登录时存下的站点令牌。
 */
export function usageHook({ fetchImpl } = {}) {
  return async (getAuth) => {
    const record = (await getAuth?.()) ?? {}
    const token = str(record?.metadata?.vibexToken ?? record?.vibexToken)
    if (!token) {
      return { plan: "RunningHub API Key", windows: [] }
    }
    const now = Date.now()
    const cached = cache.get(token)
    if (cached && cached.expiresAt > now) return cached.value
    const [lite, points] = await Promise.all([
      fetchLiteUsage({ token, fetchImpl }),
      fetchPointSummary({ token, fetchImpl })
    ])
    // 真 401/403 才标 expired（网络抖动/5xx 不标，让宿主下次重试）；额度卡如实告知需重登。
    if (lite?.authFail) {
      const value = { plan: "VibeX", windows: [], signIn: "expired", error: "VibeX 网页���录态已过期，请重新一键导入本机登录态" }
      cache.set(token, { value, expiresAt: now + 5_000 })
      return value
    }
    const value = {
      plan: str(record?.metadata?.plan) || (points?.billingVersion ? `RH ${str(points.billingVersion)}` : "VibeX"),
      windows: buildWindows({ lite, points })
    }
    cache.set(token, { value, expiresAt: now + (lite || points ? CACHE_TTL : 5_000) })
    return value
  }
}
