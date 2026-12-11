import { API, UC, WEB_ORIGIN } from "./context.mjs"
import { describeError, isVibexAuthFailure, request, str } from "./http.mjs"

const BEARER = /^bearer\s+/iu

// 用户粘贴的东西可能带 Bearer / 引号 / 换行，统一清一遍。
export function normalizeKey(raw) {
  let value = str(raw).trim()
  if (!value) return ""
  // 1.3.6：先剥引号再剥 Bearer，并循环到稳定——旧顺序下 `"Bearer eyJ…"` 先剥 Bearer 不命中
  // （首字符是引号），剥引号后残留 `Bearer ` 前缀 → isJwt=false → 整条登录误落成 API Key 账号。
  for (let i = 0; i < 4; i += 1) {
    const before = value
    value = value.replace(/^["'`]+/u, "").replace(/["'`]+$/u, "").trim()
    value = value.replace(BEARER, "").trim()
    if (value === before) break
  }
  // 换行/空格折断的 JWT：去掉全部内部空白再判形状（真令牌本身不含空白）。
  value = value.replace(/\s+/gu, "")
  if (value.toLowerCase().includes("rh-accesstoken=")) {
    // 有人会把整条 Cookie 头粘进来（cookie 名大小写不敏感）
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
    // 1.3.14：数组载荷不是 claims 对象（旧版 typeof object 放行数组，占 web 槽且无 sub）。
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

export function decodeJwt(key) {
  if (!isJwt(key)) return null
  return decodeJwtShape(key)
}

// 1.3.16：业务码定型的单一来源（与 http.isVibexAuthFailure 的 asCode、vibex.call 的 numericCode 同口径）。
// 只认有限数字与非空白数字串；[]/false/{}/" " 一律 NaN，绝不强转成 0（成功）或 403/412（鉴权拒绝）。
// 缺失（undefined/null）同样是 NaN —— 调用方判 `!== 0` 时保持「无码不算成功」的既有语义。
export function bizCodeOf(value) {
  const numeric =
    (typeof value === "number" || (typeof value === "string" && value.trim() !== "")) && Number.isFinite(Number(value))
  return numeric ? Number(value) : Number.NaN
}

// 1.3.16：账号主体只认 string/number。str(false)="false"、str({})="[object Object]" 都是 truthy，
// 会让「无 sub 不可归属」的收养闸放行不可辨识的令牌，并把不同畸形令牌折叠成同一个 userId。
export function subjectOf(value) {
  return typeof value === "string" || typeof value === "number" ? str(value).trim() : ""
}

/** JWT 的账号主体（sub）；判不了归属就返回空串，由调用方拒绝收养。 */
export function jwtSubject(key) {
  return subjectOf(decodeJwt(str(key))?.sub)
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

// 1.3.6：会话缓存与账号记录两枚网页令牌都在时，取 exp 更大者（相等优先前者=会话）。
// 旧写法「会话无条件优先」会在续期写盘失败后永久用旧 access：宿主记录已拿到新令牌，
// 会话文件停在旧 token，旧 refresh_token 又被服务端轮换作废 → 到期 412 卡死，新令牌从头到尾没被看过。
export function newerWebToken(a, b) {
  const ta = str(a).trim()
  const tb = str(b).trim()
  if (!ta) return tb
  if (!tb) return ta
  const ea = jwtExpiry(ta)
  const eb = jwtExpiry(tb)
  if (ea !== null && eb !== null) return eb > ea ? tb : ta
  if (ea !== null) return ta
  if (eb !== null) return tb
  return ta
}

// 凭据类型判定：VibeX 网页令牌（JWT）给站点接口用；其余当 RunningHub API Key 给 LLM 网关用。
export function credentialKind(key) {
  if (!key) return "none"
  return isJwt(key) ? "web" : "apiKey"
}

// 前端生成的租户 id（localStorage rh_vc_web.tenant_id）只用于灰度/埋点，服务端不校验具体值。
// 1.3.13：优先按 JWT sub（账号 id）派生——令牌按 epoch 轮换，旧版哈希整枚令牌导致同一账号
// 每次轮换换一个租户 id，埋点把同一账号拆成多个租户；无 sub 再回落令牌哈希。
export function tenantOf(key) {
  // 1.3.14：sub 只认 string/number——false→"false"、object→"[object Object]" 会让不同畸形令牌
  // 折叠成同一常量串（跨账号租户碰撞）；判不了就回落令牌哈希。1.3.16：改走 jwtSubject 单一来源。
  const sub = jwtSubject(key)
  const source = sub || str(key)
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
 *
 * 1.3.10：`light:true` 只跑 capabilities 就返回（不发 wallet-balance / getUserInfo）。
 * 纯验真路径（续期候选、浏览器兜底、刷新后校验）只要「这个令牌还有效吗」，
 * 却各付两个额外 RTT，还要在 13s/45s 预算里抢时间——一条 200 的 capabilities 就够判活。
 * 登录主流程（methods.completeLogin / 一键导入）仍用全量，账号标签与余额照旧。
 */
export async function verifyWebToken(token, { fetchImpl, signal, timeoutMs = 15_000, light = false } = {}) {
  const headers = vibexHeaders(token)
  const capabilities = await request({ url: `${API}/capabilities`, headers, timeoutMs, fetchImpl, signal })
  if (!capabilities.ok) {
    // 1.3.6：403 只有在响应体是 JSON 对象时才算鉴权拒绝（对齐 renew.isAuthReject）——
    // CDN/WAF/限流的裸 403+HTML 不是令牌失效，旧写法把有效令牌判死、白丢登录/续期窗口。
    // 1.3.7：进一步要求信封含鉴权字段——JSON 形 WAF 403（{"error":"throttled"}）同样不是令牌失效。
    if (isVibexAuthFailure(capabilities.json) || capabilities.status === 401) {
      return { ok: false, reason: "auth", error: "令牌无效或已过期，请重新登录 VibeX" }
    }
    return { ok: false, reason: "network", error: describeError(capabilities), retryable: true }
  }
  // 1.3.7：HTTP 200 也可能藏鉴权业务码（epoch 轮换 → 200+{code:412,TOKEN_INVALID}）。
  // 验真主闸只看 response.ok 会把已作废令牌判 ok:true，被一键导入/续期收养写进会话与宿主记录。
  if (isVibexAuthFailure(capabilities.json)) {
    return { ok: false, reason: "auth", error: "令牌无效或已过期，请重新登录 VibeX" }
  }
  const claims = decodeJwt(token)
  // 1.3.16：sub/userId 走 subjectOf 定型——畸形 sub（false/{}/[]）不得伪装成合法账号身份，
  // 否则 plugin/llm 的归属闸会拿 "[object Object]" 当 userId 相等而收养他人令牌。
  const userId = jwtSubject(token) || subjectOf(claims?.userId)
  const name =
    str(claims?.nickName) || str(claims?.user_name) || str(claims?.username) || (userId ? `RH·${userId.slice(-6)}` : "VibeX")
  if (light) {
    // 纯验真：capabilities 200 + 信封非鉴权错即可判活，不再为 wallet/profile 多付两个 RTT。
    return {
      ok: true,
      userId,
      name,
      expiresAt: jwtExpiry(token),
      capabilities: capabilities.json ?? null,
      wallet: null,
      profile: null,
      light: true
    }
  }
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
  // 1.3.16：成功码走 bizCodeOf——旧版 Number(json.code) 把 [0]/false/" " 强转成 0，
  // 畸形信封被当成功返回 profile（账号标签取自不可信信封）。缺失码仍不算成功（NaN !== 0）。
  if (!result.ok || !result.json || bizCodeOf(result.json.code) !== 0) return null
  return result.json.data ?? null
}

/** 账户统一的展示标签：昵称 > 用户 id 尾号 */
export function accountLabel({ name, userId } = {}) {
  const label = str(name)
  if (label) return label
  const id = str(userId)
  return id ? `VibeX·${id.slice(-6)}` : "VibeX"
}
