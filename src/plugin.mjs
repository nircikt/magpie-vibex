import { DEFAULT_REGION, MAX_CONCURRENCY, PROVIDER, PROVIDER_ICON, PROVIDER_NAME, PROVIDER_WEBSITE } from "./context.mjs"
import { createLoader, fetchCatalog } from "./llm.mjs"
import { methodsHook, optionApiKey } from "./methods.mjs"
import { configureProvider, freeCodingEntries, loadModels, modelEntries } from "./models.mjs"
import { buildTools } from "./tools.mjs"
import { usageHook } from "./usage.mjs"

/**
 * 一张卡片装下 VibeX：
 *   provider —— RunningHub LLM 网关（OpenAI 兼容）的对话模型
 *   auth     —— 四条快速登录路径（本机导入 / SSO / 网页令牌 / API Key）
 *   usage    —— 每日 Lite 额度 + RunningHub 积分
 *   tool     —— 站点全部功能：项目、源码、发布、广场、活动、收藏、评论、数据、OpenImage/Video
 *
 * options（plugins.json 里这条的 options）：
 *   region      cn | hk                  LLM 网关区域，默认 cn
 *   rhApiKey    常驻 RunningHub API Key   不想在登录里粘时用
 *   fetch       宿主注入的 fetch（Bun 下别自己抓 globalThis.fetch）
 */
export function createVibexPlugin(options = {}, fetchImpl) {
  const region = String(options.region ?? "").toLowerCase() === "hk" ? "hk" : DEFAULT_REGION
  const doFetch = options.fetch ?? fetchImpl
  const presetKey = optionApiKey(options)

  return {
    config: async (providerConfig) => {
      // 目录拉不到也不影响登录：静态表至少保证卡片里有模型可选。
      const models = await loadModels({ region, fetchImpl: doFetch, budgetMs: 4_000 })
      configureProvider(providerConfig, {
        models,
        region,
        name: PROVIDER_NAME,
        website: PROVIDER_WEBSITE,
        icon: PROVIDER_ICON
      })
    },

    auth: {
      provider: PROVIDER,
      icon: PROVIDER_ICON,
      maxConcurrency: MAX_CONCURRENCY,
      methods: methodsHook({ options: { ...options, rhApiKey: presetKey }, fetchImpl: doFetch }),
      loader: createLoader({ region, fetchImpl: doFetch, directory: options.directory, timeoutMs: options.timeoutMs }),
      usage: usageHook({ fetchImpl: doFetch })
    },

    provider: {
      id: PROVIDER,
      models: async () => ({
        ...freeCodingEntries(),
        ...modelEntries({ models: await fetchCatalog({ region, fetchImpl: doFetch }), region })
      })
    },

    tool: buildTools({ fetchImpl: doFetch })
  }
}
