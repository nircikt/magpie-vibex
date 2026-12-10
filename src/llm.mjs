import { appendFileSync } from "node:fs"
import { BALANCE_HINT, DEFAULT_REGION, FALLBACK_MODELS, LLM_REGIONS, TEXT_ONLY } from "./context.mjs"
import { credentialKind, decodeJwt, verifyWebToken } from "./auth.mjs"
import { pickFetch, num, request, str } from "./http.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { FREE_CODING_MODELS, isFreeCodingModel } from "./models.mjs"
import { resolveChatKey } from "./rh-key.mjs"
import { readSession, writeSession } from "./session.mjs"
import { accountSession, currentCredential } from "./store.mjs"
import { codingChat } from "./ws-bridge.mjs"

// 目录缓存的三种状态（照生产插件惯例）：成功 10 分钟、失败 30 秒、同区域并发去重。
const SUCCESS_TTL = 10 * 60_000
const FAILURE_TTL = 30_000
const cache = new Map()
const inflight = new Map()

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

function fallbackCatalog(region) {
  return FALLBACK_MODELS.map((id) => ({ id, name: modelName(id), context: 131_072, capabilities: { tools: true, streaming: true }, pricing: null, region }))
}

export function toModelEntry(item, region) {
  const capabilities = item?.capabilities ?? {}
  const vision = capabilities.vision === true
  const audioInput = capabilities.audioInput === true
  const tools = capabilities.tools === true
  const reasoning = capabilities.reasoning === true
  const context = Number(item?.context_length) || 131_072
  return {
    id: str(item?.id),
    name: modelName(item?.id),
    context,
    region,
    vision,
    tools,
    reasoning,
    streaming: capabilities.streaming !== false,
    webSearch: capabilities.webSearch === true,
    contextCache: capabilities.contextCache === true,
    structuredOutputs: capabilities.structuredOutputs === true,
    audioInput,
    // 注意：不按价格推断 free（技能铁律：free=是否消耗订阅额度，不是 rate=0）
    pricing: item?.pricing ?? null
  }
}

/**
 * 拉 RunningHub LLM 模型目录（公开接口，无需鉴权，实测 200）。
 * 失败只短缓存 30 秒，并回落到静态兜底，保证卡片永远有模型可选。
 */
export async function fetchCatalog({ region = DEFAULT_REGION, fetchImpl, force = false } = {}) {
  const base = regionBase(region)
  const now = Date.now()
  const cached = cache.get(base)
  if (!force && cached && cached.expiresAt > now) return cached.models
  if (!force && inflight.has(base)) return inflight.get(base)

  const task = (async () => {
    const result = await request({ url: `${base}/models`, timeoutMs: 20_000, fetchImpl })
    if (result.ok && Array.isArray(result.json?.data)) {
      const models = result.json.data
        .filter((item) => item && typeof item.id === "string")
        .map((item) => toModelEntry(item, region))
      if (models.length > 0) {
        cache.set(base, { models, expiresAt: Date.now() + SUCCESS_TTL })
        return models
      }
    }
    const models = cached?.models?.length ? cached.models : fallbackCatalog(region)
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

// 网关错误映射：401 → 指引自动创建/重置 API Key；429+insufficient → 余额不足（免费额度不覆盖按量计费）。
// 只动 401/429 的错误信封，其余响应（含 SSE 流）原样透传。
async function mapGatewayError(response) {
  if (response.status !== 401 && response.status !== 429) return response
  const text = await response.text().catch(() => "")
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
    hint = "API Key 无效：先跑 vibex_api_key action=create 自动创建个人 key；已存在则 action=reset + confirm:true 重置（旧 key 立即失效）。"
  } else if (/insufficient|quota|余额/u.test(haystack)) {
    hint = BALANCE_HINT
  }
  if (!hint) {
    // body 已被 .text() 解码：重建头，删 content-length/content-encoding，避免 gzip 残留骗客户端。
    const headers = new Headers(response.headers)
    headers.delete("content-length")
    headers.delete("content-encoding")
    return new Response(text, { status: response.status, headers })
  }
  const body = payload && typeof payload === "object" ? payload : { error: { message: text.slice(0, 300) } }
  const error = body.error && typeof body.error === "object" ? body.error : { message: String(body.error ?? "") }
  error.message = `${str(error.message)}（${hint}）`
  body.error = error
  return jsonResponse(response.status, body)
}

/**
 * loader：
 *   1. 免费编码模型（free-*）→ 走 VibeX app-ws 通道（吃每日免费额度，不花钱），合成 OpenAI 响应；
 *   2. 网关模型 → 用 RunningHub API Key 透传；只有网页令牌时自动 createConsumer 换一把（非破坏）；
 *   3. 令牌 412 轮换 → 从本机浏览器取最新 www 域令牌刷新一次。
 * C3：getAuth() 账号记录是请求方账号的权威来源；会话/缓存一律按账号指纹隔离，
 *     绝不把 A 账号的会话令牌/key 喂给 B 账号。
 */
export function createLoader({ region = DEFAULT_REGION, fetchImpl, directory, bridge = codingChat, timeoutMs } = {}) {
  const base = regionBase(region)
  // 按账号指纹分缓存（进程内），不再用单值全局 cachedKey/cachedWeb
  const keyCache = new Map()
  const webCache = new Map()

  async function credentials(getAuth) {
    const auth = (await getAuth?.()) ?? {}
    const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
    const top = str(auth?.key ?? auth?.apiKey).trim()
    const kind = credentialKind(top)
    const recordWeb = str(metadata.vibexToken ?? "").trim() || (kind === "web" ? top : "")
    const recordApi = kind === "apiKey" ? top : ""
    if (!recordWeb && !recordApi) {
      // 无账号记录：保留无账号作用域兜底（刚装完插件 / 工具路径）
      const stored = currentCredential(directory)
      const fp = str(stored?.fingerprint ?? "")
      const webToken = str(stored?.webToken ?? "") || webCache.get(fp) || ""
      const apiKey = str(stored?.apiKey ?? "") || keyCache.get(fp) || ""
      if (webToken) webCache.set(fp, webToken)
      if (apiKey) keyCache.set(fp, apiKey)
      return { webToken, apiKey, fp }
    }
    const userId = str(metadata.userId ?? "").trim() || str(decodeJwt(recordWeb)?.sub ?? "")
    // 只读请求方账号自己的分会话（旧全局文件仅在 userId/指纹一致时收养）
    const { fingerprint: fp, session } = accountSession(directory, { webToken: recordWeb, apiKey: recordApi, userId })
    // 同账号分会话里的轮换令牌优先（RH 按 epoch 轮换，记录可能滞后），其次账号记录本体
    const webToken = str(session.webToken ?? "").trim() || recordWeb || webCache.get(fp) || ""
    const apiKey = str(session.apiKey ?? "").trim() || recordApi || keyCache.get(fp) || ""
    if (webToken) webCache.set(fp, webToken)
    if (apiKey) keyCache.set(fp, apiKey)
    return { webToken, apiKey, fp }
  }

  async function freshWebToken(token, fp) {
    // 412/TOKEN_INVALID：先看本账号分会话里有没有更新的令牌，再从本机浏览器取（www 域优先）
    const scoped = fp ? readSession(directory, fp) : {}
    const candidate =
      scoped.webToken && scoped.webToken !== token ? { token: scoped.webToken } : pickBrowserToken()
    if (!candidate?.token || candidate.token === token) return null
    const verified = await verifyWebToken(candidate.token, { fetchImpl, timeoutMs: 12_000 })
    if (!verified.ok) return null
    writeSession(directory, { webToken: candidate.token, userId: verified.userId, name: verified.name }, fp)
    webCache.set(fp ?? "", candidate.token)
    return candidate.token
  }

  async function ensureApiKey(webToken, fp) {
    const cached = keyCache.get(fp ?? "")
    if (cached) return cached
    const resolved = await resolveChatKey(webToken, { fetchImpl })
    if (resolved.ok) {
      keyCache.set(fp ?? "", resolved.key)
      writeSession(directory, { apiKey: resolved.key, chatKeySource: resolved.source }, fp)
      return resolved.key
    }
    return ""
  }

  return async (getAuth) => {
    const { webToken, apiKey, fp } = await credentials(getAuth)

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
            fetchImpl,
            freshWebToken: (tok) => freshWebToken(tok, fp),
            bridge,
            timeoutMs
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
                  "网关对话需要 RunningHub API Key：跑 vibex_api_key action=create 自动创建（已存在则 action=reset + confirm:true，旧 key 立即失效）；或改用免费编码模型 free-deepseek-v4.1-flash 等（吃每日免费额度）。",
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
        if (!headers.has("authorization")) headers.set("authorization", `Bearer ${key}`)
        if (!headers.has("content-type")) headers.set("content-type", "application/json")
        const response = await doFetch(input, { ...init, headers })
        return mapGatewayError(response)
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
  const input = Number(usage?.input_tokens ?? 0) + Number(usage?.cache_read_input_tokens ?? 0)
  const output = Number(usage?.output_tokens ?? 0)
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output }
}

function completionPayload({ id, model, text, usage, finishReason = "stop" }) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finishReason }],
    usage: openAiUsage(usage)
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
function freeChatResponse({ model, body, init, webToken, fetchImpl, freshWebToken, bridge = codingChat, timeoutMs }) {
  const entry = FREE_CODING_MODELS.find((item) => item.id === model)
  const providerId = entry?.upstreamProviderId ?? model
  const id = `chatcmpl-vibex-${Date.now().toString(36)}`
  let token = webToken
  if (!token) {
    const candidate = pickBrowserToken()
    token = candidate?.token ?? ""
  }
  if (!token) {
    return jsonResponse(404, { error: { message: "此免费模型需 VibeX 网页登录态：请一键导入本机登录态，或改用网关模型。", code: "vibex_not_logged_in" } }, { "X-Magpie-Sign-In": "kept" })
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  debugLog("freeChatRequest", { model, stream: body.stream === true, messages })
  const startedAt = Date.now()
  // H4：宿主 options.timeoutMs 经 num() 读入；180s 只是缺省硬总上限（桥内另有首字节/空闲看门狗）
  const totalTimeoutMs = num(timeoutMs, 180_000)
  const runOnce = (tok, onDelta, onPromptSent, signal) =>
    bridge({ token: tok, messages, providerId, signal: signal ?? init.signal, fetchImpl, timeoutMs: totalTimeoutMs, onDelta, onPromptSent })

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

// 错误码分层（skill §1 铁律 7）：模型级错误用 403/404 只搁置该模型；
// 网络/容器/超时/回合锁用 503 + kept 不标账号坏；真鉴权失败才 401；额度 429。
function freeErrorResult(result) {
  const msg = str(result.error) || "VibeX 免费通道调用失败"
  const code = result.code ?? null
  const body = { error: { message: msg, type: "vibex_free_channel_error", code } }
  if (result.reason === "quota" || /QUOTA|TOKEN_LIMIT|BUDGET|余额|额度/u.test(msg)) {
    return jsonResponse(429, body, { "Retry-After": "60" })
  }
  if (result.reason === "busy") {
    // app 回合锁等待超上限 / 免费通道串行排队超时：429 让网关稍后重试，不标账号坏
    return jsonResponse(429, body, { "Retry-After": "30", "X-Magpie-Sign-In": "kept" })
  }
  if (/MODEL_UNSUPPORTED|LLM_PROVIDER_INVALID|MODEL_NOT/u.test(msg)) {
    return jsonResponse(404, body) // 模型级：只搁置该模型
  }
  if (/CONTENT_POLICY|SECRET_.*BLOCKED|POLICY_BLOCKED/u.test(msg)) {
    return jsonResponse(403, body) // 模型级内容拦截
  }
  if (result.reason === "auth" || /401|TOKEN_INVALID|令牌无效|未登录/u.test(msg)) {
    return jsonResponse(401, body)
  }
  if (result.reason === "closed" || result.reason === "network" || result.reason === "timeout" || result.reason === "aborted" || /DEPLOY_ERROR|code 1002|SOURCE_TURN_RUNNING|SOURCE_SESSION_ACTIVE|超时|连接已关闭/u.test(msg)) {
    return jsonResponse(503, body, { "X-Magpie-Sign-In": "kept" }) // 瞬时：不标账号坏
  }
  return jsonResponse(502, body)
}


// 空内容按 502 empty_content 报（绝不吞成 200 空正文）
const EMPTY_RESULT = { ok: false, error: "VibeX 免费通道返回空内容（empty_content）", code: "empty_content", reason: "empty" }

  // 412 轮换重试：只在还没有吐出任何 delta 前做，避免流里重复内容
  const runWithRefresh = async (onDelta, onRetry, onPromptSent, signal) => {
    let result = await runOnce(token, onDelta, onPromptSent, signal)
    if (!result.ok && !result.deltasEmitted && /412|TOKEN_INVALID|令牌/u.test(String(result.error))) {
      const refreshed = await freshWebToken?.(token)
      if (refreshed) {
        onRetry?.()
        result = await runOnce(refreshed, onDelta, onPromptSent, signal)
      }
    }
    return result
  }

  if (body.stream !== true) {
    return (async () => {
      const result = await runWithRefresh(null, null)
      debugLog("freeChatResult", { ok: result.ok, ms: Date.now() - startedAt, textLen: str(result.text).length, error: result.ok ? undefined : str(result.error) })
      if (!result.ok) return freeErrorResult(result)
      if (str(result.text) === "") return freeErrorResult(EMPTY_RESULT)
      return jsonResponse(200, completionPayload({ id, model, text: str(result.text), usage: result.usage }))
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
  if (init.signal) {
    if (init.signal.aborted) cancelController.abort()
    else init.signal.addEventListener("abort", () => cancelController.abort(), { once: true })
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
      backlog.length = 0
      resolveResponse(freeErrorResult(result))
    }
    // role 帧时机：首个真实 delta 到达即发；若 prompt 已被服务端接收但模型生成慢
    // （doubao/glm 首包 15-85s），在接收后 3s 宽限期满且无错误时也发 role 帧——
    // 让 magpie 探测 ~3-5s ✓，而 init/prompt 阶段早期错误（<3s 到达）仍先于宽限 → 如实 ✗。
    let roleSent = false
    let errored = false
    let graceTimer = null
    const sendRole = () => {
      if (!roleSent) {
        roleSent = true
        push(chunk({ role: "assistant", content: "" }))
      }
    }
    const onPromptSent = () => {
      if (graceTimer || roleSent || errored || finished) return
      graceTimer = setTimeout(() => {
        graceTimer = null
        if (!errored && !finished) {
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
        }, onPromptSent, cancelController.signal)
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
            // 兜底路径（没有任何 delta）或补齐漏掉的尾巴
            if (finalText) sendRole()
            if (finalText && !finalText.startsWith(pushedBuffer)) push(chunk({ content: finalText }))
            else if (finalText.length > pushedBuffer.length) push(chunk({ content: finalText.slice(pushedBuffer.length) }))
            push(chunk({}, "stop", { usage: openAiUsage(result.usage) }))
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
