import { appendFileSync } from "node:fs"
import { BALANCE_HINT, DEFAULT_REGION, FALLBACK_MODELS, FREE_QUOTA_HINT, LLM_REGIONS, TEXT_ONLY } from "./context.mjs"
import { bizCodeOf, credentialKind, jwtSubject, newerWebToken, verifyWebToken } from "./auth.mjs"
import { num, numMs, pickFetch, request, str } from "./http.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { FREE_CODING_MODELS, isFreeCodingModel } from "./models.mjs"
import { resolveChatKey } from "./rh-key.mjs"
import { ensureFreshWeb } from "./renew.mjs"
import { readSession, writeSession } from "./session.mjs"
import { accountSession, currentCredential } from "./store.mjs"
import { codingChat } from "./ws-bridge.mjs"

// 目录缓存的三种状态（照生产插件惯例）：成功 10 分钟、失败 30 秒、同区域并发去重。
// 挂 globalThis：网关与 GUI 双份加载共享同一份（D4/D5，不再各拉各的）。
const SUCCESS_TTL = 10 * 60_000
const FAILURE_TTL = 30_000
const cache = (globalThis.__magpieVibexCatalog ??= new Map())
const inflight = (globalThis.__magpieVibexCatalogInflight ??= new Map())
// 动态目录失败回退的标记（契约 §P4.1）：宿主据此知道这是兜底不是权威目录。
const FELL_BACK = Symbol.for("magpie.fellBack")

export function regionBase(region) {
  const wanted = str(region).toLowerCase()
  return LLM_REGIONS[wanted] ?? LLM_REGIONS[DEFAULT_REGION]
}

function modelName(id) {
  // 展示名按厂商前缀做个人类可读化，id 本身不动（上游只认 id）
  const [vendor, ...rest] = str(id).split("/")
  const body = rest.join("/") || vendor
  return body
    .replace(/-/gu, " ")
    .replace(/\b\w/gu, (char) => char.toUpperCase())
    .replace(/\b(Gpt|Glm|Llm|Api|Vl|A3b)\b/gu, (word) => word.toUpperCase())
}

const KNOWN_NO_TOOLS = new Set(["bytedance/doubao-seed-2.0-pro", "bytedance/doubao-seed-2.0-lite"])
function fallbackCatalog(region) {
  // 1.3.11：兜底目录不能把所有模型都声明成 tools:true——上游实测 doubao-seed-2.0-pro/lite
  // 的 capabilities.tools=false（llm-models.json 2723/3440 行），目录拉失败时误标 true
  // 会让宿主给它们发 tools，模型拒收后工具调用静默失效。其余仍按保守可工具处理。
  // 1.3.11：兜底也过 toModelEntry 拍平——旧版回原始 capabilities 形状，工具层读 model.tools
  // 得 undefined，degraded 模式下 tools/vision/reasoning 过滤全部空集。
  return FALLBACK_MODELS.map((id) =>
    toModelEntry(
      { id, context_length: 131_072, capabilities: { tools: !KNOWN_NO_TOOLS.has(id), streaming: true }, pricing: null },
      region
    )
  )
}

export function toModelEntry(item, region) {
  const capabilities = item?.capabilities ?? {}
  // 1.3.11：上游 input_modalities/output_modalities 是权威模态位；没有时才退回各布尔标志。
  const inputModalities = Array.isArray(capabilities.input_modalities)
    ? capabilities.input_modalities
    : Array.isArray(item?.input_modalities)
      ? item.input_modalities
      : null
  const outputModalities = Array.isArray(capabilities.output_modalities)
    ? capabilities.output_modalities
    : Array.isArray(item?.output_modalities)
      ? item.output_modalities
      : null
  const hasInput = (name, flag) => inputModalities ? inputModalities.includes(name) : flag === true
  const hasOutput = (name, flag) => outputModalities ? outputModalities.includes(name) : flag === true
  // 1.3.12：扁平标志也从权威模态派生——旧版 vision/document 等只读 capabilities 布尔，
  // glm-5.4 的 input_modalities 含 "file" 但 document 标志 false，下游 modelEntries/staticTable/
  // models 工具三层全从扁平标志重建 → PDF/文件能力被静默关掉（宿主不发附件）。
  const vision = hasInput("image", capabilities.vision === true)
  const audioInput = hasInput("audio", capabilities.audioInput === true)
  const video = hasInput("video", capabilities.video === true)
  const document =
    hasInput("document", capabilities.document === true) ||
    hasInput("file", capabilities.document === true) ||
    hasInput("pdf", capabilities.document === true)
  const audioOutput = hasOutput("audio", capabilities.audioOutput === true)
  const tools = capabilities.tools === true
  const reasoning = capabilities.reasoning === true || capabilities.thinking === true
  const context = Number(item?.context_length) || 131_072
  const webSearch = capabilities.webSearch === true ||
    (capabilities.webSearch && typeof capabilities.webSearch === "object" && capabilities.webSearch.enabled === true) ||
    (capabilities.web_search && typeof capabilities.web_search === "object" && capabilities.web_search.enabled === true) ||
    capabilities.web_search === true
  // 上游目录带 discountRate（实测 vibex-re/data/llm-models.json）：透传倍率供 GUI 画「Nx」。
  // 1.3.8：null/空串视为「厂商未报」——Number(null)=0、Number("")=0 均有限，旧版填 rate:0
  // 被 GUI 画「0×」误读为免费（与工具层 optNum 铁律同类）。
  // 1.3.12：真实目录里 discountRate 在 pricing.discountRate（29/30 条），旧版只读顶层 →
  // 30 个网关模型 rate 全缺失，「GUI 画 Nx」从未生效。pricing 优先、顶层兜底（合成形状兼容）。
  const rawRate = item?.pricing?.discountRate ?? item?.discountRate
  // 1.3.18：走 bizCodeOf 单一来源（与 auth/renew/usage/rh-key 同口径 fail-closed）——旧版只挡 null/""，
  // Number([])=0、Number(false)=0、Number(" ")=0 全有限 → 畸形 discountRate 被画成「0× 免费」；
  // Number([0.5])=0.5 还把畸形数组强转成「有效倍率」。bizCodeOf 只认有限数字/非空白数字串，其余 NaN。
  const rate = bizCodeOf(rawRate)
  return {
    id: str(item?.id),
    name: modelName(item?.id),
    context,
    region,
    vision,
    video,
    document,
    audioInput,
    audioOutput,
    tools,
    reasoning,
    streaming: capabilities.streaming !== false,
    webSearch,
    contextCache: capabilities.contextCache === true,
    structuredOutputs: capabilities.structuredOutputs === true,
    inputModalities: inputModalities ? inputModalities.slice() : null,
    outputModalities: outputModalities ? outputModalities.slice() : null,
    modalities: {
      input: {
        text: hasInput("text", true),
        image: hasInput("image", vision),
        audio: hasInput("audio", audioInput),
        video: hasInput("video", video),
        pdf: hasInput("document", document) || hasInput("file", document) || hasInput("pdf", document)
      },
      output: {
        text: hasOutput("text", true),
        image: hasOutput("image", false),
        audio: hasOutput("audio", audioOutput),
        video: hasOutput("video", false),
        pdf: hasOutput("document", false) || hasOutput("file", false) || hasOutput("pdf", false)
      }
    },
    ...(Number.isFinite(rate) ? { rate } : {}),
    // 注意：不按价格推断 free（技能铁律：free=是否消耗订阅额度，不是 rate=0）
    pricing: item?.pricing ?? null
  }
}

/**
 * 拉 RunningHub LLM 模型目录（公开接口，无需鉴权，实测 200）。
 * 失败只短缓存 30 秒，并回落到静态兜底，保证卡片永远有模型可选。
 */
export async function fetchCatalog({ region = DEFAULT_REGION, fetchImpl, force = false, signal, timeoutMs } = {}) {
  const base = regionBase(region)
  const now = Date.now()
  const cached = cache.get(base)
  if (!force && cached && cached.expiresAt > now) return cached.models
  // 1.3.2：调用方已经取消（ctx.abort）就别发网络，直接回兜底目录。这点很重要——共享 inflight
  // 不能继承某个调用者的 signal（他一取消会把所有等这份目录的调用一起 abort），所以取消只在这里
  // 生效，网络请求本身由预算兜底。
  if (signal?.aborted) {
    const models = cached?.models?.length ? cached.models.slice() : fallbackCatalog(region)
    models[FELL_BACK] = true
    return models
  }
  if (!force && inflight.has(base)) {
    // 1.3.5（P1）：共享 inflight 不能继承任何调用方的预算/取消。旧版直接 await 别人的任务，
    // 第一个调用方用默认 20s 发起后，provider.models 带着 6s 预算进来会等满 20s → 宿主 out.late；
    // 已取消的调用方也要等到别人完成。现在本调用者独立计时/取消，到点即回带 fellBack 的兜底目录，
    // 不 abort 共享请求（别人还在等真实目录）。
    const shared = inflight.get(base)
    let settled = false
    const fallback = () => {
      if (settled) return null
      settled = true
      const models = cached?.models?.length ? cached.models.slice() : fallbackCatalog(region)
      models[FELL_BACK] = true
      return models
    }
    return await Promise.race([
      shared,
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(fallback()), numMs(timeoutMs, 20_000))
        if (timer.unref) timer.unref()
        const onAbort = () => resolve(fallback())
        if (signal?.aborted) onAbort()
        else signal?.addEventListener?.("abort", onAbort, { once: true })
        const clear = () => {
          clearTimeout(timer)
          signal?.removeEventListener?.("abort", onAbort)
        }
        shared.then(clear, clear)
      })
    ])
  }

  const task = (async () => {
    // 1.3.2：① budgetMs 可传（provider.models 钩子的剩余预算只有几秒，原来写死 20s 必超时 →
    // 宿主 out.late，首装用户看到空/旧目录）；② 共享 inflight 绝不继承第一个调用者的 signal ——
    // 他一取消会把所有等这份目录的调用一起 abort（别人莫名拿到兜底目录）。取消由预算兜底。
    const result = await request({ url: `${base}/models`, timeoutMs: numMs(timeoutMs, 20_000), fetchImpl, signal: undefined })
    if (result.ok && Array.isArray(result.json?.data)) {
      const models = result.json.data
        .filter((item) => item && typeof item.id === "string")
        .map((item) => toModelEntry(item, region))
      if (models.length > 0) {
        cache.set(base, { models, expiresAt: Date.now() + SUCCESS_TTL })
        return models
      }
    }
    // 失败回退：打 fellBack 标记（宿主不把兜底当权威目录），短 TTL 30s 后再试。
    const models = cached?.models?.length ? cached.models.slice() : fallbackCatalog(region)
    models[FELL_BACK] = true
    cache.set(base, { models, expiresAt: Date.now() + FAILURE_TTL })
    return models
  })()

  inflight.set(base, task)
  try {
    return await task
  } finally {
    inflight.delete(base)
  }
}

export function clearCatalogCache() {
  cache.clear()
  inflight.clear()
}

function jsonResponse(status, payload, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders }
  })
}

// 读响应体必须有上限：401/429 的错误信封和 200 的 JSON 完成体都在 watchdog 之外，
// 上游回个永不结束的 body 就能把整次请求挂死。到点取消底层 body，避免连接/计费继续跑。
// 返回 null = 超时/读取出错/被取消（调用方据此回 504/502，绝不把中途断流伪装成 200 空成功）；
// 返回字符串 = 正常读完（含合法空体 ""）。
async function readCappedText(response, ms, signal, maxBytes = 8 * 1024 * 1024) {
  const body = response.body
  // 用 reader 而不是 response.text()：text() 会锁住流，超时后再 body.cancel() 会因「已锁定」抛错，
  // 底层流根本取消不掉（连接/计费继续跑）。reader.cancel() 才能真正关掉上游。
  if (!body || typeof body.getReader !== "function") {
    let timer = null
    const guard = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms)
      if (timer.unref) timer.unref()
    })
    // 1.3.7：无 getReader 的早退分支同样接取消（旧版只有总时限，abort 后仍等满 ms）。
    let onAbortEarly = null
    const abortedEarly = new Promise((resolve) => {
      if (typeof signal?.addEventListener === "function" && !signal.aborted) {
        onAbortEarly = () => resolve(null)
        signal.addEventListener("abort", onAbortEarly, { once: true })
      } else if (signal?.aborted) {
        resolve(null)
      }
    })
    try {
      return await Promise.race([response.text().catch(() => null), guard, abortedEarly])
    } finally {
      if (timer) clearTimeout(timer)
      // 1.3.14：鸭子 signal 可能只有 addEventListener 没有 removeEventListener——非可选调用
      // 在 finally 里抛会吞掉正常返回值（同 raceSignal/ws-bridge 挂死类）。
      if (onAbortEarly) signal.removeEventListener?.("abort", onAbortEarly)
    }
  }
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let out = ""
  let bytes = 0
  let timer = null
  let timedOut = false
  const guard = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      resolve(null)
    }, ms)
    if (timer.unref) timer.unref()
  })
  // 1.3.6：调用方取消也要能停掉非流式 body 读取（旧版只有总时限，abort 后上游继续生成计费）。
  let onAbort = null
  const aborted = new Promise((resolve) => {
    if (typeof signal?.addEventListener === "function" && !signal.aborted) {
      onAbort = () => resolve(null)
      signal.addEventListener("abort", onAbort, { once: true })
    } else if (signal?.aborted) {
      resolve(null)
    }
  })
  try {
    for (;;) {
      const chunk = await Promise.race([reader.read(), guard, aborted])
      if (chunk === null) {
        try {
          await reader.cancel()
        } catch {
          // 已关流就算了
        }
        return null
      }
      if (chunk.done) break
      bytes += Number(chunk.value?.byteLength ?? chunk.value?.length ?? 0)
      if (bytes > maxBytes) {
        // 1.5.0：旧版只有时间上限，快速无限流会把整段 body 累进内存。
        try {
          await reader.cancel()
        } catch {
          // 已关流
        }
        return null
      }
      out += decoder.decode(chunk.value, { stream: true })
    }
    out += decoder.decode()
    return out
  } catch {
    // 1.3.6：读取出错（中途 reset 等）回 null，不再回 ""——"" 会被归一成 200 空正文假成功。
    try {
      await reader.cancel()
    } catch {
      // 已关流就算了
    }
    return null
  } finally {
    if (timer) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener?.("abort", onAbort)
    try {
      reader.releaseLock()
    } catch {
      // cancel 后已释放
    }
  }
}

// 网关错误映射：401 → 指引自动创建/重置 API Key；429+insufficient → 余额不足（免费额度不覆盖按量计费）。
// 只动 401/429 的错误信封，其余响应（含 SSE 流）原样透传。
async function mapGatewayError(response, idleTimeoutMs, signal) {
  if (response.status !== 401 && response.status !== 429) return response
  const retryAfter = response.headers?.get?.("retry-after")
  // 1.3.11：契约铁律——429 恒带 Retry-After。上游没给就补 60s，别让宿主在限流窗口里立刻重试放大 429。
  const extra = retryAfter ? { "Retry-After": retryAfter } : response.status === 429 ? { "Retry-After": "60" } : {}
  // 1.3.12：401 恒带 kept——纯 API Key 账号（无 webToken、不进自愈分支）旧版裸 401，
  // 宿主默认标 signIn:expired 短路后续请求，reset 指引只出现一次；与 web 账号同场景口径不一致。
  // 账号保留、指引可达，真死 key 由用户决定重贴/重置，不做粘性 expired。
  if (response.status === 401) extra["X-Magpie-Sign-In"] = "kept"
  const text = await readCappedText(response, numMs(idleTimeoutMs, 10_000), signal)
  if (text === null) {
    return jsonResponse(
      response.status,
      { error: { message: response.status === 401 ? "API Key 校验超时，请稍后重试" : "网关限流响应读取超时，请稍后重试" } },
      { ...extra, "X-Magpie-Sign-In": "kept" }
    )
  }
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = null
  }
  const err = payload?.error && typeof payload.error === "object" ? payload.error : null
  const haystack = `${err?.code ?? payload?.code ?? ""} ${err?.message ?? payload?.message ?? ""} ${text}`.toLowerCase()
  let hint = null
  if (response.status === 401) {
    hint = "API Key 无效：到 https://www.runninghub.cn/user-center/api-key 重置个人 key（旧 key 立即失效），再用新 key 重新登录。"
  } else if (/insufficient|quota|余额/u.test(haystack)) {
    hint = BALANCE_HINT
  }
  if (!hint) {
    // body 已被 .text() 解码：重建头，删 content-length/content-encoding，避免 gzip 残留骗客户端。
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    for (const [key, value] of Object.entries(extra)) headers.set(key, value)
    return new Response(text, { status: response.status, headers })
  }
  const body = payload && typeof payload === "object" ? payload : { error: { message: text.slice(0, 300) } }
  const error = body.error && typeof body.error === "object" ? body.error : { message: String(body.error ?? "") }
  error.message = `${str(error.message)}（${hint}）`
  body.error = error
  return jsonResponse(response.status, body, extra)
}

// 网关通道 TTFB 护栏（C3）：宿主 fetchImpl 会吞 AbortSignal，上游挂死时用 Promise.race 收口；
// R3：超时同时真正 abort 底层 fetch（合并调用方 signal），停止上游继续生成计费/连接悬挂。
async function gatewayFetch(doFetch, input, init, { timeoutMs } = {}) {
  const limit = numMs(timeoutMs, 180_000)
  const ctrl = new AbortController()
  const upstream = init?.signal
  const onAbort = () => ctrl.abort()
  if (upstream) {
    if (upstream.aborted) ctrl.abort()
    else upstream.addEventListener?.("abort", onAbort, { once: true })
  }
  let timer = null
  let timedOut = false
  const timeoutResponse = () =>
    jsonResponse(
      504,
      { error: { message: `VibeX 网关超时（${Math.round(limit / 1000)}s 未收到响应头）`, type: "vibex_gateway_timeout" } },
      { "X-Magpie-Sign-In": "kept" }
    )
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      timedOut = true
      ctrl.abort()
      resolve(timeoutResponse())
    }, limit)
    if (timer.unref) timer.unref()
  })
  try {
    return await Promise.race([doFetch(input, { ...init, signal: ctrl.signal }), timeout])
  } catch (error) {
    if (timedOut) return timeoutResponse()
    throw error
  } finally {
    if (timer) clearTimeout(timer)
    if (upstream) upstream.removeEventListener?.("abort", onAbort)
  }
}

// 网关 200 响应归一（A1/C1）：SSE 套空闲看门狗；200+JSON 业务错误信封解 body 归一真实状态码；
// stream:true 收到合法 JSON 完成体折成 SSE（否则 AI SDK 等不到 data: 帧空回复）。
async function normalizeGatewayResponse(response, wantsStream, idleTimeoutMs, signal) {
  const mapped = await mapGatewayError(response, idleTimeoutMs, signal)
  if (mapped.status !== 200) return mapped
  const contentType = str(mapped.headers?.get?.("content-type")).toLowerCase()
  if (contentType.includes("text/event-stream")) return wrapGatewaySseIdle(mapped, numMs(idleTimeoutMs, 60_000), signal)
  // 1.3.2：200 但响应体涓流/挂死时 text() 会一直等下去（SSE 分支早有看门狗，这条非流式路径没有）。
  // 用同一个 idleTimeoutMs 兜底：到点 504+kept（瞬时，不标账号坏，可 failover）。
  const bodyIdleMs = numMs(idleTimeoutMs, 60_000)
  // 1.3.5：到点时 readCappedText 会 cancel 底层 body（旧版只是 resolve 504，上游继续生成/计费）。
  // 1.3.6：读取出错/被取消也回 null → 504，不再把中途断流伪装成 200 空成功；并接调用方 signal。
  const text = await readCappedText(mapped, bodyIdleMs, signal)
  if (text === null) {
    return jsonResponse(
      504,
      { error: { message: `VibeX 网关超时（${Math.round(bodyIdleMs / 1000)}s 未读完响应体）`, type: "vibex_gateway_timeout" } },
      { "X-Magpie-Sign-In": "kept" }
    )
  }
  let json = null
  try {
    json = JSON.parse(text)
  } catch {
    json = null
  }
  const headers = new Headers(mapped.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (json && typeof json === "object" && !Array.isArray(json)) {
    // 1.3.14：error 为非空字符串也是错误信封（旧版只认 object，{"error":"..."} 被吞成 200 透传）。
    const err =
      json.error && typeof json.error === "object"
        ? json.error
        : typeof json.error === "string" && json.error.trim()
          ? { message: json.error.trim() }
          : null
    const bizCode = bizCodeOf(json.code)
    const bizFail =
      Boolean(err) ||
      (json.code !== undefined && json.code !== null && bizCode !== 0 && bizCode !== 200 && !Array.isArray(json.choices))
    if (bizFail) {
      const message = str(err?.message || json.msg || json.message || text.slice(0, 300))
      let status = Number(err?.status ?? err?.code ?? json.code)
      if (!Number.isFinite(status) || status < 400 || status > 599) status = 502
      if (status === 502 && /insufficient|quota|余额|额度/u.test(`${message} ${str(err?.code)} ${str(json.code)}`)) status = 429
      const extra = {}
      if (status >= 500) extra["X-Magpie-Sign-In"] = "kept"
      // 1.3.13：200 信封藏 code 401 与 HTTP 401 同口径恒带 kept（1.3.12 只修了 HTTP 路径）——
      // 纯 key 账号裸 401 会被宿主标 signIn:expired 短路，reset 指引只出现一次。
      if (status === 401) extra["X-Magpie-Sign-In"] = "kept"
      if (status === 429) extra["Retry-After"] = "60"
      // 1.3.14：余额文案只在命中余额词时追加——纯限流 429 贴「余额不足」会被宿主当
      // 不重试的余额耗尽，跳过应有的 failover（A3 按错误体分类）。
      const balanceHit = /insufficient|quota|余额|额度/u.test(`${message} ${str(err?.code)} ${str(json.code)}`)
      const finalMessage = status === 429 && balanceHit ? `${message}（${BALANCE_HINT}）` : message
      return jsonResponse(status, { error: { message: finalMessage, type: "vibex_gateway_error" } }, extra)
    }
    if (wantsStream && Array.isArray(json.choices)) {
      return sseFromGatewayCompletion(json)
    }
    // R5/N6：非流式网关完成体空正文（无 content 且无 tool_calls）不造假成功 → 502 empty_content。
    // R15：reasoning_content 是真实产出（思考型模型 max_tokens 被 reasoning 吃掉时 content 为空是常态，
    // 对齐 mCloud BUG #231 同款）——有 reasoning 就不算空正文，否则思考模型被误判 502 并被宿主 failover。
    if (Array.isArray(json.choices)) {
      const m = json.choices[0]?.message ?? {}
      const hasTools = usableToolCalls(m).length > 0
      if (!str(m.content) && !hasTools && !hasReasoning(m)) {
        return jsonResponse(502, { error: { message: "VibeX 网关返回空正文（empty_content）", type: "vibex_gateway_empty" } }, { "X-Magpie-Sign-In": "kept" })
      }
    }
  }
  return new Response(text, { status: 200, headers })
}

function reasoningTextOf(message) {
  return str(message?.reasoning_content) || str(message?.reasoning) || str(message?.reasoning_text)
}

// AG8：reasoning_details 是数组，空正文判据不能只认 reasoning_content 字符串。
function hasReasoning(message) {
  if (reasoningTextOf(message)) return true
  return Array.isArray(message?.reasoning_details) && message.reasoning_details.length > 0
}

// AG1：残缺槽位 [null] / [{}] / [{function:5}] 不算工具调用；三路径共用同一判据。
function usableToolCalls(message) {
  const calls = message?.tool_calls
  if (!Array.isArray(calls)) return []
  return calls.filter((call) => Boolean(call && typeof call === "object" && (str(call.id) || str(call.function?.name))))
}

// 合法 JSON 完成体 → SSE chunk 序列（保留 tool_calls/usage，空正文不造假成功）。
function sseFromGatewayCompletion(json) {
  const encoder = new TextEncoder()
  const choice = json.choices?.[0] ?? {}
  const message = choice.message ?? {}
  // R5/N6：空正文（无 content 且无 tool_calls）不折成 role+stop 空 SSE 假成功 → 502 empty_content。
  const calls = usableToolCalls(message)
  const hasTools = calls.length > 0
  if (!str(message.content) && !hasTools && !hasReasoning(message)) {
    return jsonResponse(502, { error: { message: "VibeX 网关返回空正文（empty_content）", type: "vibex_gateway_empty" } }, { "X-Magpie-Sign-In": "kept" })
  }
  const id = str(json.id) || `chatcmpl-vibex-${Date.now().toString(36)}`
  const created = Number(json.created) || Math.floor(Date.now() / 1000)
  const model = str(json.model)
  const frames = []
  const chunk = (delta, finish = null, extra = {}) =>
    encoder.encode(
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`
    )
  frames.push(chunk({ role: "assistant", content: "" }))
  const reasoning = reasoningTextOf(message)
  const details = Array.isArray(message.reasoning_details) && message.reasoning_details.length > 0 ? message.reasoning_details : null
  if (reasoning || details) frames.push(chunk({ ...(reasoning ? { reasoning_content: reasoning } : {}), ...(details ? { reasoning_details: details } : {}) }))
  if (str(message.content)) frames.push(chunk({ content: str(message.content) }))
  if (hasTools) {
    frames.push(chunk({ tool_calls: calls.map((call, index) => ({ index, ...call })) }))
  }
  // AG2：有可用工具调用时 finish_reason 必须是 tool_calls，空串也不能原样输出。
  const finish = hasTools ? "tool_calls" : str(choice.finish_reason) || "stop"
  frames.push(chunk({}, finish, json.usage ? { usage: json.usage } : {}))
  frames.push(encoder.encode("data: [DONE]\n\n"))
  const stream = new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(frame)
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
  })
}

// 网关 SSE 空闲看门狗（C4）：只认真实 data: 行续期（keepalive 不续），到点注入 error 帧并掐上游；
// 提前收到 [DONE] 主动 cancel 释放连接（BUG #46 同款）。
function wrapGatewaySseIdle(response, idleMs, signal) {
  const reader = response.body?.getReader?.()
  if (!reader) return response
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  let timer = null
  let closed = false
  let detachAbort = () => {}
  const stream = new ReadableStream({
    start(controller) {
      // R19：注入 error 帧前先终结可能存在的上游残行（半条 data 行/半条注释行）——
      // 旧版直接拼在残行后：半 data 行变坏 JSON、半注释行把 error 帧整段吞成注释，
      // 截断/超时/取消信号对下游解析器不可见。前置空行对已在帧边界的流无害（空事件被忽略）。
      const injectError = (payload) => {
        try {
          controller.enqueue(encoder.encode(`\n\ndata: ${JSON.stringify(payload)}\n\n`))
        } catch {
          // 流已关闭
        }
      }
      const arm = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          closed = true
          detachAbort()
          injectError({ error: { message: `VibeX 网关流空闲超时（${Math.round(idleMs / 1000)}s 无数据帧）`, type: "vibex_gateway_idle_timeout" } })
          try {
            controller.close()
          } catch {
            // 已关闭
          }
          reader.cancel().catch(() => {})
        }, idleMs)
        if (timer.unref) timer.unref()
      }
      // R15：响应交回调用方后，宿主 signal 的 abort 也要掐上游——gatewayFetch 在拿到响应头时
      // 就摘掉了自己的监听，旧版流式读取期间客户端取消只停下游，上游继续生成计费。
      const onAbort = () => {
        if (closed) return
        closed = true
        if (timer) clearTimeout(timer)
        detachAbort()
        injectError({ error: { message: "客户端已取消，VibeX 网关流已中止", type: "vibex_gateway_cancelled" } })
        try {
          controller.close()
        } catch {
          // 已关闭
        }
        reader.cancel().catch(() => {})
      }
      if (signal?.aborted) queueMicrotask(onAbort)
      else if (typeof signal?.addEventListener === "function") {
        signal.addEventListener("abort", onAbort, { once: true })
        detachAbort = () => signal.removeEventListener?.("abort", onAbort)
      }
      arm()
      ;(async () => {
        let tail = ""
        let sawDone = false
        let sawPayload = false
        let sawError = false
        let dataLineOpen = false
        let linePrefix = ""
        let payloadCarry = ""
        // BA7/空正文同口径：SSE 200 只有 role/stop/[DONE] 时不能记成功。
        const PAYLOAD_RE = /"(?:content|reasoning_content)"\s*:\s*"(?:\\.|[^"\\])+"|"tool_calls"\s*:\s*\[\s*\{/u
        const ERROR_RE = /"(?:error|type)"\s*:\s*"(?:[^"]*error[^"]*|vibex_[^"]*)"|event:\s*error/u
        const trackDataLine = (decoded) => {
          let renew = false
          for (const char of decoded) {
            if (char === "\n" || char === "\r") {
              linePrefix = ""
              dataLineOpen = false
              continue
            }
            if (linePrefix.length < 5) {
              linePrefix += char
              if (linePrefix === "data:") {
                dataLineOpen = true
                renew = true
              }
            } else if (dataLineOpen) {
              renew = true
            }
          }
          if (renew) arm()
        }
        const noteLine = (line) => {
          const match = /^data:[ \t]*(.*)$/u.exec(line)
          if (!match) return
          const payload = match[1].trim()
          if (!payload || payload === "[DONE]") return
          try {
            const frame = JSON.parse(payload)
            const choice = frame?.choices?.[0]
            const delta = choice?.delta ?? choice?.message ?? {}
            if (str(delta.content) || str(delta.reasoning_content) || usableToolCalls(delta).length > 0) sawPayload = true
            if (frame?.error || frame?.type === "error") sawError = true
          } catch {
            // 上游偶发坏帧：用正则兜底，避免把已到达的正文误判成空。
            if (PAYLOAD_RE.test(payload)) sawPayload = true
            if (ERROR_RE.test(payload)) sawError = true
          }
        }
        const notePayload = (decoded) => {
          payloadCarry += decoded
          const lines = payloadCarry.split(/\r\n|\r|\n/u)
          payloadCarry = lines.pop() ?? ""
          for (const line of lines) noteLine(line)
          if (payloadCarry.length > 1024 * 1024) payloadCarry = payloadCarry.slice(-8192)
          if (!sawPayload && PAYLOAD_RE.test(payloadCarry)) sawPayload = true
          if (!sawError && ERROR_RE.test(payloadCarry)) sawError = true
        }
        try {
          while (!closed) {
            const { done, value } = await reader.read()
            if (done) {
              // 处理没有以换行结束的最后一行（如折叠 SSE/EOF）。
              notePayload("\n")
              // R19：块尾不是行尾；只在真正 EOF 才承认无换行的完整 DONE 行。
              if (!sawDone) sawDone = /^data:[ \t]*\[DONE\][ \t]*$/u.test(tail)
              break
            }
            if (closed) break
            const decoded = decoder.decode(value, { stream: true })
            const prefixChars = tail.length
            const text = tail + decoded
            // 1.3.18：SSE 规范允许 CR-only 行尾。1.5.0：用跨 chunk 的 data 行状态续期——
            // 旧版只看封顶 64 字符的 tail，单条 data 行超过 64 字符后行首不在 tail 里，
            // 后续 chunk 不再 arm，健康慢流会被空闲看门狗误杀。
            trackDataLine(decoded)
            notePayload(decoded)
            // 1.2.1：保留最后一条不完整行（封顶 64 字符）——旧版只留 6 字符，
            // "data: [DONE]"（12 字符）跨块被截断就认不出，正常完成被误报 truncated。
            // 1.3.18：tail 边界同样认 \r——CR-only 流里旧版 tail 含前面整段 CR 行，
            // EOF 的 ^data:…[DONE]$ 整行锚定永远匹配不上，正常完成被误报 truncated。
            const lastNl = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"))
            tail = (lastNl >= 0 ? text.slice(lastNl + 1) : text).slice(-64)
            // 1.3.13：SSE 规范冒号后空白可选——紧凑 data:[DONE] 旧版认不出，正常完成被误报 truncated。
            // 1.3.14：必须整行锚定——旧版在整块文本里子串匹配，模型正文回显 "data:[DONE]"
            // （JSON 字符串里含该子串）会被误判成终止符 → 提前 cancel、半截答案静默记 200。
            // 行首（^/\n/\r）+ 行尾（\n/\r/文本末尾）双锚定；跨块半行由 tail 缓冲拼回。
            const doneMatch = /(?:^|[\r\n])data:[ \t]*\[DONE\][ \t]*[\r\n]/u.exec(text)
            if (doneMatch) {
              // R15：DONE 之后的同块残帧不再透传——旧版先 enqueue 整块再识别 DONE，
              // 终止符后面的杂帧（上游复用连接的下一响应/垃圾）已交给下游解析器。
              const keepChars = doneMatch.index + doneMatch[0].length - prefixChars
              if (keepChars >= decoded.length) controller.enqueue(value)
              else if (keepChars > 0) controller.enqueue(encoder.encode(decoded.slice(0, keepChars)))
              sawDone = true
              if (!sawPayload && !sawError) {
                injectError({ error: { message: "VibeX 网关返回空正文（empty_content）", type: "vibex_gateway_empty" } })
              }
              reader.cancel().catch(() => {})
              break
            }
            controller.enqueue(value)
          }
        } catch {
          // 上游断开：下面按是否收到 [DONE] 决定收尾
        } finally {
          if (timer) clearTimeout(timer)
          detachAbort()
          if (!closed) {
            // R4：上游中途断开/提前结束且未收到 [DONE] → 注入 error 帧再收尾，
            // 不让半截正文静默记 200（duckai BUG #165 同款截断假成功）。
            if (!sawDone) {
              injectError({ error: { message: "VibeX 网关流提前结束（未收到 [DONE]，正文可能不完整）", type: "vibex_gateway_truncated" } })
            } else if (!sawPayload && !sawError) {
              injectError({ error: { message: "VibeX 网关返回空正文（empty_content）", type: "vibex_gateway_empty" } })
            }
            try {
              controller.close()
            } catch {
              // 已关闭
            }
          }
        }
      })()
    },
    cancel() {
      closed = true
      if (timer) clearTimeout(timer)
      detachAbort()
      reader.cancel().catch(() => {})
    }
  })
  // ③：fetch 已解码 body，重建 Response 必须删 content-encoding/content-length（gzip 标记骗客户端）
  const headers = new Headers(response.headers)
  headers.delete("content-encoding")
  headers.delete("content-length")
  return new Response(stream, { status: 200, headers })
}

/**
 * loader：
 *   1. 免费编码模型（free-*）→ 走 VibeX app-ws 通道（吃每日免费额度，不花钱），合成 OpenAI 响应；
 *   2. 网关模型 → 用 RunningHub API Key 透传；只有网页令牌时自动 createConsumer 换一把（非破坏）；
 *   3. 令牌 412 轮换 → 从本机浏览器取最新 www 域令牌刷新一次。
 * C3：getAuth() 账号记录是请求方账号的权威来源；会话/缓存一律按账号指纹隔离，
 *     绝不把 A 账号的会话令牌/key 喂给 B 账号。
 */
export function createLoader({ region = DEFAULT_REGION, fetchImpl, directory, bridge = codingChat, timeoutMs, idleTimeoutMs, firstByteMs } = {}) {
  const base = regionBase(region)
  // 按账号指纹分缓存（进程内），不再用单值全局 cachedKey/cachedWeb
  const keyCache = new Map()
  const webCache = new Map()

  // R1：apiKey 槽只认真 API Key——历史备份/缓存里若混进网页 JWT（eyJ…），一律视为无 key，
  // 否则网关拿 JWT 当 Bearer 出网必 401，且 truthy 假 key 会堵死 ensureApiKey 自愈。
  const cleanApi = (v) => (credentialKind(v) === "apiKey" ? str(v).trim() : "")

  async function credentials(getAuth) {
    const auth = (await getAuth?.()) ?? {}
    const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
    // 契约 B3：key 优先，老记录 access-only 也要认（否则静默串到第一个账号）。
    // 1.3.2：`??` 链遇到 `key: ""` 会短路成空串——空 key + 有 access 的老记录会误判未登录。
    const top = (str(auth?.key).trim() || str(auth?.access).trim() || str(auth?.apiKey).trim())
    const kind = credentialKind(top)
    // 1.3.14：metadata 与顶层两枚皆 web 时按 exp 择优（与 store/usage/plugin 四读取器同源）。
    const metaWeb = str(metadata.vibexToken ?? "").trim()
    const topWeb = kind === "web" ? top : ""
    const recordWeb = metaWeb && topWeb ? (newerWebToken(metaWeb, topWeb) || metaWeb) : (metaWeb || topWeb)
    const recordApi = kind === "apiKey" ? top : ""
    if (!recordWeb && !recordApi) {
      // N4：宿主给了 getAuth（请求方账号是权威）却拿不到凭据 → 如实未登录，绝不回落第一个账号。
      // 只有工具路径（无 getAuth）才允许无账号作用域的会话兜底。
      if (typeof getAuth === "function") return { webToken: "", apiKey: "", fp: "", userId: "" }
      const stored = currentCredential(directory)
      const fp = str(stored?.fingerprint ?? "")
      const scopedSession = accountSession(directory, {
        webToken: str(stored?.webToken ?? ""),
        apiKey: str(stored?.apiKey ?? ""),
        userId: str(stored?.userId ?? "")
      })
      // 1.3.7：webCache 纳入择优第三候选——续期写盘失败时新令牌只活在内存缓存里，
      // 会话/记录都停在旧值，旧 `newer(会话,记录) || webCache` 短路让新令牌永远用不上。
      let webToken =
        newerWebToken(newerWebToken(str(scopedSession.session.webToken ?? "").trim(), str(stored?.webToken ?? "")), webCache.get(fp)) || ""
      const apiKey = cleanApi(stored?.apiKey) || cleanApi(keyCache.get(fp)) || ""
      // 1.3.1：工具路径（无 getAuth）同样必须自动续期——旧版漏了这一条，工具调用会拿过期令牌先失败一次。
      if (webToken) {
        const fresh = await ensureFreshWeb(directory, {
          webToken,
          refreshToken: str(scopedSession.session.refreshToken ?? ""),
          fp: scopedSession.fingerprint || fp,
          userId: str(stored?.userId ?? "") || str(scopedSession.session.userId ?? ""),
          fetchImpl
        })
        if (fresh && fresh !== webToken) webToken = fresh
      }
      if (webToken) webCache.set(fp, webToken)
      if (apiKey) keyCache.set(fp, apiKey)
      return { webToken, apiKey, fp, userId: str(stored?.userId ?? "") }
    }
    const userId = str(metadata.userId ?? "").trim() || jwtSubject(recordWeb)
    // 只读请求方账号自己的分会话（旧全局文件仅在 userId/指纹一致时收养）
    const { fingerprint: fp, session } = accountSession(directory, { webToken: recordWeb, apiKey: recordApi, userId })
    // 同账号分会话里的轮换令牌优先（RH 按 epoch 轮换，记录可能滞后），其次账号记录本体。
    // 1.3.6：两枚都在时比 exp 取更大者——续期写盘失败后会话停在旧 token，无条件会话优先会永久 412。
    // 1.3.7：webCache 也纳入择优（写盘失败时新令牌只在内存缓存，会话/记录都是旧值）。
    let webToken = newerWebToken(newerWebToken(str(session.webToken ?? "").trim(), recordWeb), webCache.get(fp)) || ""
    const apiKey = cleanApi(session.apiKey) || recordApi || cleanApi(keyCache.get(fp)) || ""
    // 自动续期（1.3.0）：access 剩 <30min 时顺手续一次（refresh_token 优先），无需浏览器/用户操作。
    if (webToken) {
      const fresh = await ensureFreshWeb(directory, {
        webToken,
        refreshToken: str(session.refreshToken),
        fp,
        userId: userId || str(session.userId ?? ""),
        fetchImpl
      })
      if (fresh && fresh !== webToken) webToken = fresh
    }
    if (webToken) webCache.set(fp, webToken)
    if (apiKey) keyCache.set(fp, apiKey)
    return { webToken, apiKey, fp, userId: userId || str(session.userId ?? "") }
  }

  async function freshWebToken(token, fp, userId) {
    // 412/TOKEN_INVALID：先看本账号分会话里有没有更新的令牌，再从本机浏览器取（www 域优先）。
    // N4：收养前必须验归属——浏览器里可能是别的账号的登录态，绝不能把 B 的 token 写进 A 的分会话。
    const scoped = fp ? readSession(directory, fp) : {}
    // 自动续期（1.3.0）：412 时先走服务端 /uc/token/refresh（refresh_token 48h 窗口），
    // 成功即写回分会话，完全不需要浏览器；失败才回落「分会话新令牌 / 本机浏览器」。
    // 1.3.1：改走 ensureFreshWeb(force)——它带归属闸（新令牌必须有 sub 且与账号一致）、
    // 写盘失败不谎报成功、且与保活/请求路径共享单飞与 60s 复用，避免三条路径互踩轮换。
    // 1.3.6：seed 取「分会话 / 传入令牌」里 exp 更大者——写盘失败后会话可能比手上的更旧，
    // 拿旧 seed 去续期只会续出更旧/已作废的令牌。1.3.7：webCache 同样纳入（内存里可能有更新令牌）。
    const seedToken = newerWebToken(newerWebToken(str(scoped.webToken).trim(), token), webCache.get(fp ?? ""))
    const renewed = await ensureFreshWeb(directory, {
      webToken: seedToken,
      // 只传真正的 refresh_token（缺失时 ensureFreshWeb 内部回落 seedToken）
      refreshToken: str(scoped.refreshToken).trim(),
      fp,
      userId: str(userId || scoped.userId || "").trim(),
      fetchImpl,
      force: true
    })
    // 只有「服务端真的铸了新令牌」（≠ 传进去的 seed）才直接采纳；
    // seed 只是分会话里已有的令牌时，下面仍走验真 + 归属闸。
    if (renewed && renewed !== seedToken) {
      webCache.set(fp ?? "", renewed)
      return renewed
    }
    // 1.3.8：仅当分会话令牌严格更新时才用它——credentials 已 newerWebToken 取到最大，
    // scoped ≠ token 通常意味着 scoped 更旧（写盘失败的死令牌），旧版只判 ≠ 不判更新，
    // 选旧 scoped 验真必败 → 返回 null，本机浏览器里的新令牌永不被尝试。
    // 1.3.18：scoped 令牌 trim 后再比较/返回（1.3.17 plugin.refresh 同型孪生位）——带空白时
    // Bearer 头含空格被严格上游 401，412 自愈返 null、浏览器兜底永不被尝试；宽松上游还会写盘污染。
    const scopedWeb = str(scoped.webToken).trim()
    const candidate =
      scopedWeb && newerWebToken(scopedWeb, token) !== token ? { token: scopedWeb } : pickBrowserToken()
    if (!candidate?.token || candidate.token === token) return null
    const verified = await verifyWebToken(candidate.token, { fetchImpl, timeoutMs: 12_000, light: true })
    if (!verified.ok) return null
    const expected = str(userId || scoped.userId || "").trim()
    const got = str(verified.userId ?? "").trim()
    if (!expected || !got || expected !== got) return null
    writeSession(directory, { webToken: candidate.token, userId: str(verified.userId).trim(), name: verified.name }, fp)
    webCache.set(fp ?? "", candidate.token)
    return candidate.token
  }

  async function ensureApiKey(webToken, fp) {
    const cached = keyCache.get(fp ?? "")
    if (cached) return cached
    // 同账号首建单飞（跨模块实例共享）：createConsumer 的完整 key 只回一次，并发各建会互踩 301。
    // 1.3.9：命名空间槽 + instanceof 守卫（对齐 renew.slotMap）——裸键 ??= 被他插件占成 truthy 非 Map 时
    // keyTasks.get 直接 TypeError 穿透 loader.fetch。
    const KEY_TASKS_SLOT = "magpie.vibex.keyTasks"
    const keyTasks = globalThis[KEY_TASKS_SLOT] instanceof Map ? globalThis[KEY_TASKS_SLOT] : (globalThis[KEY_TASKS_SLOT] = new Map())
    const taskKey = fp ?? ""
    let task = keyTasks.get(taskKey)
    if (!task) {
      task = (async () => {
        const resolved = await resolveChatKey(webToken, { fetchImpl })
        if (resolved.ok) {
          keyCache.set(taskKey, resolved.key)
          const saved = writeSession(directory, { apiKey: resolved.key, chatKeySource: resolved.source }, fp)
          // 1.3.7：完整 key 上游只回一次——写盘失败后 key 仅存内存，重启即丢、下次 create 命中 301
          // 只能破坏性 reset。至少留一条告警让用户当场知道去备份（对齐 autoChatKey 的 needsReset 语义）。
          if (!saved?.ok && !process.env.NODE_TEST_CONTEXT) {
            process.emitWarning?.("VibeX API Key 已创建但写盘失败：仅存于本进程内存，重启后需到 RunningHub 用户中心重置重建；请检查磁盘/权限。", { code: "VIBEX_KEY_UNSAVED" })
          }
          return resolved.key
        }
        return ""
      })().finally(() => keyTasks.delete(taskKey))
      keyTasks.set(taskKey, task)
    }
    return await task
  }

  return async (getAuth) => {
    const { webToken, apiKey, fp, userId } = await credentials(getAuth)

    if (!webToken && !apiKey) {
      return {
        baseURL: base,
        apiKey: "",
        fetch: async () =>
          jsonResponse(401, {
            error: {
              message: "还没登录 VibeX：请在 magpie 里点「登录」（一键导入本机登录态即可）；免费编码模型（free-*）登录后直接可用。",
              type: "invalid_request_error",
              code: "vibex_not_logged_in"
            }
          })
      }
    }

    return {
      baseURL: base,
      apiKey: apiKey || "vibex-web",
      fetch: async (input, init = {}) => {
        const url = typeof input === "string" ? input : String(input?.url ?? input ?? "")
        const body = parseBody(init.body)
        const model = str(body?.model)
        if (body && isFreeCodingModel(model) && /\/chat\/completions|\/completions/u.test(url)) {
          return freeChatResponse({
            model,
            body,
            init,
            webToken,
            userId,
            fetchImpl,
            freshWebToken: (tok) => freshWebToken(tok, fp, userId),
            bridge,
            timeoutMs,
            idleTimeoutMs,
            firstByteMs
          })
        }
        let key = apiKey
        if (!key && webToken) key = await ensureApiKey(webToken, fp)
        if (!key) {
          return jsonResponse(
            401,
            {
              error: {
                message:
                  "网关对话需要 RunningHub API Key：登录后插件会自动创建个人 key；也可到 https://www.runninghub.cn/user-center/api-key 手动复制后粘贴登录；或改用免费编码模型 free-deepseek-v4.1-flash 等（吃每日免费额度）。",
                type: "invalid_request_error",
                code: "vibex_web_token_is_not_api_key"
              }
            },
            { "X-Magpie-Sign-In": "kept" }
          )
        }
        keyCache.set(fp ?? "", key)
        const doFetch = pickFetch(fetchImpl)
        const headers = new Headers(init.headers ?? {})
        // 1.3.7：无条件用解析出的真 key 覆盖 authorization——loader.apiKey 占位 "vibex-web" 会被 SDK
        // 预置成 Authorization: Bearer vibex-web，旧 `if (!has)` 守卫使 ensureApiKey 自愈出的真 key 用不上 → 网关 401。
        headers.set("authorization", `Bearer ${key}`)
        if (!headers.has("content-type")) headers.set("content-type", "application/json")
        let response = await gatewayFetch(doFetch, input, { ...init, headers }, { timeoutMs })
        // 1.3.11：key 被上游吊销（APIKEY_USER_NOT_FOUND / API Key 无效）时旧版把裸 401 直接透传，
        // 宿主标账号死；本地 keyCache/分会话还留着死 key，之后每次请求都拿它撞 401，永不自愈。
        // 有网页令牌就清缓存重建一次（上游 key 也删了时 create 能拿回完整 key）并重发本请求——
        // 401 是「请求被拒未执行」，不产生计费，重发安全（与超时歧义的 POST 不重试铁律不冲突）。
        // 重建失败（上游 key 还在=301 只回掩码）→ 401 + kept + reset 指引，不标账号死。
        if (response.status === 401 && webToken) {
          const peek = await readCappedText(response.clone(), 3_000, init?.signal).catch(() => null)
          if (peek && /APIKEY_USER_NOT_FOUND|API ?Key ?无效|invalid.{0,12}api.?key/iu.test(peek)) {
            // 1.3.12：并发重建守卫。旧版无条件 delete+清盘：B 的 401 晚到时会把 A 刚重建的新 key
            // 从内存/会话里抹掉，随后 create 只撞 301（掩码）→ 账号永久卡死（实测 A=200 B=401 C=401 creates=3）。
            const retryWith = async (freshKey) => {
              keyCache.set(fp ?? "", freshKey)
              const retryHeaders = new Headers(headers)
              retryHeaders.set("authorization", `Bearer ${freshKey}`)
              return await gatewayFetch(doFetch, input, { ...init, headers: retryHeaders }, { timeoutMs })
            }
            const cachedNow = cleanApi(keyCache.get(fp ?? ""))
            if (cachedNow && cachedNow !== key) {
              // 别的请求已重建：直接拿新 key 重发，不再 create。
              response = await retryWith(cachedNow)
            } else {
              if (cachedNow === key) keyCache.delete(fp ?? "")
              // 只清盘上的死 key：会话里已是别人重建的新 key 时绝不抹掉。
              const sessKey = cleanApi(readSession(directory, fp).apiKey)
              if (!sessKey || sessKey === key) writeSession(directory, { apiKey: "" }, fp)
              let rebuilt = await ensureApiKey(webToken, fp)
              if (!rebuilt || rebuilt === key) {
                // create 撞 301 期间并发任务可能刚把新 key 写回——宣判 revoked 前再查一次。
                const late = cleanApi(keyCache.get(fp ?? "")) || cleanApi(readSession(directory, fp).apiKey)
                if (late && late !== key) rebuilt = late
              }
              if (rebuilt && rebuilt !== key) {
                response = await retryWith(rebuilt)
              } else {
                return jsonResponse(
                  401,
                  {
                    error: {
                      message:
                        "API Key 已被上游吊销且无法自动重建（上游只回掩码）：到 https://www.runninghub.cn/user-center/api-key 重置（旧 key 立即失效）后重新登录，或改用免费编码模型 free-*。",
                      type: "invalid_request_error",
                      code: "vibex_api_key_revoked"
                    }
                  },
                  { "X-Magpie-Sign-In": "kept" }
                )
              }
            }
          }
        }
        return normalizeGatewayResponse(response, body?.stream === true, idleTimeoutMs, init?.signal)
      }
    }
  }
}

function parseBody(raw) {
  if (!raw) return null
  if (typeof raw === "object" && !Array.isArray(raw)) return raw
  try {
    return JSON.parse(String(raw))
  } catch {
    return null
  }
}

function openAiUsage(usage) {
  // C7：上游没报 usage 就省略（绝不写死 0 假装有计量）；报了才原样换算。
  if (!usage || typeof usage !== "object") return null
  // ③：显式 null/空串视为「未报」（Number(null)=0 会误判厂商报了 0）。
  const finNum = (v) => (v === null || v === undefined || v === "" ? NaN : Number(v))
  const inputRaw = finNum(usage.input_tokens)
  const outputRaw = finNum(usage.output_tokens)
  const cacheRaw = finNum(usage.cache_read_input_tokens)
  const hasInput = Number.isFinite(inputRaw) || Number.isFinite(cacheRaw)
  const hasOutput = Number.isFinite(outputRaw)
  if (!hasInput && !hasOutput) return null
  const input = (Number.isFinite(inputRaw) ? inputRaw : 0) + (Number.isFinite(cacheRaw) ? cacheRaw : 0)
  const output = Number.isFinite(outputRaw) ? outputRaw : 0
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}

function completionPayload({ id, model, text, usage, finishReason = "stop", truncated, truncatedChars, chargedPoints, billingStatus }) {
  const converted = openAiUsage(usage)
  // 1.3.13：计费/截断扩展字段统一走 vibex 命名空间（宿主非流式 usage 归一会丢插件扩展字段，
  // 流式 SSE 才保留——对账真值以流式出口为准，O13）。未报一律省略。
  const vibex = {
    ...(truncated ? { truncated: true, truncatedChars } : {}),
    ...(chargedPoints !== undefined && chargedPoints !== null ? { chargedPoints } : {}),
    ...(billingStatus ? { billingStatus } : {})
  }
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason }],
    ...(converted ? { usage: converted } : {}),
    // 1.3.11：免费通道历史截断如实暴露，宿主/用户能看到而不是静默丢上下文。
    ...(Object.keys(vibex).length > 0 ? { vibex } : {})
  }
}

function sseResponse(chunks) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
  })
}

/** 免费编码通道：app-ws → OpenAI 响应（流式/非流式都支持） */
function freeChatResponse({ model, body, init, webToken, userId, fetchImpl, freshWebToken, bridge = codingChat, timeoutMs, idleTimeoutMs, firstByteMs }) {
  const entry = FREE_CODING_MODELS.find((item) => item.id === model)
  const providerId = entry?.upstreamProviderId ?? model
  const id = `chatcmpl-vibex-${Date.now().toString(36)}`
  const token = webToken
  // N4：绝不跨账号兜底——API-key-only 账号没有网页令牌就如实报错，不去浏览器拿别人的登录态烧其免费额度。
  if (!token) {
    return jsonResponse(404, { error: { message: "此免费模型需 VibeX 网页登录态：请一键导入本机登录态，或改用网关模型。", code: "vibex_not_logged_in" } }, { "X-Magpie-Sign-In": "kept" })
  }
  // 1.5.0：工具桥已删除。宿主某些适配器会在能力位 false 时仍透传 tools（K18），
  // 这里必须明确拒绝，不能静默忽略后让客户端等一个永远不会来的 tool_calls。
  if ((Array.isArray(body.tools) && body.tools.length > 0) || (Array.isArray(body.functions) && body.functions.length > 0)) {
    return jsonResponse(400, {
      error: {
        message: "free-* 免费编码模型不支持工具调用；请改用 VibeX 网关模型，或关闭本轮工具后重试。",
        type: "invalid_request_error",
        code: "vibex_free_tools_unsupported"
      }
    })
  }
  // free 通道只消费 messages/stream；response_format 等字段没有上游等价物，假装成功会误导客户端。
  if (body.response_format !== undefined && body.response_format !== null) {
    return jsonResponse(400, {
      error: {
        message: "free-* 免费编码模型不支持 response_format；请改用 VibeX 网关模型。",
        type: "invalid_request_error",
        code: "vibex_free_response_format_unsupported"
      }
    })
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  debugLog("freeChatRequest", {
    model,
    stream: body.stream === true,
    messageCount: messages.length,
    roles: messages.slice(-8).map((message) => str(message?.role)),
    chars: messages.reduce((sum, message) => sum + contentTextLength(message?.content), 0)
  })
  const startedAt = Date.now()
  // H4：宿主 options.timeoutMs 经 numMs() 读入（0/空串回落默认）；180s 只是缺省硬总上限（桥内另有首字节/空闲看门狗）
  const totalTimeoutMs = numMs(timeoutMs, 180_000)
  const runOnce = (tok, onDelta, onPromptSent, signal, onUpstreamError, budgetMs = totalTimeoutMs) =>
    bridge({ token: tok, messages, providerId, signal: signal ?? init.signal, fetchImpl, timeoutMs: Math.max(1_000, budgetMs), idleTimeoutMs, firstByteMs, onDelta, onPromptSent, onUpstreamError })

function debugLog(kind, payload) {
  // VIBEX_DEBUG=1 时把免费通道请求写到 VIBEX_DEBUG_FILE（默认 magpie 配置目录 vibex-debug.log），排查用
  try {
    if (process.env.VIBEX_DEBUG !== "1") return
    const home = process.env.USERPROFILE || process.env.HOME || "."
    const path = process.env.VIBEX_DEBUG_FILE || `${home}/.config/magpie/vibex-debug.log`
    appendFileSync(path, `${new Date().toISOString()} ${kind} ${JSON.stringify(payload)}\n`)
  } catch {
    // 调试日志失败不影响主流程
  }
}

function contentTextLength(content) {
  if (typeof content === "string") return content.length
  if (!Array.isArray(content)) return 0
  return content.reduce((sum, part) => sum + (typeof part === "string" ? part.length : str(part?.text).length), 0)
}

// 错误码分层（skill §1 铁律 7）：模型级错误用 403/404 只搁置该模型；
// 网络/容器/超时/回合锁用 503 + kept 不标账号坏；真鉴权失败才 401；额度 429。
function freeErrorResult(result) {
  const msg = str(result.error) || "VibeX 免费通道调用失败"
  const code = result.code ?? null
  const body = { error: { message: str(result.hint) ? `${msg} · ${result.hint}` : msg, type: "vibex_free_channel_error", code } }
  // 1.3.2：原来是大写敏感，上游若回小写 quota_exceeded / token_limit 就会掉到 502（触发 failover+重试）。
  if (result.reason === "quota" || /quota|token_limit|budget|余额|额度/iu.test(msg)) {
    // N5/A3：文案必须同时命中网关 creditWords+brokeWords（余额不足/充值），否则 429 被按 failRate 指数重试。
    if (!/余额不足/u.test(msg)) body.error.message = `${msg} · ${FREE_QUOTA_HINT}`
    return jsonResponse(429, body, { "Retry-After": "60" })
  }
  if (result.reason === "busy") {
    // N1：app 回合锁等待超上限 / 免费通道串行排队超时 → 503+kept（瞬时，不标账号坏，也不误判额度/配额）。
    return jsonResponse(503, body, { "X-Magpie-Sign-In": "kept" })
  }
  if (/MODEL_UNSUPPORTED|LLM_PROVIDER_INVALID|MODEL_NOT|FREE_PROJECT_LIMIT_REACHED/u.test(msg)) {
    return jsonResponse(404, body, str(result.hint) ? { "X-Magpie-Sign-In": "kept" } : undefined) // 模型级/项目数上限：只搁置该模型，不当瞬时 503 退避
  }
  if (/CONTENT_POLICY|SECRET_.*BLOCKED|POLICY_BLOCKED/u.test(msg)) {
    return jsonResponse(403, body) // 模型级内容拦截
  }
  // 1.3.7：401 用词边界——裸子串会把「code 1401 / 4010 / id 含 401」的瞬时断连误判成鉴权失败，
  // 宿主据此标记整个账号 sign-in expired 并 failover（应 503+kept）。
  if (result.reason === "auth" || /\b401\b|TOKEN_INVALID|令牌无效|未登录/u.test(msg)) {
    return jsonResponse(401, body)
  }
  if (result.reason === "aborted") {
    // 用户取消是 499，不是失败（契约 §4：别当 502/503 触发 failover）。
    return jsonResponse(499, body, { "X-Magpie-Sign-In": "kept" })
  }
  if (result.reason === "closed" || result.reason === "network" || result.reason === "timeout" || /DEPLOY_ERROR|code 1002|SOURCE_TURN_RUNNING|SOURCE_SESSION_ACTIVE|超时|连接已关闭/u.test(msg)) {
    return jsonResponse(503, body, { "X-Magpie-Sign-In": "kept" }) // 瞬时：不标账号坏
  }
  // 1.3.5：上游 error 帧 / result.is_error 常带非常规 code（如「服务端错误 (WHATEVER)」），
  // 旧版掉到 502 → 宿主把模型判坏并指数重试，与「容器/服务端瞬时故障用 503+kept」的约定相悖。
  if (["server", "result", "meta", "switch", "no_apps"].includes(str(result.reason))) {
    return jsonResponse(503, body, { "X-Magpie-Sign-In": "kept" })
  }
  return jsonResponse(502, body)
}


// 空内容按 502 empty_content 报（绝不吞成 200 空正文）
const EMPTY_RESULT = { ok: false, error: "VibeX 免费通道返回空内容（empty_content）", code: "empty_content", reason: "empty" }

  // 412 轮换重试：只在还没有吐出任何 delta 前做，避免流里重复内容
  const runWithRefresh = async (onDelta, onRetry, onPromptSent, signal, onUpstreamError) => {
    let result = await runOnce(token, onDelta, onPromptSent, signal, onUpstreamError)
    // 1.3.2：`promptSent` 也要拦——prompt 已经发给 app 之后再「重试」会把同一轮问题再跑一遍
    // （重复扣额度、会话里出现两条相同提问），而且必然与第一轮的结果拼接。
    // 1.3.8：优先认桥已归一的 reason:"auth"；子串兜底加词边界——旧版裸 /412/ 会把瞬时断连
    // close code 4123/1412 误判鉴权，假刷新烧掉唯一一枚一次性 refresh_token，真 412 来时反无法自愈。
    // 1.3.9：\b412\b 仍会命中 "app-412"/"appId 412 not found"/"耗412毫秒"（- / CJK 是非词字符成边界）——
    // 对齐 tools.isAuthFailure，412 只认「码前缀」形态（412 后紧跟冒号），杜绝 id/计数里的 412。
    if (!result.ok && !result.deltasEmitted && !result.promptSent && (result.reason === "auth" || /TOKEN_INVALID|TOKEN_MISSION|令牌无效/u.test(String(result.error)) || /(?:^|[^\d])412\s*:/u.test(String(result.error)) || /code\s*412(?!\d)/u.test(String(result.error)))) {
      const refreshed = await freshWebToken?.(token)
      // 1.3.7：重试只拿首轮失败后的剩余预算（旧版重新授予全额 180s，首轮耗 100s 时总计 280s 拖穿宿主）；
      // 剩余不足一次有意义的请求（5s）就不再重试。
      const remaining = totalTimeoutMs - (Date.now() - startedAt)
      if (refreshed && remaining >= 5_000) {
        onRetry?.()
        result = await runOnce(refreshed, onDelta, onPromptSent, signal, onUpstreamError, remaining)
      }
    }
    return result
  }

  if (body.stream !== true) {
    return (async () => {
      const result = await runWithRefresh(null, null)
      debugLog("freeChatResult", { ok: result.ok, ms: Date.now() - startedAt, textLen: str(result.text).length, error: result.ok ? undefined : str(result.error) })
      if (!result.ok) return freeErrorResult(result)
      const text = str(result.text)
      if (!text) return freeErrorResult(EMPTY_RESULT)
      return jsonResponse(200, completionPayload({ id, model, text, usage: result.usage, truncated: result.truncated, truncatedChars: result.truncatedChars, chargedPoints: result.chargedPoints, billingStatus: result.billingStatus }))
    })()
  }

  // 两阶段流（C4）：首个真实 delta / 最终成功结果 / role 宽限帧之前不提交 HTTP 200。
  // 此前到达的握手/额度/超时失败走 freeErrorResult 返回真实状态码（429/404/403/503+kept/401/502），
  // 网关才能正常 failover；已提交（开始吐字节）之后的失败才用 SSE error 帧。
  const encoder = new TextEncoder()
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, extra = {}) =>
    encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`)

  // L4：客户端 cancel → AbortController → 桥 signal（上游真正停跑，不再白烧额度）
  const cancelController = new AbortController()
  // 1.3.2：具名监听器 + 终态摘除。原来是匿名箭头函数，挂在宿主的 signal 上永不摘除——同一个长命
  // signal 上每请求留下一个闭包（长会话越积越多），cancelController 也无法回收。
  const onCancel = () => cancelController.abort()
  const detachCancel = () => {
    if (init.signal && typeof init.signal.removeEventListener === "function") {
      try {
        init.signal.removeEventListener("abort", onCancel)
      } catch {
        // 摘不掉不影响本次请求
      }
    }
  }
  if (init.signal) {
    if (init.signal.aborted) cancelController.abort()
    else if (typeof init.signal.addEventListener === "function") {
      init.signal.addEventListener("abort", onCancel, { once: true })
    }
  }

  return new Promise((resolveResponse) => {
    let committed = false
    let finished = false
    let controller = null
    const backlog = []
    let pushedBuffer = ""
    const push = (data) => {
      if (finished) return
      if (!committed) {
        backlog.push(data)
        return
      }
      try {
        controller.enqueue(data)
      } catch {
        // 流已关闭
      }
    }
    const commit = () => {
      if (committed || finished) return
      committed = true
      const stream = new ReadableStream({
        start(c) {
          controller = c
          for (const data of backlog) c.enqueue(data)
          backlog.length = 0
        },
        cancel() {
          cancelController.abort()
        }
      })
      resolveResponse(new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
      }))
    }
    const close = () => {
      if (finished) return
      finished = true
      detachCancel()
      if (committed) {
        try {
          controller.close()
        } catch {
          // 已关闭
        }
      }
    }
    const failBeforeCommit = (result) => {
      finished = true
      detachCancel()
      backlog.length = 0
      resolveResponse(freeErrorResult(result))
    }
    // role 帧时机：首个真实 delta 到达即发；若 prompt 已被服务端接收但模型生成慢
    // （doubao/glm 首包 15-85s），在接收后 3s 宽限期满且无错误时也发 role 帧——
    // 让 magpie 探测 ~3-5s ✓，而 init/prompt 阶段早期错误（<3s 到达）仍先于宽限 → 如实 ✗。
    let roleSent = false
    let errored = false
    // N3/P0：上游错误一到达（哪怕桥内还在 busy/激活重试）立即取消宽限——
    // 绝不让 ≥3s 的重试窗口把失败吞成 HTTP 200 假 ✓。错误后不再重新起宽限。
    let upstreamErrored = false
    let graceTimer = null
    const onUpstreamError = () => {
      upstreamErrored = true
      if (graceTimer) {
        clearTimeout(graceTimer)
        graceTimer = null
      }
    }
    const sendRole = () => {
      if (!roleSent) {
        roleSent = true
        push(chunk({ role: "assistant", content: "" }))
      }
    }
    const onPromptSent = () => {
      if (graceTimer || roleSent || errored || upstreamErrored || finished) return
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!errored && !upstreamErrored && !finished) {
          sendRole()
          commit() // 宽限帧也是「已开始吐字节」：此后失败只能走 SSE error 帧
        }
      }, 3000)
      if (graceTimer.unref) graceTimer.unref()
    }
    ;(async () => {
      try {
        const onDelta = (piece) => {
          if (finished) return
          sendRole()
          pushedBuffer += str(piece)
          push(chunk({ content: str(piece) }))
          commit() // 首个真实 delta：提交 200
        }
        const result = await runWithRefresh(onDelta, () => {
          if (pushedBuffer) {
            pushedBuffer = ""
            push(chunk({ content: "" }))
          }
          // 1.3.18：412 刷新重试是全新一轮（新令牌、prompt 未发过）——首轮的 upstreamErrored
          // 闩锁不得跨轮吞掉 role 宽限，否则慢首包模型（15-85s）的重试永远等不到宽限帧，
          // 200 被拖到首个真实 delta 才提交，宿主探测假 ✗。新一轮自己的错误仍会经 onUpstreamError 重新闩上。
          upstreamErrored = false
        }, onPromptSent, cancelController.signal, onUpstreamError)
        if (graceTimer) {
          clearTimeout(graceTimer)
          graceTimer = null
        }
        if (!result.ok) {
          errored = true
          debugLog("freeChatResult", { ok: false, ms: Date.now() - startedAt, error: str(result.error) })
          if (!committed) {
            failBeforeCommit(result) // 未吐任何字节：真实状态码，网关可 failover
            return
          }
          push(encoder.encode(`data: ${JSON.stringify({ error: { message: str(result.error) || "VibeX 免费通道调用失败", type: "vibex_free_channel_error", code: result.code ?? null } })}\n\n`))
        } else {
          const finalText = str(result.text)
          if (!finalText && !pushedBuffer) {
            // 空内容：未提交 → 502 empty_content；已提交 → SSE error 帧
            errored = true
            if (!committed) {
              failBeforeCommit(EMPTY_RESULT)
              return
            }
            push(encoder.encode(`data: ${JSON.stringify({ error: { message: EMPTY_RESULT.error, type: "vibex_free_channel_error", code: "empty_content" } })}\n\n`))
          } else {
            debugLog("freeChatResult", { ok: true, ms: Date.now() - startedAt, textLen: finalText.length, deltaLen: pushedBuffer.length })
            // 兜底路径（没有任何 delta）或补齐漏掉的尾巴。
            // turnText 是全回合累计：finalText 已流过的部分绝不整段重发（多文本消息回合重复吐字的根因）。
            if (finalText) sendRole()
            // 1.3.3：比较前把已推送的缓冲 trim 一次。桥返回的 text 与 delta 之间可能有纯空白差异
            // （尾随换行/空格），一旦前缀关系断掉，就整段重发一遍答案（用户看到回答重复两次）。
            const pushed = pushedBuffer
            const pushedTrim = pushed.trim()
            if (finalText && finalText.startsWith(pushed)) {
              if (finalText.length > pushed.length) push(chunk({ content: finalText.slice(pushed.length) }))
            } else if (finalText && pushedTrim.endsWith(finalText)) {
              // 已经全部流过了（只差尾随空白）：补上空格再收尾，绝不重发正文
              if (pushed.length > pushedTrim.length) push(chunk({ content: pushed.slice(pushedTrim.length) }))
            } else if (finalText && finalText.startsWith(pushedTrim)) {
              push(chunk({ content: finalText.slice(pushedTrim.length) }))
            } else if (finalText) {
              push(chunk({ content: finalText }))
            }
            const streamUsage = openAiUsage(result.usage)
            const streamVibex = {
              ...(result.truncated ? { truncated: true, truncatedChars: result.truncatedChars } : {}),
              ...(result.chargedPoints !== undefined && result.chargedPoints !== null ? { chargedPoints: result.chargedPoints } : {}),
              ...(result.billingStatus ? { billingStatus: result.billingStatus } : {})
            }
            const streamExtra = {
              ...(streamUsage ? { usage: streamUsage } : {}),
              ...(Object.keys(streamVibex).length > 0 ? { vibex: streamVibex } : {})
            }
            push(chunk({}, "stop", streamExtra))
            push(encoder.encode("data: [DONE]\n\n"))
            commit() // 最终结果兜底提交（assistant 兜底文本 / 宽限期内完成）
          }
        }
      } catch (error) {
        const failure = { ok: false, error: str(error?.message, String(error)), reason: "exception" }
        if (!committed) {
          failBeforeCommit(failure)
          return
        }
        push(encoder.encode(`data: ${JSON.stringify({ error: { message: str(error?.message, String(error)), type: "vibex_free_channel_error" } })}\n\n`))
      }
      close()
    })()
  })
}
