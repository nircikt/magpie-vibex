import { FREE_QUOTA_HINT } from "./context.mjs"
import { str } from "./http.mjs"

// 额度词表只写一份：ws-bridge 用它给上游错误打 reason，llm 用它决定 HTTP 状态。
export const QUOTA_WORDS = /FREE_LLM|QUOTA|TOKEN_LIMIT|BUDGET|额度|余额|用量已达上限|配额/iu

export function isQuotaText(value) {
  return QUOTA_WORDS.test(str(value))
}

/**
 * 免费通道错误的单一映射表：输入上游稳定 reason/code/message，输出 HTTP 状态与响应头。
 * 不在映射表里的错误一律 502；瞬时网络/容器/排队错误用 503 + kept。
 */
export function freeFailurePlan({ reason, code, error, hint } = {}) {
  const message = str(error) || "VibeX 免费通道调用失败"
  const detail = code ? `${message} (${code})` : message
  const withHint = str(hint) ? `${detail} · ${hint}` : detail
  const quota = reason === "quota" || isQuotaText(detail)
  if (quota) {
    const quotaMessage = /余额不足/u.test(detail) ? withHint : `${detail} · ${FREE_QUOTA_HINT}`
    return { status: 429, message: quotaMessage, code: code ?? null, headers: { "Retry-After": "60" } }
  }
  if (reason === "busy") return { status: 503, message: withHint, code, headers: { "X-Magpie-Sign-In": "kept" } }
  if (/MODEL_UNSUPPORTED|LLM_PROVIDER_INVALID|MODEL_NOT|FREE_PROJECT_LIMIT_REACHED/u.test(detail)) {
    return { status: 404, message: withHint, code, headers: str(hint) ? { "X-Magpie-Sign-In": "kept" } : {} }
  }
  if (/CONTENT_POLICY|SECRET_.*BLOCKED|POLICY_BLOCKED/u.test(detail)) return { status: 403, message: withHint, code, headers: {} }
  if (reason === "blocked" || /USER_PERMISSION_BLOCKED|权限.*限制|限制使用/u.test(detail)) {
    return { status: 403, message: withHint, code, headers: { "X-Magpie-Sign-In": "kept" } }
  }
  if (reason === "auth" || /\b401\b|TOKEN_INVALID|令牌无效|未登录/u.test(detail)) return { status: 401, message: withHint, code, headers: {} }
  if (reason === "aborted") return { status: 499, message: withHint, code, headers: { "X-Magpie-Sign-In": "kept" } }
  if (reason === "closed" || reason === "network" || reason === "timeout" || /DEPLOY_ERROR|code 1002|SOURCE_TURN_RUNNING|SOURCE_SESSION_ACTIVE|超时|连接已关闭/u.test(detail)) {
    return { status: 503, message: withHint, code, headers: { "X-Magpie-Sign-In": "kept" } }
  }
  if (["server", "result", "meta", "switch", "no_apps", "starting"].includes(str(reason))) {
    return { status: 503, message: withHint, code, headers: { "X-Magpie-Sign-In": "kept" } }
  }
  return { status: 502, message: withHint, code, headers: {} }
}
