import { API, UC, WEB_ORIGIN } from "./context.mjs"
import { describeError, isVibexAuthFailure, request, str } from "./http.mjs"

const BEARER = /^bearer\s+/iu

// 用户粘贴的东西可能带 Bearer / 引号 / 换行，统一清一遍。
export function normalizeKey(raw) {
  let value = str(raw).trim()
  if (!value) return ""
  value = value.replace(BEARER, "").trim()
  value = value.replace(/^["'`]+/u, "").replace(/["'`]+$/u, "").trim()
  if (value.includes("Rh-Accesstoken=")) {
    // 有人会把整条 Cookie 头粘进来
    const match = value.match(/Rh-Accesstoken=([^;\s]+)/iu)
    if (match) {
      // 1.3.2：畸形 percent-encoding（%zz、%E4%B8 这种截断序列）会让 decodeURIComponent 抛
      // URIError，而 normalizeKey 在 authorize / loader 热路径上被同步调用 → 整条登录路径失败。
      // 解不开就按原样用（真令牌本身不含 %，含 % 的多半就是原始 cookie 值）。
      try {
        value = decodeURIComponent(match[1])
      } catch {
        value = match[1]
      }
    }
  }
  return value
}

export function isJwt(key) {
  // 1.3.2：形状像三段 JWT 还不够——带两个点的普通 API Key 也会命中（三段各 ≥8 字符）。
  // 真正的网页令牌必须载荷能解析成对象（decodeJwt 非空），否则会被错塞进 webToken 槽。
  const shape = /^[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/u.test(str(key))
  return shape && decodeJwtShape(key) !== null
}

// 只按形状解析载荷（不看是否 JWT 形状）：decodeJwt 与 isJwt 共用，避免两者互相递归。
function decodeJwtShape(key) {
  try {
    const parts = str(key).split(".")
    if (parts.length !== 3) return null
    const payload = parts[1].replace(/-/gu, "+").replace(/_/gu, "/")
    const padded = payload.padEnd(payload.length + ((4 - (payload.length % 4)) % 4), "=")
    const binary = atob(padded)
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
    const parsed = JSON.parse(new TextDecoder().decode(bytes))
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}

export function decodeJwt(key) {
  if (!isJwt(key)) return null
  return decodeJwtShape(key)
}

// Rh-Accesstoken 的 JWT 载荷是 {sub, epoch, exp, created, username, userRegion}（实测）
export function jwtExpiry(key) {
  const claims = decodeJwt(key)
  const raw = claims?.exp
  // 1.3.2：只认秒级数字。原来 Number(exp) 把 true 变 1（1970，视作永久过期）、把毫秒数原样乘 1000
  // （9.99e15，永不过期永不续期）、把缺失当「永不溢出」。判定不了就返回 null，由调用方当「需续期」处理。
  const exp = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{9,11}$/u.test(raw.trim()) ? Number(raw.trim()) : Number.NaN
  if (!Number.isFinite(exp) || exp <= 0) return null
  // 秒级时间戳的合理区间（2001-09 ~ 2286）：超出说明单位不是秒，别猜
  if (exp < 1_000_000_000 || exp > 10_000_000_000) return null
  return exp * 1000
}

export function isExpired(key, skewMs = 60_000) {
  const expiry = jwtExpiry(key)
  if (expiry === null) return false
  return expiry - skewMs <= Date.now()
}

// 凭据类型判定：VibeX 网页令牌（JWT）给站点接口用；其余当 RunningHub API Key 给 LLM 网关用。
export function credentialKind(key) {
  if (!key) return "none"
  return isJwt(key) ? "web" : "apiKey"
}

// 前端生成的租户 id（localStorage rh_vc_web.tenant_id）只用于灰度/埋点，服务端不校验具体值。
// 这里按令牌做确定性派生：同一账号永远同一个，不污染服务端统计，也不用额外存一份状态。
export function tenantOf(key) {
  const source = str(key)
  let hash = 0x811c9dc5
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const hex = hash.toString(16).padStart(8, "0")
  return `${hex.slice(0, 8)}-${hex.slice(0, 4)}-4${hex.slice(1, 4)}-8${hex.slice(0, 3)}-${hex}${hex.slice(2, 6)}`
}

export function vibexHeaders(key, extra = {}) {
  const token = str(key).replace(BEARER, "")
  if (!token) return { ...extra }
  return {
    Authorization: `Bearer ${token}`,
    "RH-TOKEN": token,
    "X-Tenant-Id": tenantOf(token),
    "X-Vibex-Locale": "zh-CN",
    Accept: "application/json",
    Origin: WEB_ORIGIN,
    Referer: `${WEB_ORIGIN}/`,
    ...extra
  }
}

/**
 * 验真：/vc/api/capabilities 是最轻的鉴权探针（实测未登录 401 TOKEN_MISSION，登录 200）。
 * 同时用 /vc/api/me/wallet-balance 拿余额当账号标签的一部分。
 */
export async function verifyWebToken(token, { fetchImpl, signal, timeoutMs = 15_000 } = {}) {
  const headers = vibexHeaders(token)
  const capabilities = await request({ url: `${API}/capabilities`, headers, timeoutMs, fetchImpl, signal })
  if (!capabilities.ok) {
    if (isVibexAuthFailure(capabilities.json) || capabilities.status === 401 || capabilities.status === 403) {
      return { ok: false, reason: "auth", error: "令牌无效或已过期，请重新登录 VibeX" }
    }
    return { ok: false, reason: "network", error: describeError(capabilities), retryable: true }
  }
  const claims = decodeJwt(token)
  const userId = str(claims?.sub) || str(claims?.userId)
  const name =
    str(claims?.nickName) || str(claims?.user_name) || str(claims?.username) || (userId ? `RH·${userId.slice(-6)}` : "VibeX")
  // 钱包与资料互不依赖：并行拿，省一个串行 RTT（验真总时长 15+15+12 → 15+max(15,12)）。
  const [account, profile] = await Promise.all([
    request({ url: `${API}/me/wallet-balance`, headers, timeoutMs, fetchImpl, signal }),
    fetchUserProfile({ token, userId, fetchImpl, signal, timeoutMs })
  ])
  const balance = account.ok ? account.json : null
  return {
    ok: true,
    userId,
    name: str(profile?.nickName) || str(profile?.name) || name,
    expiresAt: jwtExpiry(token),
    capabilities: capabilities.json ?? null,
    wallet: balance ?? null,
    profile: profile ?? null
  }
}

/** RunningHub 用户中心：POST /uc/getUserInfo（实测同一 JWT 在两个域名都 200 code:0） */
export async function fetchUserProfile({ token, userId, fetchImpl, signal, timeoutMs = 12_000 } = {}) {
  if (!token) return null
  const result = await request({
    url: `${UC}/getUserInfo`,
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      Origin: WEB_ORIGIN,
      Referer: `${WEB_ORIGIN}/`
    },
    body: { userId },
    timeoutMs,
    fetchImpl,
    signal
  })
  if (!result.ok || !result.json || Number(result.json.code) !== 0) return null
  return result.json.data ?? null
}

/** 账户统一的展示标签：昵称 > 用户 id 尾号 */
export function accountLabel({ name, userId } = {}) {
  const label = str(name)
  if (label) return label
  const id = str(userId)
  return id ? `VibeX·${id.slice(-6)}` : "VibeX"
}
