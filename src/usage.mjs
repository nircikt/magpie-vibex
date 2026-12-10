import { UC } from "./context.mjs"
import { num, request, str } from "./http.mjs"
import { vibexHeaders } from "./auth.mjs"
import { API } from "./context.mjs"

// 额度卡片：只有拿到 VibeX 网页令牌才有数据（RunningHub API Key 本身查不到配额）。
// 两条铁律：厂商报了 used 就原样给；没报额度就省略 used，绝不填 0。
const CACHE_TTL = 60_000
const cache = new Map()

function windowOf({ id, label, used, limit, unit, display, aside, resetAt }) {
  const window = { id, label, ...(display ? { display } : {}) }
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    window.used = used
    window.limit = limit
    if (unit) window.unit = unit
  }
  if (aside) window.aside = aside
  if (resetAt) window.resetAt = resetAt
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
  if (!result.ok || !result.json) return null
  return result.json
}

function buildWindows({ lite, points }) {
  const windows = []
  if (lite) {
    const used = num(lite.tokens_weighted)
    const limit = num(lite.daily_token_limit_weighted)
    // 铁律：厂商没报 used（tokens_weighted 缺失）就绝不写 used=0（0=已用尽会误路由）
    const hasUsed = Number.isFinite(Number(lite?.tokens_weighted))
    const pct = hasUsed && limit > 0 ? Number(((used / limit) * 100).toFixed(2)) : undefined
    windows.push(
      windowOf({
        id: "vibex-lite-daily",
        label: "VibeX 每日 Lite 额度",
        used: pct,
        limit: pct === undefined ? undefined : 100,
        unit: "%",
        display: hasUsed
          ? `${(used / 10_000).toFixed(1)} 万 / ${(limit / 10_000).toFixed(0)} 万 tokens`
          : undefined,
        aside: lite.cost_yuan ? `≈¥${num(lite.cost_yuan).toFixed(2)}` : undefined,
        resetAt: str(lite.reset_at) || undefined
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
    const value = {
      plan: str(record?.metadata?.plan) || (points?.billingVersion ? `RH ${str(points.billingVersion)}` : "VibeX"),
      windows: buildWindows({ lite, points })
    }
    cache.set(token, { value, expiresAt: now + (lite || points ? CACHE_TTL : 5_000) })
    return value
  }
}
