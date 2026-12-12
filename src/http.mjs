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

// 超时专用：0/负数/空串一律回落默认值（num() 的 0 对数据字段合法，对 setTimeout 是立即触发）。
export function numMs(value, fallback) {
  const parsed = num(value, Number.NaN)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function str(value, fallback = "") {
  if (value === null || value === undefined) return fallback
  return String(value)
}

function timeoutSignal(ms, outer) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), ms)
  if (timer.unref) timer.unref()
  let onOuterAbort = null
  // 1.3.2：outer 不一定是真 AbortSignal（测试桩/普通对象）——原来 addEventListener 在 try 之外，
  // 抛 TypeError 会直接 reject 出去，破掉 request()「永不抛」的承诺，调用方的 catch 全部落空。
  if (outer && typeof outer.addEventListener === "function") {
    try {
      if (outer.aborted) controller.abort()
      else {
        onOuterAbort = () => controller.abort()
        outer.addEventListener("abort", onOuterAbort, { once: true })
      }
    } catch {
      onOuterAbort = null
    }
  }
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer)
      // 成功路径也要摘掉 outer 监听器，否则长命 signal 上每请求泄漏一个（P3）。
      if (outer && onOuterAbort && typeof outer.removeEventListener === "function") {
        try {
          outer.removeEventListener("abort", onOuterAbort)
        } catch {
          // 摘不掉不影响本次请求
        }
      }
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
    // 1.3.20：响应体字节护栏。所有 request() 路径（登录验真、目录、站点工具）共用，
    // 上游/中间代理回 200 后狂灌 chunk 时，旧的 `text += decode(...)` 没有上限：
    // 实测 15MB 在 1000ms timeout 内仍返回 ok，1MB/1ms 直接 Invalid string length。
    // 超限按「上游响应不合规」收口（413），并 cancel 底层 reader，别继续吃流量。
    maxBytes = 2 * 1024 * 1024,
    fetchImpl,
    signal: outer
  } = options
  const byteLimit = num(maxBytes, 2 * 1024 * 1024) > 0 ? num(maxBytes, 2 * 1024 * 1024) : 2 * 1024 * 1024
  const doFetch = pickFetch(fetchImpl)
  // body 读取也在同一超时护栏内：headers 秒回但 body 涓流挂死时同样到点收口（P1）。
  const guard = timeoutSignal(numMs(timeoutMs, 30_000), outer)
  let response
  let expired = false
  let deadlineTimer
  let detachAbort = () => {}
  const stopped = new Promise((_, reject) => {
    const stop = () => {
      expired = true
      reject(Object.assign(new Error(outer?.aborted ? "已取消" : "请求超时"), { name: "AbortError" }))
    }
    if (guard.signal.aborted) stop()
    else {
      guard.signal.addEventListener("abort", stop, { once: true })
      detachAbort = () => guard.signal.removeEventListener("abort", stop)
    }
    // 保留独立 race，宿主传输即使吞掉 signal 也按预算收口。
    deadlineTimer = setTimeout(stop, numMs(timeoutMs, 30_000))
    deadlineTimer.unref?.()
  })
  // R15：stopped 可能同步拒绝（outer 在发起前已 abort）或早退分支根本没进 race——
  // 无人观察的拒绝会在测试结束后报 unhandledRejection（AbortError 已取消），
  // 挂一个空观察器，竞速本身仍照常接收该拒绝。
  stopped.catch(() => {})
  const clean = () => { clearTimeout(deadlineTimer); detachAbort(); guard.done() }
  try {
    const init = { method, headers, signal: guard.signal }
    if (body !== undefined) {
      // 1.3.10：multipart / 二进制 body 必须原样透传。旧版非字符串一律 JSON.stringify，
      // FormData 会变成 "{}"、Blob 变成 "{}" —— 媒体上传（openapi/v2/media/upload/binary）
      // 直接 400 且看不出原因。也不许补 content-type：boundary 由 fetch 自己生成。
      const binary =
        body instanceof FormData ||
        (typeof Blob !== "undefined" && body instanceof Blob) ||
        body instanceof ArrayBuffer ||
        ArrayBuffer.isView(body) ||
        (typeof ReadableStream !== "undefined" && body instanceof ReadableStream)
      if (binary) {
        init.body = body
      } else {
        init.body = typeof body === "string" ? body : JSON.stringify(body)
        // 1.3.6：对象 body 自动 stringify 时补 content-type（fetch 对字符串 body 默认 text/plain）。
        // 站点写操作客户端（vibex.mjs）原先没补，上游若强校验会 415/422；调用方显式给的优先。
        if (typeof body !== "string") {
          const h = new Headers(headers ?? {})
          if (!h.has("content-type")) {
            h.set("content-type", "application/json")
            init.headers = h
          }
        }
      }
    }
    if (guard.signal.aborted || outer?.aborted) {
      throw Object.assign(new Error("已取消"), { name: "AbortError" })
    }
    const fetching = Promise.resolve(doFetch(url, init))
    fetching.then((late) => {
      if (expired) {
        try { late?.body?.cancel?.()?.catch?.(() => {}) } catch {}
      }
    }, () => {})
    response = await Promise.race([fetching, stopped])
  } catch (error) {
    clean()
    const name = str(error?.name)
    const aborted = expired || name === "AbortError" || name === "TimeoutError"
    const canceled = outer?.aborted === true
    return {
      ok: false,
      status: 0,
      reason: canceled ? "aborted" : aborted ? "timeout" : "network",
      error: `${canceled ? "已取消" : aborted ? "请求超时" : "网络错误"}：${str(error?.message, String(error))}`
    }
  }

  let text = ""
  let reader = null
  let oversized = false
  try {
    if (typeof response?.body?.getReader === "function") {
      reader = response.body.getReader()
      const decoder = new TextDecoder()
      let received = 0
      for (;;) {
        const part = await Promise.race([reader.read(), stopped])
        if (part.done) break
        received += part.value?.byteLength ?? 0
        if (received > byteLimit) {
          oversized = true
          break
        }
        text += decoder.decode(part.value, { stream: true })
      }
      if (oversized) {
        try { await reader.cancel() } catch {}
      } else {
        text += decoder.decode()
      }
      try { reader.releaseLock() } catch {}
      reader = null
    } else {
      const raw = await Promise.race([response.text(), stopped])
      if (typeof raw === "string" && Buffer.byteLength(raw, "utf8") > byteLimit) {
        oversized = true
      } else {
        text = raw
      }
    }
  } catch (error) {
    clean()
    try {
      if (reader) reader.cancel().catch(() => {})
      else response.body?.cancel?.()?.catch?.(() => {})
    } catch {}
    const name = str(error?.name)
    const aborted = expired || name === "AbortError" || name === "TimeoutError"
    const canceled = outer?.aborted === true
    return {
      ok: false,
      status: num(response?.status, 0),
      reason: canceled ? "aborted" : aborted ? "timeout" : "network",
      error: `${canceled ? "已取消" : aborted ? "响应体读取超时" : "响应体读取失败"}：${str(error?.message, String(error))}`
    }
  }
  clean()
  if (oversized) {
    // 明确告诉调用方「上游回了不合规的大响应」，而不是把半截 JSON 当 ok 解析。
    try {
      if (reader) reader.cancel().catch(() => {})
      else response.body?.cancel?.()?.catch?.(() => {})
    } catch {}
    return {
      ok: false,
      status: 413,
      reason: "http",
      headers: response.headers,
      error: `响应体超过 ${byteLimit} 字节上限，已中止读取`,
      oversized: true,
      text: "",
      json: null
    }
  }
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
  // 1.3.14：与 vibex.call 的 numericCode 同源——只认有限数字/非空白数字串，[412] 之类畸形值
  // 旧版 Number 强转成 412 误判 auth（方向保守但触发面收窄到真实信封）。
  const asCode = (v) =>
    (typeof v === "number" || (typeof v === "string" && v.trim() !== "")) && Number.isFinite(Number(v)) ? Number(v) : Number.NaN
  const code = asCode(json.code)
  if (msg === "TOKEN_MISSION" || msg === "TOKEN_INVALID") return true
  if (code === 401 || code === 403 || code === 412) return true
  const detail = json.detail
  if (detail && typeof detail === "object" && asCode(detail.code) === 412) return true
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
