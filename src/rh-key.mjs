import { UC, UC_HOST, API_KEY_PAGE } from "./context.mjs"
import { bizCodeOf } from "./auth.mjs"
import { isVibexAuthFailure, request, str } from "./http.mjs"

// RunningHub 用户中心的 API Key 接口（2026-12-10 从主站 bundle C-9yHf_B.js 逐字取出并实测）：
//   POST /uc/apiKey/get        {type:"SHARED"|"EXCLUSIVE"} → 掩码 key（xxxx****xxxx），只能看不能用
//   POST /uc/apiKey/createConsumer {}                      → 首次创建个人 key，data 就是完整 32 位 key
//                                                            已存在时返回 code 301 PARAMS_INVALID（不会重复创建）
//   GET  /uc/openapi/reset                                 → 重置个人 key 并返回完整新 key（旧 key 立即失效）
// 注意：这些接口只认 **www.runninghub.cn 域** 的 Rh-Accesstoken；
// 同一账号的 vibex 域令牌在 UC 上返回 412 TOKEN_INVALID，但 www 令牌在 /vc/api 上完全可用（实测）。

export const KEY_HINT = `模型对话需要 RunningHub API Key。插件可自动创建（vibex_api_key action=create），或到 ${API_KEY_PAGE} 手动复制。`

function ucHeaders(token) {
  const value = str(token)
  return {
    Authorization: `Bearer ${value}`,
    "RH-TOKEN": value,
    Cookie: `Rh-Accesstoken=${value}`,
    "content-type": "application/json",
    Accept: "application/json",
    Origin: UC_HOST,
    Referer: `${API_KEY_PAGE}`
  }
}

export function isFullKey(value) {
  const key = str(value)
  return Boolean(key) && !key.includes("*") && !/^eyJ/u.test(key) && key.length >= 16
}

/** 只读：看账号上有哪些 key（返回的都是掩码，用于展示与判断是否已存在） */
export async function apiKeyStatus(token, { fetchImpl, signal, timeoutMs = 15_000 } = {}) {
  if (!token) return { ok: false, error: "未登录" }
  const result = await request({
    url: `${UC}/apiKey/get`,
    method: "POST",
    headers: ucHeaders(token),
    body: { type: "SHARED" },
    timeoutMs,
    fetchImpl,
    signal
  })
  const json = result.json ?? {}
  // 1.3.16：业务码走 bizCodeOf（fail-closed）——旧版 Number([0])/" "/false 强转成 0，把畸形信封当成功。
  const code = bizCodeOf(json.code)
  if (!result.ok || code !== 0) {
    // 1.3.7：HTTP 403 只有带鉴权信封才算 auth（对齐 renew.isAuthReject）——WAF/限流的裸 403 不是令牌失效。
    const auth =
      code === 412 || code === 403 || code === 401 ||
      result.status === 401 || (result.status === 403 && isVibexAuthFailure(json))
    return {
      ok: false,
      status: result.status,
      error: str(json.msg) || str(result.error) || "读取 API Key 失败",
      // 1.3.6：非鉴权失败按传输层真因分类（http/timeout/network），旧版把 5xx 也一律标 network。
      // 1.3.14：200 业务失败时 result.reason="ok"——对齐 authTagged，不再产出 reason:"ok" 矛盾对象。
      reason: auth ? "auth" : (() => { const t = str(result.reason); return t && t !== "ok" ? t : "http" })(),
      // 1.3.2：这是只读请求（POST /apiKey/get 不改状态），鉴权层拒绝可证明未执行——带上 authRejected
      // 包装层才允许「刷新令牌后重跑」，否则令牌轮换后连「查 key 状态」都永久失败。
      ...(auth ? { authRejected: true } : {}),
      // 1.3.9：429 限流透传 Retry-After（旧版从不读 result.headers，api_key 三动作拿不到等待指引）。
      ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {})
    }
  }
  const data = json.data ?? {}
  return {
    ok: true,
    personalMasked: str(data.normalApiKey) || null,
    hasPersonal: Boolean(data.normalApiKey),
    sharedMasked: str(data.sharedApi?.apiKey) || null,
    sharedBillingRate: data.sharedApi?.billingRate ?? null,
    exclusiveEnabled: data.exclusiveApi?.enabled === true,
    concurrentLimit: data.sharedApi?.concurrentLimit ?? null,
    note: "接口只返回掩码（xxxx****xxxx），完整 key 只在创建/重置那一刻返回一次。"
  }
}

/**
 * 1.3.3：把「令牌被拒」如实标成 reason:"auth"。旧写法只回 {ok:false,error}，
 * 包装层的「鉴权失败 → 自动续期 → 重跑一次」永远不触发（412 轮换后用户只能手动重登）。
 */
function authTagged(result, json, error) {
  const code = bizCodeOf(json?.code)
  // 1.3.7：HTTP 403 须带鉴权信封才算 auth（裸 403/无鉴权字段的 JSON 403 是 WAF/限流，不是令牌失效）。
  const rejected =
    code === 401 || code === 403 || code === 412 || result?.status === 401 ||
    (result?.status === 403 && isVibexAuthFailure(json))
  // 1.3.7：result.ok=true（HTTP 200）但业务码失败时 reason 是 "ok"——旧版产出 {ok:false, reason:"ok"}
  // 的矛盾对象；200 业务失败归 http，传输层真因（timeout/network/aborted）原样透传。
  const transport = str(result?.reason)
  return {
    ok: false,
    error: error || str(result?.error) || "请求失败",
    status: result?.status,
    ...(rejected ? { reason: "auth", authRejected: true } : { reason: transport && transport !== "ok" ? transport : "http" }),
    // 1.3.9：429 限流透传 Retry-After（create/reset 走 authTagged，旧版丢等待指引）。
    ...(result?.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {})
  }
}

/** 非破坏：首次创建个人 API Key；已存在返回 {ok:false, exists:true}，不会动现有 key */
export async function createConsumerKey(token, { fetchImpl, signal, timeoutMs = 20_000 } = {}) {
  if (!token) return { ok: false, error: "未登录" }
  const result = await request({
    url: `${UC}/apiKey/createConsumer`,
    method: "POST",
    headers: ucHeaders(token),
    body: {},
    timeoutMs,
    fetchImpl,
    signal
  })
  const json = result.json ?? {}
  // data 可能是字符串（完整 key）或对象（{apiKey}）：str(对象) 得 "[object Object]" 会压掉对象兜底。
  const key = typeof json.data === "string" ? json.data.trim() : str(json.data?.apiKey)
  if (bizCodeOf(json.code) === 0 && isFullKey(key)) return { ok: true, key, source: "create" }
  if (bizCodeOf(json.code) === 301) return { ok: false, exists: true, error: "个人 API Key 已存在（接口只返回掩码）；要拿完整 key 需重置（action=reset，旧 key 会失效）" }
  return authTagged(result, json, str(json.msg) || "创建 API Key 失败")
}

/** 破坏性：重置个人 API Key，旧 key 立即失效。必须由用户显式确认。 */
export async function resetOpenapiKey(token, { fetchImpl, signal, timeoutMs = 20_000 } = {}) {
  if (!token) return { ok: false, error: "未登录" }
  const result = await request({
    url: `${UC}/openapi/reset`,
    headers: ucHeaders(token),
    timeoutMs,
    fetchImpl,
    signal
  })
  const json = result.json ?? {}
  const key = typeof json.data === "string" ? json.data.trim() : str(json.data?.apiKey)
  if (bizCodeOf(json.code) === 0 && isFullKey(key)) return { ok: true, key, source: "reset" }
  // 重置是破坏性写操作：这里只标 reason:"auth"（让上层提示重新登录），**不**标 authRejected ——
  // 自动重跑会在用户拿到 key 之后再轮换一次，把刚给出的 key 当场作废。
  const tagged = authTagged(result, json, str(json.msg) || "重置 API Key 失败")
  return { ...tagged, authRejected: undefined }
}

/**
 * 登录/工具里用的自动解析：只做非破坏的 create。
 * 已有 key 但插件没存过完整值时，返回 needsReset，让用户决定要不要重置。
 */
export async function resolveChatKey(token, { fetchImpl, signal, timeoutMs } = {}) {
  const created = await createConsumerKey(token, { fetchImpl, signal, timeoutMs })
  if (created.ok) return { ok: true, key: created.key, source: "auto:create" }
  // 1.3.5：失败必须透传 reason/authRejected/status——旧版重建对象把 authTagged 打好的标记剥掉，
  // 令牌轮换后 create 永远不触发「刷新后重跑」（create 是幂等的，重跑安全），与 status 行为不一致。
  if (created.exists) return { ...created, needsReset: true }
  return created
}
