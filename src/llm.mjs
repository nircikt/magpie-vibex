import { appendFileSync } from "node:fs"
import { BALANCE_HINT, DEFAULT_REGION, FALLBACK_MODELS, LLM_REGIONS, TEXT_ONLY } from "./context.mjs"
import { credentialKind, verifyWebToken } from "./auth.mjs"
import { pickFetch, request, str } from "./http.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { FREE_CODING_MODELS, isFreeCodingModel } from "./models.mjs"
import { resolveChatKey } from "./rh-key.mjs"
import { writeSession } from "./session.mjs"
import { currentCredential } from "./store.mjs"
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
  return FALLBACK_MODELS.map((id) => ({ id, name: modelName(id), context: 131_072, capabilities: {}, pricing: null, region }))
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
  if (!hint) return new Response(text, { status: response.status, headers: response.headers })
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
 */
export function createLoader({ region = DEFAULT_REGION, fetchImpl, directory, bridge = codingChat } = {}) {
  const base = regionBase(region)
  let cachedKey = ""
  let cachedWeb = ""

  async function credentials(getAuth) {
    const auth = (await getAuth?.()) ?? {}
    const stored = currentCredential(directory)
    const top = str(auth?.key ?? auth?.apiKey).trim()
    const webToken = str(stored?.webToken || (credentialKind(top) === "web" ? top : "")).trim()
    let apiKey = str(stored?.apiKey || (credentialKind(top) === "apiKey" ? top : "")).trim()
    if (!apiKey && cachedKey) apiKey = cachedKey
    if (webToken) cachedWeb = webToken
    return { webToken: webToken || cachedWeb, apiKey }
  }

  async function freshWebToken(token) {
    // 412/TOKEN_INVALID：RH 令牌按 epoch 轮换，本机浏览器里总有最新的（www 域优先）
    const candidate = pickBrowserToken()
    if (!candidate?.token || candidate.token === token) return null
    const verified = await verifyWebToken(candidate.token, { fetchImpl, timeoutMs: 12_000 })
    if (!verified.ok) return null
    writeSession(directory, { webToken: candidate.token, userId: verified.userId, name: verified.name })
    cachedWeb = candidate.token
    return candidate.token
  }

  async function ensureApiKey(webToken) {
    if (cachedKey) return cachedKey
    const resolved = await resolveChatKey(webToken, { fetchImpl })
    if (resolved.ok) {
      cachedKey = resolved.key
      writeSession(directory, { apiKey: resolved.key, chatKeySource: resolved.source })
      return resolved.key
    }
    return ""
  }

  return async (getAuth) => {
    const { webToken, apiKey } = await credentials(getAuth)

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
          return freeChatResponse({ model, body, init, webToken, fetchImpl, freshWebToken, bridge })
        }
        let key = apiKey
        if (!key && webToken) key = await ensureApiKey(webToken)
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
        cachedKey = key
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
function freeChatResponse({ model, body, init, webToken, fetchImpl, freshWebToken, bridge = codingChat }) {
  const entry = FREE_CODING_MODELS.find((item) => item.id === model)
  const providerId = entry?.upstreamProviderId ?? model
  const id = `chatcmpl-vibex-${Date.now().toString(36)}`
  let token = webToken
  if (!token) {
    const candidate = pickBrowserToken()
    token = candidate?.token ?? ""
  }
  if (!token) {
    return jsonResponse(401, { error: { message: "免费编码模型需要 VibeX 网页登录态：请先登录（一键导入本机登录态）。", code: "vibex_not_logged_in" } })
  }
  const messages = Array.isArray(body.messages) ? body.messages : []
  debugLog("freeChatRequest", { model, stream: body.stream === true, messages })
  const startedAt = Date.now()
  const runOnce = (tok, onDelta) =>
    bridge({ token: tok, messages, providerId, signal: init.signal, fetchImpl, timeoutMs: 180_000, onDelta })

function debugLog(kind, payload) {
  // VIBEX_DEBUG=1 时把免费通道请求写到 VIBEX_DEBUG_FILE（默认 magpie 配置目录 vibex-debug.log），排查用
  try {
    if (process.env.VIBEX_DEBUG !== "1") return
    const path = process.env.VIBEX_DEBUG_FILE || "C:/Users/c/.config/magpie/vibex-debug.log"
    appendFileSync(path, `${new Date().toISOString()} ${kind} ${JSON.stringify(payload)}\n`)
  } catch {
    // 调试日志失败不影响主流程
  }
}

function quotaHintResult(result) {
  return jsonResponse(result.reason === "quota" ? 429 : 502, {
    error: { message: str(result.error) || "VibeX 免费通道调用失败", type: "vibex_free_channel_error", code: result.code ?? null }
  })
}


  // 412 轮换重试：只在还没有吐出任何 delta 前做，避免流里重复内容
  const runWithRefresh = async (onDelta, onRetry) => {
    let result = await runOnce(token, onDelta)
    if (!result.ok && /412|TOKEN_INVALID|令牌/u.test(String(result.error))) {
      const refreshed = await freshWebToken?.(token)
      if (refreshed) {
        onRetry?.()
        result = await runOnce(refreshed, onDelta)
      }
    }
    return result
  }

  if (body.stream !== true) {
    return (async () => {
      const result = await runWithRefresh(null, null)
      debugLog("freeChatResult", { ok: result.ok, ms: Date.now() - startedAt, textLen: str(result.text).length, error: result.ok ? undefined : str(result.error) })
      if (!result.ok) return quotaHintResult(result)
      return jsonResponse(200, completionPayload({ id, model, text: str(result.text), usage: result.usage }))
    })()
  }

  // 流式：立即返回 SSE，delta 一到就推（首包秒回，不再等整段生成完）
  const encoder = new TextEncoder()
  const created = Math.floor(Date.now() / 1000)
  const chunk = (delta, finish = null, extra = {}) =>
    encoder.encode(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`)
  const stream = new ReadableStream({
    start(controller) {
      let open = true
      let pushedBuffer = ""
      const push = (data) => {
        if (open) controller.enqueue(data)
      }
      const close = () => {
        if (open) {
          open = false
          try {
            controller.close()
          } catch {
            // 已关闭
          }
        }
      }
      // 首帧 role 只在真正有内容时发：提前发空 role 帧会让 magpie provider test
      // 在 3ms 内假 ✓（没等到任何模型输出就判通过），掩盖上游错误。
      let roleSent = false
      const sendRole = () => {
        if (!roleSent) {
          roleSent = true
          push(chunk({ role: "assistant", content: "" }))
        }
      }
      ;(async () => {
        try {
          const onDelta = (piece) => {
            sendRole()
            pushedBuffer += str(piece)
            push(chunk({ content: str(piece) }))
          }
          const result = await runWithRefresh(onDelta, () => {
            if (pushedBuffer) {
              pushedBuffer = ""
              push(chunk({ content: "" }))
            }
          })
          if (!result.ok) {
            debugLog("freeChatResult", { ok: false, ms: Date.now() - startedAt, error: str(result.error) })
            push(encoder.encode(`data: ${JSON.stringify({ error: { message: str(result.error) || "VibeX 免费通道调用失败", type: "vibex_free_channel_error", code: result.code ?? null } })}\n\n`))
          } else {
            debugLog("freeChatResult", { ok: true, ms: Date.now() - startedAt, textLen: str(result.text).length, deltaLen: pushedBuffer.length })
            const finalText = str(result.text)
            // 兜底路径（没有任何 delta）或补齐漏掉的尾巴
            if (finalText) sendRole()
            if (finalText && !finalText.startsWith(pushedBuffer)) push(chunk({ content: finalText }))
            else if (finalText.length > pushedBuffer.length) push(chunk({ content: finalText.slice(pushedBuffer.length) }))
            push(chunk({}, "stop", { usage: openAiUsage(result.usage) }))
            push(encoder.encode(`data: [DONE]\n\n`))
          }
        } catch (error) {
          push(encoder.encode(`data: ${JSON.stringify({ error: { message: str(error?.message, String(error)), type: "vibex_free_channel_error" } })}\n\n`))
        }
        close()
      })()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
  })
}
