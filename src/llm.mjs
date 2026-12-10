import { DEFAULT_REGION, FALLBACK_MODELS, LLM_REGIONS, TEXT_ONLY } from "./context.mjs"
import { credentialKind } from "./auth.mjs"
import { pickFetch, request, str } from "./http.mjs"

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

/**
 * loader 只做三件事：选 baseURL / 判凭据类型 / 透传给宿主注入的 fetch。
 * 流式与非流式都原样透传（SSE 不读 body，二进制不聚合），错误由上游状态码表达。
 */
export function createLoader({ region = DEFAULT_REGION, fetchImpl } = {}) {
  const base = regionBase(region)
  return async (getAuth) => {
    const auth = (await getAuth?.()) ?? {}
    const key = str(auth?.key ?? auth?.apiKey).trim()
    const kind = credentialKind(key)

    if (!key) {
      return {
        baseURL: base,
        apiKey: "",
        fetch: async () =>
          jsonResponse(401, {
            error: {
              message: "还没登录 VibeX：请在 magpie 里点「登录」→ 填 RunningHub API Key（模型对话要用它）。",
              type: "invalid_request_error",
              code: "vibex_not_logged_in"
            }
          })
      }
    }

    if (kind === "web") {
      // VibeX 网页令牌（Rh-Accesstoken）只能调站点接口，调不了 LLM 网关（实测 APIKEY_USER_NOT_FOUND）。
      // 这种情况明确报错、并让宿主保留登录态（不把账号打死）：换成 API Key 就能用。
      return {
        baseURL: base,
        apiKey: "",
        fetch: async () =>
          jsonResponse(
            401,
            {
              error: {
                message:
                  "当前登录的是 VibeX 网页令牌（Rh-Accesstoken），它只能用于站点功能。模型对话需要 RunningHub API Key（企业级-共享）：https://www.runninghub.cn/user-center/api-key 复制后，在 magpie 里重新登录 VibeX 并选「RunningHub API Key」。",
                type: "invalid_request_error",
                code: "vibex_web_token_is_not_api_key"
              }
            },
            { "X-Magpie-Sign-In": "kept" }
          )
      }
    }

    return {
      baseURL: base,
      apiKey: key,
      fetch: async (input, init = {}) => {
        const doFetch = pickFetch(fetchImpl)
        const headers = new Headers(init.headers ?? {})
        if (!headers.has("authorization")) headers.set("authorization", `Bearer ${key}`)
        if (!headers.has("content-type")) headers.set("content-type", "application/json")
        return doFetch(input, { ...init, headers })
      }
    }
  }
}
