import { API, DEFAULT_REGION, FREE_CONTEXT_TOKENS, PROVIDER_SDK, TEXT_ONLY, LLM_REGIONS } from "./context.mjs"
import { bizCodeOf, vibexHeaders } from "./auth.mjs"
import { num, request, str } from "./http.mjs"
import { fetchCatalog, regionBase } from "./llm.mjs"

// 站内编码模型（lite 档）：走 VibeX 的 app-ws 通道，吃每日免费加权额度，不扣钱。
// 实测 2026-12-10：GET /vc/api/llm-providers 的 billing_tier=lite 五条；倍率 quota_token_multiplier。
// 这条通道是「AI 写代码」智能体，不支持 OpenAI 工具调用/图片输入，能力位如实写 false。
export const FREE_CODING_MODELS = [
  // 排序即 magpie「连接测试/默认探测」顺序：把实测最快的 DeepSeek 放第一，避免 23 秒探测超时
  // 1.5.0：context 不是上游标称窗口，而是本插件实际可送进 app-ws 的 60k 字符预算反推值。
  // 声明 1M 会让宿主的自动压缩永不触发，最后在 60k 字符处静默截断。
  { id: "free-deepseek-v4.1-flash", name: "Free·DeepSeek V4.1 Flash（0.5×）", context: FREE_CONTEXT_TOKENS, multiplier: 0.5 },
  { id: "free-qwen-3.8-flash-next", name: "Free·Qwen3.8 Flash Next（0.01×）", context: FREE_CONTEXT_TOKENS, multiplier: 0.01 },
  { id: "free-glm-5.2", name: "Free·GLM 5.2（0.5×）", context: FREE_CONTEXT_TOKENS, multiplier: 0.5 }, // 上游 display_model 是 glm-5.3-flash：展示名与 id 对齐，避免「id 说 5.2、名字说 5.3」误导
  { id: "free-qwen-3.8-max", name: "Free·Qwen3.8 Max（2×）", context: FREE_CONTEXT_TOKENS, multiplier: 2 },
  { id: "free-doubao-2.1-pro", name: "Free·Doubao 2.1 Pro（1×）", context: FREE_CONTEXT_TOKENS, multiplier: 1, upstreamProviderId: "0" }
]

const FREE_REGISTRY = (globalThis.__magpieVibexFreeModels ??= new Map())
const FREE_DISCOVERY_SLOT = "magpie.vibex.freeDiscovery"
const freeDiscovery = globalThis[FREE_DISCOVERY_SLOT] instanceof Map ? globalThis[FREE_DISCOVERY_SLOT] : (globalThis[FREE_DISCOVERY_SLOT] = new Map())
const FREE_DISCOVERY_TTL = 10 * 60_000
const FREE_DISCOVERY_FAIL_TTL = 30_000

export function registerFreeModels(models) {
  for (const model of Array.isArray(models) ? models : []) {
    if (model?.id) FREE_REGISTRY.set(str(model.id), model)
  }
  return [...FREE_REGISTRY.values()]
}

export function freeModelEntry(id) {
  const key = str(id)
  return FREE_REGISTRY.get(key) ?? FREE_CODING_MODELS.find((model) => model.id === key) ?? null
}

export function clearFreeRegistry() {
  FREE_REGISTRY.clear()
  freeDiscovery.clear()
}

function freeModelsFrom(json) {
  const candidates = [json, json?.items, json?.providers, json?.data, json?.data?.items, json?.data?.providers, json?.data?.list]
  const list = candidates.find((value) => Array.isArray(value)) ?? []
  return list
    .filter((item) => item && typeof item === "object")
    .filter((item) => {
      const tier = str(item.billing_tier ?? item.billingTier ?? item.tier).toLowerCase()
      const id = str(item.id ?? item.provider_id ?? item.llm_provider_id ?? item.providerId)
      return tier === "lite" || id.startsWith("free-")
    })
    .map((item) => {
      const id = str(item.id ?? item.provider_id ?? item.llm_provider_id ?? item.providerId)
      if (!id) return null
      const multiplier = num(item.quota_token_multiplier ?? item.multiplier ?? item.rate, 1)
      return {
        id,
        name: str(item.name ?? item.display_name ?? item.displayName) || id,
        context: FREE_CONTEXT_TOKENS,
        multiplier: multiplier > 0 ? multiplier : 1,
        upstreamProviderId: str(item.upstream_provider_id ?? item.provider_id ?? item.llm_provider_id) || id
      }
    })
    .filter(Boolean)
}

/**
 * 从 VibeX 站内目录发现 lite 档模型；失败/空目录回退静态表。
 * 调用方必须传网页令牌（API Key 账号没有站点目录权限）。
 */
export async function discoverFreeModels({ token, fetchImpl, timeoutMs = 4_000, force = false } = {}) {
  const key = str(token).slice(-24) || "anonymous"
  const hit = freeDiscovery.get(key)
  if (!force && hit && Date.now() - hit.at < (hit.ok ? FREE_DISCOVERY_TTL : FREE_DISCOVERY_FAIL_TTL)) {
    return hit.models
  }
  if (hit?.inflight) return hit.inflight
  const task = (async () => {
    const result = await request({
      url: `${API}/llm-providers`,
      headers: vibexHeaders(token),
      fetchImpl,
      timeoutMs
    })
    if (!result.ok) return []
    const models = freeModelsFrom(result.json)
    if (models.length) registerFreeModels(models)
    return models
  })()
    .catch(() => [])
    .then((models) => {
      freeDiscovery.set(key, { at: Date.now(), ok: models.length > 0, models })
      return models
    })
    .finally(() => {
      const current = freeDiscovery.get(key)
      if (current) delete current.inflight
    })
  freeDiscovery.set(key, { at: hit?.at ?? 0, ok: false, models: [], inflight: task })
  return task
}

export function isFreeCodingModel(id) {
  const key = str(id)
  return Boolean(freeModelEntry(key)) || key.startsWith("free-")
}

/** config() 静态表里的免费编码模型：目录拉不到时卡片里也能选到它们 */
export function freeCodingStaticTable() {
  const table = {}
  for (const model of FREE_CODING_MODELS) {
    table[model.id] = {
      name: model.name,
      free: true,
      limit: { context: model.context },
      modalities: { input: ["text"], output: ["text"] },
      attachment: false,
      reasoning: false,
      tool_call: false
    }
  }
  return table
}

/** 免费编码模型的目录条目（provider.models 用）：free=true 表示只消耗每日免费额度 */
// 1.3.2：region 必须透传。原来这里是 `LLM_REGIONS[DEFAULT_REGION]`，options.region="hk" 时
// 五个 free-* 模型仍打 cn 域名 —— HK 用户每次请求都跨域名，超时/错误各一半。
export function freeCodingEntries(region = DEFAULT_REGION, models = FREE_CODING_MODELS) {
  const entries = {}
  const base = LLM_REGIONS[region] ?? regionBase(region)
  // 动态目录可能只回部分 lite 模型；静态表是兜底集合，不能被一次不完整发现覆盖掉。
  const merged = new Map(FREE_CODING_MODELS.map((model) => [model.id, model]))
  for (const model of Array.isArray(models) ? models : []) {
    if (model?.id) merged.set(model.id, model)
  }
  for (const model of merged.values()) {
    entries[model.id] = {
      id: model.id,
      name: model.name,
      api: { id: model.id, url: base, npm: PROVIDER_SDK },
      status: "active",
      free: true,
      capabilities: {
        reasoning: false,
        attachment: false,
        toolcall: false,
        input: { ...TEXT_ONLY },
        output: { ...TEXT_ONLY }
      },
      // 上游未报 output 上限，不编造 limit.output（1.3.11）
      limit: { context: model.context },
      rate: model.multiplier
    }
  }
  return entries
}

function modalityOf(model, fallback) {
  const modalities = model?.modalities
  if (!modalities || typeof modalities !== "object") return fallback
  return {
    input: Array.isArray(modalities.input) ? modalities.input : fallback.input,
    output: Array.isArray(modalities.output) ? modalities.output : fallback.output
  }
}

// 1.3.13：宿主 MODALITIES 词表只有 text/image/audio/video/pdf 五词；上游 input_modalities 里的
// file/document 必须归一成 pdf 再进契约面（静态表/动态条目同源）。旧版原样透传上游词汇，
// 目录降级态这 5 个模型的 PDF 输入在宿主侧不按词表表态（可能回退 models.dev 投票）。
// 布尔位不受影响：boolBits 本就认 document/file/pdf 三词。
function hostModalities(modalities) {
  const norm = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((m) => (m === "file" || m === "document" ? "pdf" : m)))]
  return { input: norm(modalities?.input), output: norm(modalities?.output) }
}

function boolBits(modalities) {
  const has = (arr, ...names) => names.some((name) => arr.includes(name))
  const input = modalities?.input ?? []
  const output = modalities?.output ?? []
  return {
    // 1.3.14：attachment 判据补 pdf——hostModalities 把 file/document 归一成 pdf 后，
    // 纯 PDF 输入模型（["text","file"]）旧判据不认 pdf → attachment:false 静默关附件（回归）；
    // 上游直接报 pdf 的模型在 1.3.13 前同样漏判。五词表里 pdf 与 image/audio/video 同属附件。
    attachment: modalities.input.includes("image") || modalities.input.includes("audio") || modalities.input.includes("video") || modalities.input.includes("document") || modalities.input.includes("file") || modalities.input.includes("pdf"),
    input: {
      text: has(input, "text"), image: has(input, "image"), audio: has(input, "audio"),
      video: has(input, "video"), pdf: has(input, "document", "file", "pdf")
    },
    output: {
      text: has(output, "text"), image: has(output, "image"), audio: has(output, "audio"),
      video: has(output, "video"), pdf: has(output, "document", "file", "pdf")
    }
  }
}

// config() 里的静态表：宁可保守，也不要写错模态/工具能力（写错就是静默失效）。
// 目录能拉到就用真实能力；拉不到用这份「文本 + 工具 + 流式」的保守档。
function staticTable(models) {
  const table = {}
  for (const model of models) {
    const fallbackModalities = {
      // 1.3.12：输入侧镜像输出侧——权威 inputModalities 数组优先（旧版只从布尔标志重建，
      // toModelEntry 的 modalities 是布尔映射不是数组，modalityOf 永远落 fallback → 权威位丢失）。
      input: Array.isArray(model.inputModalities)
        ? model.inputModalities.slice()
        : ["text", ...(model.vision === true ? ["image"] : []), ...(model.audioInput === true ? ["audio"] : []), ...(model.video === true ? ["video"] : []), ...(model.document === true ? ["document"] : [])],
      output: [...(Array.isArray(model.outputModalities) ? model.outputModalities : ["text"])]
    }
    const modalities = hostModalities(modalityOf(model, fallbackModalities))
    const bits = boolBits(modalities)
    table[model.id] = {
      name: model.name || model.id,
      limit: { context: model.context || 131_072 },
      modalities,
      attachment: bits.attachment,
      reasoning: model.reasoning === true,
      tool_call: model.tools !== false
    }
  }
  return table
}

// 1.3.12：删除 conservativeTable——全库无调用方（死代码），1.3.11 的「未知目录 tool_call:false」
// 修在无人调用的函数里无生产效果；真实兜底路径是 fallbackCatalog（llm.mjs）→ staticTable。

/**
 * 写 provider 配置。用 ??= 只补缺，绝不覆盖用户在 magpie 里手改过的 provider 段。
 */
export function configureProvider(providerConfig, { models, region = DEFAULT_REGION, name, website, icon }) {
  if (!providerConfig || typeof providerConfig !== "object") return
  providerConfig.provider ??= {}
  const existing = providerConfig.provider.vibex && typeof providerConfig.provider.vibex === "object"
    ? providerConfig.provider.vibex
    : {}
  const table = { ...staticTable(models ?? []), ...freeCodingStaticTable() }
  // 1.3.2：`existing.api ||` 会让 region 选项对**已存在**的 provider 段永久失效——用户把 region 从
  // cn 改 hk 后 api 仍指 CN 网关（逐模型 api.url 能救，但 provider 级默认探测走的是这里）。
  // 只在「existing.api 是另一个已知区域的网关」时覆盖；自定义地址（自建反代）照旧尊重。
  const wantedApi = regionBase(region)
  const knownApis = Object.values(LLM_REGIONS)
  const api =
    typeof existing.api === "string" && existing.api && existing.api !== wantedApi && knownApis.includes(existing.api)
      ? wantedApi
      : existing.api || wantedApi
  providerConfig.provider.vibex = {
    ...existing,
    name: existing.name || name,
    website: existing.website || website,
    icon: existing.icon || icon,
    npm: existing.npm || PROVIDER_SDK,
    api,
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
    const baseModalities = {
      // 1.3.12：权威 inputModalities 数组优先（与 staticTable 同源，三层一致）。
      input: Array.isArray(model.inputModalities)
        ? model.inputModalities.slice()
        : ["text", ...(model.vision === true ? ["image"] : []), ...(model.audioInput === true ? ["audio"] : []), ...(model.video === true ? ["video"] : []), ...(model.document === true ? ["document"] : [])],
      output: [...(Array.isArray(model.outputModalities) ? model.outputModalities : ["text"])]
    }
    const modalities = hostModalities(modalityOf(model, baseModalities))
    const bits = boolBits(modalities)
    // 1.3.18：cost 逐侧走 bizCodeOf（契约6 未报省略不编造）——旧版 `Number(...) || 0` 在 pricing 存在
    // 但缺 input/output 金额（或金额为 []/false/" " 等畸形）时编造 cost:{input:0,output:0}，
    // 宿主把「未报单价」读成「免费」。只透传有限数字侧；两侧都未报则整个 cost 省略。
    // cost 仍为上游 CNY/1K 单价原样透传（仅供展示，不参与路由/倍率；单位语义见 docs/MODELS.md）。
    const costIn = bizCodeOf(model.pricing?.input?.amount ?? model.pricing?.input)
    const costOut = bizCodeOf(model.pricing?.output?.amount ?? model.pricing?.output)
    const cost = {
      ...(Number.isFinite(costIn) ? { input: costIn } : {}),
      ...(Number.isFinite(costOut) ? { output: costOut } : {})
    }
    entries[model.id] = {
      id: model.id,
      name: model.name || model.id,
      api: { id: model.id, url: base, npm: PROVIDER_SDK },
      status: "active",
      capabilities: {
        reasoning: model.reasoning === true,
        attachment: bits.attachment,
        // provider.models 里恒为 toolcall（config 静态表里才是 tool_call）
        toolcall: model.tools !== false,
        input: bits.input,
        output: bits.output
      },
      modalities,
      // 上游未报 output 上限，不编造 limit.output（1.3.11）
      limit: { context: model.context || 131_072 },
      ...(Number.isFinite(Number(model.rate)) ? { rate: Number(model.rate) } : {}),
      ...(Object.keys(cost).length > 0 ? { cost } : {})
    }
  }
  return entries
}

// 1.3.8：按 region 分键——旧版单值 lastCatalog 区域盲，先拉 CN 成功后请求 HK 预算超时
// 会回 CN 目录（region:"cn"），跨区域污染。
const lastCatalogByRegion = new Map()
export async function loadModels({ region = DEFAULT_REGION, fetchImpl, budgetMs = 4_000, signal, timeoutMs = 15_000 } = {}) {
  // 1.3.7：底层 fetchCatalog 透传取消信号并夹一个上限（旧版默认 20s 满超时、不接取消）；
  // 仍保留「预算超时后后台继续拉、拉到填缓存供下次用」的语义（timeoutMs > budgetMs）。
  const task = fetchCatalog({ region, fetchImpl, signal, timeoutMs }).catch(() => [])
  // 后台刷新：预算超时后目录仍继续拉，拉到就填缓存供下次用（不阻塞 config init）。
  task.then((m) => { if (m && m.length) lastCatalogByRegion.set(region, m) })
  const budget = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), budgetMs)
    if (timer.unref) timer.unref()
  })
  const models = await Promise.race([task, budget])
  if (models && models.length) { lastCatalogByRegion.set(region, models); return models }
  // 预算赢了：返回同步缓存（绝不返回未 settle 的 Promise，否则外层 await 继续等满 fetch 超时）。
  return lastCatalogByRegion.get(region) ?? []
}
