import { DEFAULT_REGION, PROVIDER_SDK, TEXT_ONLY, LLM_REGIONS } from "./context.mjs"
import { fetchCatalog, regionBase } from "./llm.mjs"

// config() 里的静态表：宁可保守，也不要写错模态/工具能力（写错就是静默失效）。
// 目录能拉到就用真实能力；拉不到用这份「文本 + 工具 + 流式」的保守档。
function staticTable(models) {
  const table = {}
  for (const model of models) {
    const vision = model.vision === true
    const audio = model.audioInput === true
    table[model.id] = {
      name: model.name || model.id,
      limit: { context: model.context || 131_072 },
      modalities: {
        input: ["text", ...(vision ? ["image"] : []), ...(audio ? ["audio"] : [])],
        output: ["text"]
      },
      attachment: vision || audio,
      reasoning: model.reasoning === true,
      tool_call: model.tools !== false
    }
  }
  return table
}

export function conservativeTable(ids) {
  const table = {}
  for (const id of ids) {
    table[id] = {
      name: id,
      limit: { context: 131_072 },
      modalities: { input: ["text"], output: ["text"] },
      attachment: false,
      reasoning: false,
      tool_call: true
    }
  }
  return table
}

/**
 * 写 provider 配置。用 ??= 只补缺，绝不覆盖用户在 magpie 里手改过的 provider 段。
 */
export function configureProvider(providerConfig, { models, region = DEFAULT_REGION, name, website, icon }) {
  if (!providerConfig || typeof providerConfig !== "object") return
  providerConfig.provider ??= {}
  const existing = providerConfig.provider.vibex && typeof providerConfig.provider.vibex === "object"
    ? providerConfig.provider.vibex
    : {}
  const table = staticTable(models ?? [])
  providerConfig.provider.vibex = {
    ...existing,
    name: existing.name || name,
    website: existing.website || website,
    icon: existing.icon || icon,
    npm: existing.npm || PROVIDER_SDK,
    api: existing.api || regionBase(region),
    models: { ...table, ...(existing.models ?? {}) }
  }
}

/**
 * 动态模型目录（provider.models）：一次请求拿到全部能力位，宿主据此决定要不要给工具/图片。
 * api.url 写死本区域网关：CN/HK 是两个独立域名，不能靠 baseURL 兜。
 */
export function modelEntries({ models, region = DEFAULT_REGION }) {
  const base = LLM_REGIONS[region] ?? regionBase(region)
  const entries = {}
  for (const model of models) {
    const vision = model.vision === true
    const audio = model.audioInput === true
    entries[model.id] = {
      id: model.id,
      name: model.name || model.id,
      api: { id: model.id, url: base, npm: PROVIDER_SDK },
      status: "active",
      capabilities: {
        reasoning: model.reasoning === true,
        attachment: vision || audio,
        // provider.models 里恒为 toolcall（config 静态表里才是 tool_call）
        toolcall: model.tools !== false,
        input: { ...TEXT_ONLY, image: vision, audio },
        output: { ...TEXT_ONLY }
      },
      limit: { context: model.context || 131_072 },
      ...(model.pricing ? { pricing: model.pricing } : {})
    }
  }
  return entries
}

export async function loadModels({ region = DEFAULT_REGION, fetchImpl, budgetMs = 4_000 } = {}) {
  const task = fetchCatalog({ region, fetchImpl }).catch(() => [])
  const budget = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), budgetMs)
    if (timer.unref) timer.unref()
  })
  const models = await Promise.race([task, budget])
  return models ?? task
}
