// 统一的 HTTP 出口。
// 铁律：只用宿主注入的 fetch（options.fetch），不能用 import 的第三方库，
// 也不能在模块顶层把 globalThis.fetch 抓成常量（Bun 启动时固化代理，抓早了会走死代理）。

export function pickFetch(candidate) {
  if (typeof candidate === "function") return candidate
  return globalThis.fetch
}

export function num(value, fallback = 0) {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallback
}

export function str(value, fallback = "") {
  if (value === null || value === undefined) return fallback
  return String(value)
}

function timeoutSignal(ms, outer) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  if (timer.unref) timer.unref()
  let signal = controller.signal
  if (outer) {
    if (outer.aborted) controller.abort()
    else {
      const onAbort = () => controller.abort()
      outer.addEventListener("abort", onAbort, { once: true })
      signal = controller.signal
      const clear = () => outer.removeEventListener("abort", onAbort)
      if (typeof signal.addEventListener === "function") signal.addEventListener("abort", clear, { once: true })
    }
  }
  return {
    signal,
    done() {
      clearTimeout(timer)
    }
  }
}

/**
 * 发一次请求，永不抛网络异常：
 *   { ok, status, headers, text, json, reason: "network" | "timeout" | "http", error }
 * reason 只用来区分「网络/超时」和「上游明确报错」，凭据判废只认后者。
 */
export async function request(options) {
  const {
    url,
    method = "GET",
    headers = {},
    body,
    timeoutMs = 30_000,
    fetchImpl,
    signal: outer
  } = options
  const doFetch = pickFetch(fetchImpl)
  const guard = timeoutSignal(timeoutMs, outer)
  let response
  try {
    const init = { method, headers, signal: guard.signal }
    if (body !== undefined) init.body = typeof body === "string" ? body : JSON.stringify(body)
    response = await doFetch(url, init)
  } catch (error) {
    const name = str(error?.name)
    const aborted = name === "AbortError" || name === "TimeoutError"
    return {
      ok: false,
      status: 0,
      reason: aborted ? "timeout" : "network",
      error: `${aborted ? "请求超时" : "网络错误"}：${str(error?.message, String(error))}`
    }
  } finally {
    guard.done()
  }

  const text = await response.text().catch(() => "")
  let json = null
  if (text) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return {
    ok: response.ok,
    status: response.status,
    reason: response.ok ? "ok" : "http",
    headers: response.headers,
    text,
    json
  }
}

// VibeX 的登录失效判定（源码 km()）：信封里 code/msg 报这几组就是没登录/令牌坏了。
export function isVibexAuthFailure(json) {
  if (!json || typeof json !== "object") return false
  const msg = str(json.msg)
  const code = Number(json.code)
  if (msg === "TOKEN_MISSION" || msg === "TOKEN_INVALID") return true
  if (code === 401 || code === 403 || code === 412) return true
  const detail = json.detail
  if (detail && typeof detail === "object" && Number(detail.code) === 412) return true
  return false
}

// 把上游返回的 detail/code/msg 压成一句话，别把整段 HTML 塞进 UI。
export function describeError(result) {
  const json = result?.json
  if (json && typeof json === "object") {
    const error = json.error
    if (error && typeof error === "object") {
      const message = str(error.message) || str(error.detail)
      const code = str(error.code)
      if (message) return code ? `${code}: ${message}` : message
    }
    const detail = json.detail
    if (detail && typeof detail === "object") {
      const inner = detail.detail && typeof detail.detail === "object" ? detail.detail : detail
      const code = str(inner.code)
      const message = str(inner.message) || str(inner.msg)
      if (code || message) return `${code} ${message}`.trim()
    }
    const msg = str(json.msg) || str(json.message) || str(json.detail)
    if (msg) return str(json.code) ? `${json.code}: ${msg}` : msg
  }
  const text = str(result?.text).replace(/\s+/gu, " ").slice(0, 200)
  return text || `HTTP ${result?.status ?? 0}`
}
