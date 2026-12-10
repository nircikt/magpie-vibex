import { API_KEY_PAGE, BALANCE_HINT, DEFAULT_REGION, LLM_REGIONS, OPENAPI, VIBEX_HOME } from "./context.mjs"
import { verifyWebToken } from "./auth.mjs"
import { pickFetch, request, str, num } from "./http.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { fetchCatalog } from "./llm.mjs"
import { apiKeyStatus, resetOpenapiKey, resolveChatKey } from "./rh-key.mjs"
import { readSession, writeSession } from "./session.mjs"
import { currentCredential } from "./store.mjs"
import { createVibexClient } from "./vibex.mjs"

const NOT_LOGGED_IN = {
  ok: false,
  error: "未登录 VibeX",
  hint: "在 magpie 里对 VibeX 点「登录」→ 选「一键导入本机登录态」（本机浏览器登录过 vibex.runninghub.cn 即可）。"
}

// 灵感广场一次返回 3765 条 / 4.7MB，且服务端忽略任何过滤参数（实测 q/search/page/limit 都无效），
// 所以只能拉一次、缓存、本地过滤。工具输出一律裁剪，避免把 4.7MB 塞进模型上下文。
const GALLERY_TTL = 5 * 60_000
const galleryCache = { at: 0, items: null, inflight: null }

function trimmed(item) {
  return {
    id: str(item.app_id),
    title: str(item.title || item.app_name),
    summary: str(item.summary || item.publish_summary).replace(/\s+/gu, " ").slice(0, 140),
    type: str(item.app_type),
    category: str(item.gallery_category),
    subcategory: str(item.gallery_subcategory),
    industry: str(item.gallery_industry),
    showcase: str(item.showcase_group) || undefined,
    score: num(item.recommend_score),
    pv: num(item.pv),
    favorites: num(item.favorite_users),
    author: str(item.author),
    authorBadge: str(item.author_badge_key) || undefined,
    remixable: item.remixable === true,
    createdAt: str(item.created_at).slice(0, 10) || undefined,
    url: str(item.publish_url) || `${VIBEX_HOME}/app-preview/${str(item.app_id)}/`
  }
}

async function galleryItems(client, { signal, fetchImpl } = {}) {
  const now = Date.now()
  if (galleryCache.items && now - galleryCache.at < GALLERY_TTL) return { ok: true, items: galleryCache.items, cached: true }
  if (galleryCache.inflight) return galleryCache.inflight
  galleryCache.inflight = (async () => {
    const result = await client.gallery(undefined, { timeout: 40_000 })
    if (!result.ok) return { ok: false, error: result.error, reason: result.reason }
    const items = Array.isArray(result.data?.items) ? result.data.items : []
    galleryCache.items = items
    galleryCache.at = Date.now()
    return { ok: true, items }
  })()
  try {
    return await galleryCache.inflight
  } finally {
    galleryCache.inflight = null
  }
}

export function clearGalleryCache() {
  galleryCache.at = 0
  galleryCache.items = null
  galleryCache.inflight = null
}

// RH 网页令牌按 epoch 轮换：旧 token 立刻 412 TOKEN_INVALID，而浏览器 leveldb 里总存着最新的。
// 这里就地取最新令牌 → 验真 → 写进插件自有会话缓存（不碰 magpie 的 plugin-auth.json）。
export async function refreshWebToken(ctx = {}) {
  const picked = pickBrowserToken(ctx.roots ? { roots: ctx.roots } : {})
  if (!picked?.token) return { ok: false, error: "本机浏览器里没有可用的 RunningHub 登录态" }
  const verified = await verifyWebToken(picked.token, { fetchImpl: ctx.fetchImpl, signal: ctx.signal })
  if (!verified.ok) return { ok: false, reason: verified.reason, error: verified.error }
  // C3：写进该账号自己的分会话（无账号作用域时 fp="" 走旧全局文件），不污染别的账号
  const fp = currentCredential(ctx.directory)?.fingerprint ?? ""
  writeSession(
    ctx.directory,
    {
      webToken: picked.token,
      userId: verified.userId,
      name: verified.name,
      chatKeySource: "local-refresh"
    },
    fp
  )
  return { ok: true, token: picked.token, verified }
}

function isAuthFailure(result) {
  if (!result || result.ok !== false) return false
  if (result.reason === "auth") return true
  // M7：只认确切的鉴权业务码（旧正则里的“已过期”会把 "model requires premium token expired"
  // 这类模型级错误误判成登录失效，触发无意义刷新+重跑）
  return /TOKEN_INVALID|TOKEN_MISSION|412/u.test(str(result.error))
}

function needToken(ctx = {}) {
  const credential = currentCredential(ctx.directory)
  if (!credential?.webToken) return { error: { ...NOT_LOGGED_IN, account: credential ?? null } }
  return { credential }
}

function clientFor(ctx = {}) {
  const { credential, error } = needToken(ctx)
  if (error) return { error }
  const client = createVibexClient({ token: credential.webToken, fetchImpl: ctx.fetchImpl, signal: ctx.signal })
  return { client, credential }
}

function fail(result) {
  return {
    ok: false,
    status: result.status,
    reason: result.reason,
    error: result.error,
    // M7：写操作只有「鉴权层拒了、可证明未执行」才允许重试
    ...(result.authRejected === true ? { authRejected: true } : {}),
    ...(result.reason === "auth" ? { hint: NOT_LOGGED_IN.hint } : {})
  }
}

function appBrief(app) {
  return {
    id: str(app.app_id),
    name: str(app.name),
    type: str(app.app_type),
    flow: str(app.flow) || undefined,
    status: str(app.status_cached) || undefined,
    llmProvider: str(app.llm_provider_id) || undefined,
    publishAccess: str(app.publish_access_mode) || undefined,
    publishSlug: str(app.publish_slug) || undefined,
    published: Boolean(app.publish_url || app.active_publish_snapshot_id),
    previewUrl: str(app.preview_url) || str(app.app_url) || undefined,
    publishUrl: str(app.publish_url) || undefined,
    capabilities: Array.isArray(app.enabled_capabilities) ? app.enabled_capabilities : undefined,
    createdAt: str(app.created_at).slice(0, 19) || undefined,
    updatedAt: str(app.updated_at).slice(0, 19) || undefined
  }
}

// ---------------------------------------------------------------- 账号 / 额度

async function toolAccount(ctx) {
  const credential = currentCredential(ctx?.directory)
  if (!credential) return { ...NOT_LOGGED_IN }
  const out = {
    ok: true,
    signedIn: Boolean(credential.webToken || credential.apiKey),
    user: credential.name || undefined,
    userId: credential.userId || undefined,
    plan: credential.plan || undefined,
    chatReady: credential.chatReady,
    chatKeySource: credential.chatKeySource || undefined,
    apiKeyPage: credential.chatReady ? undefined : API_KEY_PAGE
  }
  if (!credential.webToken) {
    out.site = { loggedIn: false, hint: "只有 RunningHub API Key：模型对话可用，站点功能需再点「一键导入本机登录态」。" }
    return out
  }
  const client = createVibexClient({ token: credential.webToken, fetchImpl: ctx.fetchImpl, signal: ctx.signal })
  const [wallet, lite, capability, coding] = await Promise.all([
    client.wallet(),
    client.liteUsage(),
    client.capabilities(),
    client.codingUsage({ days: 7 })
  ])
  if (!wallet.ok && wallet.reason === "auth") return { ...NOT_LOGGED_IN, expired: true }
  const walletData = wallet.ok ? wallet.data ?? {} : null
  const liteData = lite.ok ? lite.data ?? {} : null
  const codingData = coding.ok ? coding.data ?? {} : null
  out.site = {
    loggedIn: client ? true : false,
    capabilities: capability.ok ? capability.data : null,
    wallet: walletData
      ? {
          billingVersion: str(walletData.billing_version) || undefined,
          points: num(walletData.point_balance),
          unit: str(walletData.balance_unit) || undefined,
          cash: walletData.wallet_balance === null ? null : num(walletData.wallet_balance),
          currency: str(walletData.currency) || undefined,
          rhCoins: str(walletData.total_coin) || undefined,
          rechargeUrl: str(walletData.recharge_url) || undefined
        }
      : null,
    dailyQuota: liteData
      ? {
          tokensWeighted: num(liteData.tokens_weighted),
          limitWeighted: num(liteData.daily_token_limit_weighted),
          usedPercent:
            num(liteData.daily_token_limit_weighted) > 0
              ? Number(((num(liteData.tokens_weighted) / num(liteData.daily_token_limit_weighted)) * 100).toFixed(2))
              : null,
          costYuan: num(liteData.cost_yuan),
          resetAt: str(liteData.reset_at) || undefined
        }
      : null,
    codingUsage7d: codingData?.summary ?? null
  }
  return out
}

// ---------------------------------------------------------------- API Key（对话/OpenAPI 用）

// 全程只输出掩码：完整 key 只进插件会话缓存，绝不进模型上下文。
// L3：只露末 4 位（前 6 位也会泄漏 key 的公共前缀，够拼枚举线索）。
function keyPreview(key) {
  const value = str(key)
  return value.length > 10 ? `…${value.slice(-4)}` : "已保存"
}

async function toolApiKey(ctx, args = {}) {
  const credential = currentCredential(ctx?.directory)
  if (!credential?.webToken) return { ...NOT_LOGGED_IN }
  const fp = str(credential.fingerprint)
  const action = str(args.action || "status").toLowerCase()
  const opts = { fetchImpl: ctx.fetchImpl, signal: ctx.signal }
  if (action === "status") {
    const status = await apiKeyStatus(credential.webToken, opts)
    const session = readSession(ctx?.directory, fp)
    const saved = str(session.apiKey)
    if (!status.ok) return { ok: false, reason: status.reason, error: status.error, status: status.status }
    return {
      ...status,
      sessionKeySaved: Boolean(saved),
      sessionKeyPreview: saved ? keyPreview(saved) : null
    }
  }
  if (action === "create") {
    const resolved = await resolveChatKey(credential.webToken, opts)
    if (!resolved.ok) {
      return {
        ok: false,
        error: resolved.error,
        ...(resolved.needsReset
          ? { needsReset: true, hint: "个人 API Key 已存在但插件没存过完整值：确认要换新 key 时用 action=reset + confirm:true（旧 key 立即失效）。" }
          : {})
      }
    }
    writeSession(ctx?.directory, { apiKey: resolved.key, chatKeySource: resolved.source }, fp)
    return { ok: true, created: true, keyPreview: keyPreview(resolved.key), hint: "对话已可用" }
  }
  if (action === "reset") {
    if (args.confirm !== true) return { ok: false, error: "重置会让旧 API Key 立即失效", needConfirm: true }
    const reset = await resetOpenapiKey(credential.webToken, opts)
    if (!reset.ok) return { ok: false, error: reset.error, status: reset.status }
    writeSession(ctx?.directory, { apiKey: reset.key, chatKeySource: "auto:reset" }, fp)
    return { ok: true, reset: true, keyPreview: keyPreview(reset.key), hint: "对话已可用（旧 key 已失效）" }
  }
  return { ok: false, error: `不支持的 action: ${action}（status | create | reset）` }
}

// ---------------------------------------------------------------- 模型

async function toolModels(ctx, args = {}) {
  const region = str(args.region || DEFAULT_REGION).toLowerCase() === "hk" ? "hk" : "cn"
  const models = await fetchCatalog({ region, fetchImpl: ctx.fetchImpl })
  const wantReasoning = args.reasoning === true
  const wantTools = args.tools === true
  const wantVision = args.vision === true
  let list = models
  if (wantReasoning) list = list.filter((model) => model.reasoning)
  if (wantTools) list = list.filter((model) => model.tools)
  if (wantVision) list = list.filter((model) => model.vision)
  const query = str(args.query).toLowerCase()
  if (query) list = list.filter((model) => model.id.toLowerCase().includes(query))
  const limit = Math.min(Math.max(num(args.limit, 30) || 30, 1), 120)
  return {
    ok: true,
    region,
    baseUrl: LLM_REGIONS[region],
    total: models.length,
    matched: list.length,
    note: "这些是 RunningHub LLM 网关（OpenAI 兼容）的模型；对话需要企业级-共享 API Key。",
    models: list.slice(0, limit).map((model) => ({
      id: model.id,
      name: model.name,
      context: model.context,
      vision: model.vision,
      tools: model.tools,
      reasoning: model.reasoning,
      inputPrice: model.pricing?.input?.amount ?? undefined,
      outputPrice: model.pricing?.output?.amount ?? undefined,
      priceUnit: model.pricing?.input?.unit ?? undefined
    }))
  }
}

async function toolCodeModels(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const result = await client.llmProviders()
  if (!result.ok) return fail(result)
  const providers = Array.isArray(result.data?.providers) ? result.data.providers : []
  const tier = str(args.tier)
  const query = str(args.query).toLowerCase()
  const filtered = providers.filter((provider) => {
    if (tier && str(provider.billing_tier) !== tier) return false
    if (query) {
      const haystack = `${provider.id} ${provider.display_name} ${provider.display_model}`.toLowerCase()
      if (!haystack.includes(query)) return false
    }
    return true
  })
  const tiers = {}
  for (const provider of providers) {
    const key = str(provider.billing_tier) || "unknown"
    tiers[key] = (tiers[key] ?? 0) + 1
  }
  return {
    ok: true,
    total: providers.length,
    tiers,
    note: "VibeX 编码模型（写代码用哪个模型）。tier=lite 走免费额度，pro/custom 走 RunningHub API Key 计费。",
    models: filtered.map((provider) => ({
      id: str(provider.id),
      name: str(provider.display_name || provider.label),
      upstream: str(provider.display_model),
      tier: str(provider.billing_tier),
      quotaMultiplier: num(provider.quota_token_multiplier, 1),
      description: str(provider.description).slice(0, 120) || undefined,
      sortOrder: num(provider.sort_order)
    }))
  }
}

async function toolCapabilities(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appType = str(args.appType || args.app_type || "web")
  const result = await client.capabilitiesOptions({ app_type: appType })
  if (!result.ok) return fail(result)
  const data = result.data ?? {}
  const shape = (item) => ({
    name: str(item.name),
    label: str(item.label),
    description: str(item.description),
    default: item.default === true,
    required: str(item.kind) === "required" || item.locked === true,
    selectable: item.selectable !== false,
    conflicts: Array.isArray(item.conflicts) ? item.conflicts : undefined,
    version: str(item.version) || undefined
  })
  return {
    ok: true,
    appType: str(data.app_type) || appType,
    flow: str(data.flow) || appType,
    catalogVersion: str(data.catalog_version) || undefined,
    required: (data.required ?? []).map(shape),
    optional: (data.optional ?? []).map(shape)
  }
}

// ---------------------------------------------------------------- 项目

async function toolApps(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const result = await client.apps()
  if (!result.ok) return fail(result)
  const apps = (Array.isArray(result.data?.apps) ? result.data.apps : []).map(appBrief)
  const query = str(args.query).toLowerCase()
  const filtered = query ? apps.filter((app) => `${app.name} ${app.id}`.toLowerCase().includes(query)) : apps
  return {
    ok: true,
    total: apps.length,
    running: apps.filter((app) => app.status === "running").length,
    published: apps.filter((app) => app.published).length,
    apps: filtered.slice(0, Math.min(num(args.limit, 50) || 50, 200))
  }
}

async function toolAppCreate(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const name = str(args.name).trim() || "magpie 新项目"
  const appType = str(args.appType || args.app_type || "web")
  const body = { name, app_type: appType, flow: appType }
  if (args.llmProviderId) body.llm_provider_id = str(args.llmProviderId)
  const result = await client.createApp(body)
  if (!result.ok) {
    const extra = /FREE_PROJECT_LIMIT_REACHED/u.test(str(result.error))
      ? { hint: "免费档项目数到顶了：先删/发布一个旧项目，或升级会员。" }
      : undefined
    return { ...fail(result), ...(extra ?? {}) }
  }
  const app = result.data?.app ?? result.data ?? {}
  return {
    ok: true,
    app: appBrief(app),
    next: "项目创建后容器要冷启动十几秒；接着可以在 VibeX 网页里用自然语言让它写代码，或用 vibex_app_source 看源码。"
  }
}

async function toolAppAction(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  const action = str(args.action).toLowerCase()
  if (!appId) return { ok: false, error: "缺少 appId" }
  if (action === "start") {
    const result = await client.startApp(appId)
    return result.ok ? { ok: true, action, appId, data: result.data } : fail(result)
  }
  if (action === "delete") {
    if (args.confirm !== true) return { ok: false, error: "删除项目不可撤销：确认请传 confirm: true" }
    const result = await client.deleteApp(appId)
    return result.ok ? { ok: true, action, appId } : fail(result)
  }
  if (action === "llm-provider") {
    const providerId = str(args.llmProviderId || args.providerId)
    if (!providerId) return { ok: false, error: "切模型需要 llmProviderId（先用 vibex_code_models 查）" }
    const result = await client.setAppLlmProvider(appId, providerId)
    return result.ok ? { ok: true, action, appId, providerId, data: result.data } : fail(result)
  }
  return { ok: false, error: `不支持的 action: ${action}（start | stop | delete | llm-provider）` }
}

async function toolAppDetail(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "缺少 appId" }
  const [detail, capability, checkpoints] = await Promise.all([
    client.app(appId),
    client.appCapabilities(appId, "zh-CN"),
    client.checkpoints(appId)
  ])
  if (!detail.ok) return fail(detail)
  return {
    ok: true,
    app: appBrief(detail.data ?? {}),
    capabilities: capability.ok ? capability.data : null,
    checkpoints: checkpoints.ok
      ? (checkpoints.data?.checkpoints ?? []).slice(0, 20).map((item) => ({
          commit: str(item.commit).slice(0, 12),
          turn: num(item.turn),
          subject: str(item.subject || item.message).slice(0, 100) || undefined,
          at: str(item.created_at).slice(0, 19) || undefined
        }))
      : null
  }
}

async function toolAppSource(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "缺少 appId" }
  const path = str(args.path).trim()
  if (!path) {
    const tree = await client.sourceTree(appId)
    if (!tree.ok) return fail(tree)
    const entries = Array.isArray(tree.data?.entries) ? tree.data.entries : []
    const filter = str(args.query).toLowerCase()
    const list = filter ? entries.filter((item) => str(item.path).toLowerCase().includes(filter)) : entries
    return {
      ok: true,
      appId,
      roots: tree.data?.roots ?? [],
      total: entries.length,
      files: list.slice(0, Math.min(num(args.limit, 120) || 120, 400)).map((item) => ({
        path: str(item.path),
        size: num(item.size),
        readonly: item.readonly === true
      }))
    }
  }
  const file = await client.sourceFile(appId, path)
  if (!file.ok) return fail(file)
  const content = str(file.data?.content ?? (typeof file.data === "string" ? file.data : ""))
  const maxChars = Math.min(Math.max(num(args.maxChars, 20_000) || 20_000, 1_000), 120_000)
  return {
    ok: true,
    appId,
    path,
    size: num(file.data?.size, content.length),
    truncated: content.length > maxChars,
    content: content.slice(0, maxChars)
  }
}

async function toolPublish(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  const [policy, urlCapability] = await Promise.all([client.publishPolicy(), client.publishUrlCapabilities()])
  if (!appId) {
    return {
      ok: true,
      policy: policy.ok ? policy.data : null,
      urlCapability: urlCapability.ok ? urlCapability.data : null,
      hint: "发布要看单个项目：传 appId 查就绪度与 slug 可用性。"
    }
  }
  const [readiness, suggest] = await Promise.all([client.publishReadiness(appId), client.slugSuggest(appId)])
  const slug = str(args.slug).trim()
  const slugCheck = slug ? await client.slugCheck(appId, slug) : null
  return {
    ok: true,
    appId,
    policy: policy.ok ? policy.data : null,
    urlCapability: urlCapability.ok ? urlCapability.data : null,
    readiness: readiness.ok ? readiness.data : { error: readiness.error },
    slugSuggestion: suggest.ok ? suggest.data : null,
    ...(slugCheck ? { slugCheck: slugCheck.ok ? slugCheck.data : { error: slugCheck.error } } : {})
  }
}

// ---------------------------------------------------------------- 广场 / 活动

async function toolGallery(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const loaded = await galleryItems(client)
  if (!loaded.ok) return { ok: false, error: loaded.error }
  const query = str(args.query).toLowerCase()
  const category = str(args.category)
  const industry = str(args.industry)
  const sortKey = str(args.sort || "recommend").toLowerCase()
  let items = loaded.items
  if (category) items = items.filter((item) => str(item.gallery_category) === category)
  if (industry) items = items.filter((item) => str(item.gallery_industry) === industry)
  if (query) {
    items = items.filter((item) =>
      `${str(item.title)} ${str(item.summary)} ${str(item.author)} ${str(item.gallery_subcategory)}`
        .toLowerCase()
        .includes(query)
    )
  }
  const sorted = [...items]
  // 站点排序枚举：recommended/hot/updated/created/title（CONTRACT.md §4），映射到本地可用字段
  if (["new", "created"].includes(sortKey)) sorted.sort((left, right) => str(right.created_at).localeCompare(str(left.created_at)))
  else if (["updated"].includes(sortKey)) sorted.sort((left, right) => str(right.updated_at).localeCompare(str(left.updated_at)))
  else if (["hot", "pv"].includes(sortKey)) sorted.sort((left, right) => num(right.pv) - num(left.pv))
  else if (sortKey === "favorite") sorted.sort((left, right) => num(right.favorite_users) - num(left.favorite_users))
  else if (sortKey === "title") sorted.sort((left, right) => str(left.title).localeCompare(str(right.title), "zh-CN"))
  else sorted.sort((left, right) => num(right.recommend_score) - num(left.recommend_score))
  const limit = Math.min(Math.max(num(args.limit, 10) || 10, 1), 50)
  const categories = {}
  for (const item of loaded.items) {
    const key = str(item.gallery_category) || "unknown"
    categories[key] = (categories[key] ?? 0) + 1
  }
  return {
    ok: true,
    cached: loaded.cached === true,
    totalInGallery: loaded.items.length,
    matched: items.length,
    categories,
    items: sorted.slice(0, limit).map(trimmed)
  }
}

async function toolActivities(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const [active, surface] = await Promise.all([client.announcements(), client.announcementSurface()])
  const shapeAnnouncement = (item) =>
    item
      ? {
          id: str(item.id),
          title: str(item.title),
          body: str(item.body).replace(/\s+/g, " ").slice(0, 400),
          level: str(item.level || item.kind) || undefined,
          url: str(item.link || item.url || item.cta_url) || undefined,
          startsAt: str(item.start_at || item.starts_at).slice(0, 19) || undefined,
          endsAt: str(item.end_at || item.ends_at).slice(0, 19) || undefined
        }
      : null
  const loaded = await galleryItems(client)
  const ACTIVITY_WORDS = /活动|大赛|挑战|激励|征集|比赛|赛季|榜单|创作营/u
  const activityApps = loaded.ok
    ? loaded.items
        .filter((item) => str(item.showcase_group) === "recommended" || ACTIVITY_WORDS.test(str(item.title)))
        .sort((left, right) => num(right.official_recommend_score) - num(left.official_recommend_score))
        .slice(0, Math.min(num(args.limit, 20) || 20, 60))
        .map(trimmed)
    : []
  return {
    ok: true,
    announcement: active.ok ? shapeAnnouncement(active.data?.announcement) : { error: active.error },
    feed: surface.ok && Array.isArray(surface.data?.feed) ? surface.data.feed.map(shapeAnnouncement) : [],
    banner: surface.ok ? shapeAnnouncement(surface.data?.banner) : null,
    officialShowcase: loaded.ok
      ? loaded.items.filter((item) => str(item.showcase_group) === "recommended").slice(0, 50).map(trimmed)
      : [],
    activityApps,
    galleryError: loaded.ok ? undefined : loaded.error
  }
}

async function toolFavorites(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  const action = str(args.action || (appId ? "add" : "list")).toLowerCase()
  if (action === "add" || action === "remove") {
    if (!appId) return { ok: false, error: "收藏/取消收藏需要 appId" }
    const result = action === "add" ? await client.favorite(appId) : await client.unfavorite(appId)
    if (!result.ok) return fail(result)
    return { ok: true, action, appId }
  }
  const result = await client.favorites()
  if (!result.ok) return fail(result)
  const items = result.data?.items ?? []
  return { ok: true, total: items.length, items: items.slice(0, 50).map(trimmed) }
}

async function toolComments(ctx, args = {}) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "需要 appId" }
  const result = await client.comments(appId, { limit: Math.min(num(args.limit, 20) || 20, 50) })
  if (!result.ok) return fail(result)
  const items = Array.isArray(result.data?.items) ? result.data.items : []
  return {
    ok: true,
    appId,
    total: num(result.data?.total, items.length),
    items: items.map((item) => ({
      id: str(item.id),
      author: str(item.author || item.user_name),
      content: str(item.content).slice(0, 300),
      at: str(item.created_at).slice(0, 19) || undefined,
      replies: Array.isArray(item.replies) ? item.replies.length : undefined
    }))
  }
}

async function toolStats(ctx) {
  const { client, error } = clientFor(ctx)
  if (error) return error
  const [revenue, profile] = await Promise.all([client.revenue(), client.creatorProfile()])
  if (!revenue.ok && revenue.reason === "auth") return fail(revenue)
  return {
    ok: true,
    revenue: revenue.ok ? revenue.data : { error: revenue.error },
    creator: profile.ok ? profile.data : { error: profile.error }
  }
}

// ---------------------------------------------------------------- RunningHub OpenAPI（图像/视频）

// RunningHub OpenAPI v2 的业务错误都装在 HTTP 200 信封里（实测：errorCode=1007/806、code=1602），
// 必须在 result.ok 之后再判业务层，否则会假成功。
// 余额类错误（HTTP 429 insufficient_quota / 业务信封里的余额不足）：免费额度不覆盖按量计费。
function quotaHint(text) {
  return /insufficient_quota|insufficient|余额不足|余额|balance/u.test(str(text)) ? BALANCE_HINT : undefined
}

function openApiBizError(json) {
  const code = json?.errorCode ?? json?.code
  const message = str(json?.errorMessage ?? json?.msg)
  if (code === undefined || code === null || code === "") return null
  if (Number(code) === 0) return null
  const text = `${code} ${message}`.trim()
  return {
    ok: false,
    code: String(code),
    error: text,
    hint:
      quotaHint(text) ??
      (/APIKEY|API_KEY|806|1602/u.test(text)
        ? "API Key 无效或无模型 API 权限：先跑 vibex_api_key action=create（已存在则 action=reset + confirm:true），或到 https://www.runninghub.cn/user-center/api-key 手动复制企业级-共享 key。"
        : undefined)
  }
}

async function toolGenerate(ctx, args = {}) {
  const credential = currentCredential(ctx?.directory)
  if (!credential?.apiKey) {
    return {
      ok: false,
      error: "缺少 RunningHub API Key",
      hint: "先跑 vibex_api_key action=create 自动创建个人 key；或到 https://www.runninghub.cn/user-center/api-key 复制企业级-共享 key 后重新登录 VibeX。"
    }
  }
  const action = str(args.action || "submit").toLowerCase()
  const headers = { Authorization: `Bearer ${credential.apiKey}`, "content-type": "application/json" }
  if (action === "query") {
    const taskId = str(args.taskId || args.task_id).trim()
    if (!taskId) return { ok: false, error: "query 需要 taskId" }
    if (!/^\d+$/u.test(taskId)) return { ok: false, error: "taskId 必须是纯数字（RunningHub OpenAPI 约定，实测非数字直接 1007 parse failed）" }
    const result = await request({
      url: `${OPENAPI}/query`,
      method: "POST",
      headers,
      body: { taskId },
      timeoutMs: 40_000,
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal
    })
    if (!result.ok) return { ok: false, status: result.status, error: result.text.slice(0, 400), hint: quotaHint(result.text) }
    const biz = openApiBizError(result.json)
    if (biz) return biz
    const status = str(result.json?.status)
    return {
      ok: Boolean(status),
      taskId,
      status: status || "unknown",
      done: ["SUCCESS", "FAILED", "CANCEL"].includes(status),
      results: result.json?.results ?? result.json?.data ?? null,
      raw: status === "FAILED" ? result.json : undefined
    }
  }
  const endpoint = str(args.endpoint).trim()
  if (!endpoint) {
    return {
      ok: false,
      error: "submit 需要 endpoint（例如 rhart-image-n-pro/text-to-image），先用 vibex_models 或 RunningHub 文档选一个"
    }
  }
  const payload = args.input && typeof args.input === "object" ? args.input : {}
  const result = await request({
    url: `${OPENAPI}/${endpoint.replace(/^\/+/u, "")}`,
    method: "POST",
    headers,
    body: payload,
    timeoutMs: 45_000,
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal
  })
  if (!result.ok) {
    return {
      ok: false,
      status: result.status,
      error: result.text.slice(0, 400),
      hint:
        quotaHint(result.text) ??
        (result.status === 401
          ? "API Key 无效或无模型 API 权限：先跑 vibex_api_key action=create（已存在则 action=reset + confirm:true），或用企业级-共享 key。"
          : undefined)
    }
  }
  const taskId = str(result.json?.taskId || result.json?.task_id || result.data?.taskId)
  const biz = openApiBizError(result.json)
  if (biz) return biz
  return {
    ok: Boolean(taskId),
    endpoint,
    taskId: taskId || undefined,
    status: str(result.json?.status) || "submitted",
    next: taskId ? "用 action=query + taskId 轮询（建议 5 秒一次，别超过 30 分钟）" : undefined,
    raw: taskId ? undefined : result.json
  }
}

export const TOOL_DEFINITIONS = {
  account: {
    description:
      "查看 VibeX / RunningHub 账号状态：登录方式、余额（积分/RH币/现金）、今日 Lite 免费额度与消耗、7 天编码用量、站点能力开关。不返回任何凭据。",
    args: { type: "object", properties: {}, additionalProperties: false },
    execute: toolAccount
  },
  vibex_api_key: {
    description:
      "管理 RunningHub API Key（模型对话/OpenAPI 用）：status 查看账号上的 key（掩码）与插件是否已存完整 key；create 非破坏地创建个人 key（已存在则提示）；reset 重置个人 key（旧 key 立即失效，必须 confirm:true）。全程只输出掩码。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "create", "reset"], description: "默认 status" },
        confirm: { type: "boolean", description: "action=reset 时必须为 true（旧 key 立即失效）" }
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolApiKey
  },
  vibex_models: {
    description:
      "列出 RunningHub LLM 网关里可用的对话模型（OpenAI 兼容），可按关键词、是否需要思考/工具/看图过滤，含上下文长度与价格。",
    args: {
      type: "object",
      properties: {
        region: { type: "string", enum: ["cn", "hk"], description: "cn=国内网关，hk=海外网关（模型更多）" },
        query: { type: "string", description: "按模型 id 模糊过滤，如 qwen / claude / doubao" },
        reasoning: { type: "boolean", description: "只要支持思考的模型" },
        tools: { type: "boolean", description: "只要支持工具调用的模型" },
        vision: { type: "boolean", description: "只要支持看图的模型" },
        limit: { type: "integer", minimum: 1, maximum: 120, description: "返回条数，默认 30" }
      },
      additionalProperties: false
    },
    execute: toolModels
  },
  vibex_code_models: {
    description:
      "列出 VibeX 自己的编码模型目录（写网站/应用时用哪个模型）：档位 lite（免费额度）/pro/custom（按量），含上游模型 id 与额度倍率。",
    args: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["lite", "pro", "ultra", "custom"], description: "只看某个档位" },
        query: { type: "string", description: "按名称/上游 id 过滤" }
      },
      additionalProperties: false
    },
    execute: toolCodeModels
  },
  vibex_capabilities: {
    description:
      "列出 VibeX 项目可以配置的能力（RunningHub AIGC 生图生视频、RH-API LLM、AI 应用、RH 登录、Agent、Taste/GSAP/图表等设计能力），含必选/可选与冲突关系。",
    args: {
      type: "object",
      properties: {
        appType: { type: "string", enum: ["web", "mini_program", "custom"], description: "项目类型，默认 web" }
      },
      additionalProperties: false
    },
    execute: toolCapabilities
  },
  vibex_apps: {
    description: "列出我创建的 VibeX 项目：状态（running 等）、编码模型、预览地址、发布地址与已启用能力。",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "按项目名/id 过滤" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 50" }
      },
      additionalProperties: false
    },
    execute: toolApps
  },
  vibex_app_create: {
    description: "新建一个 VibeX 项目（网站/小程序/自定义）。会启动容器，返回项目 id 与预览地址。",
    args: {
      type: "object",
      properties: {
        name: { type: "string", description: "项目名" },
        appType: { type: "string", enum: ["web", "mini_program", "custom"], description: "默认 web" },
        llmProviderId: { type: "string", description: "编码模型 id（先用 vibex_code_models 查，如 free-deepseek-v4.1-flash）" }
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolAppCreate
  },
  vibex_app_action: {
    description: "对 VibeX 项目执行动作：start 启动容器 / delete 删除（不可撤销，要 confirm:true）/ llm-provider 切换编码模型。VibeX 没有独立的「停止」接口（容器由平台托管）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id（app-…）" },
        action: { type: "string", enum: ["start", "delete", "llm-provider"] },
        llmProviderId: { type: "string", description: "action=llm-provider 时必填" },
        confirm: { type: "boolean", description: "删除时必须为 true" }
      },
      required: ["appId", "action"],
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolAppAction
  },
  vibex_app_detail: {
    description: "查看单个 VibeX 项目的详情：项目元数据、已启用能力、历史检查点（可以据此回滚版本）。",
    args: {
      type: "object",
      properties: { appId: { type: "string", description: "项目 id" } },
      required: ["appId"],
      additionalProperties: false
    },
    execute: toolAppDetail
  },
  vibex_app_source: {
    description: "浏览 VibeX 项目源码：不带 path 时返回源码树（可按关键词过滤），带 path 时返回该文件内容（自动截断）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id" },
        path: { type: "string", description: "文件路径，如 app/src/App.tsx；不传则列目录树" },
        query: { type: "string", description: "列树时按路径关键词过滤" },
        limit: { type: "integer", minimum: 1, maximum: 400, description: "列树条数，默认 120" },
        maxChars: { type: "integer", minimum: 1000, maximum: 120000, description: "读文件时最大字符数，默认 20000" }
      },
      required: ["appId"],
      additionalProperties: false
    },
    execute: toolAppSource
  },
  vibex_publish: {
    description: "发布相关：发布配额（免费档可公开几个）、发布就绪度、域名模式能力、slug 建议与可用性检查。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id（可选；不传只返回全局发布策略）" },
        slug: { type: "string", description: "想用的二级域名前缀，传了就检查可用性" }
      },
      additionalProperties: false
    },
    execute: toolPublish
  },
  vibex_gallery: {
    description:
      "搜索 VibeX 灵感广场（3700+ 个已发布作品）：按关键词/分类/行业过滤并按推荐、最新、浏览量或收藏数排序。这是找同类作品与运营活动的主入口。",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "关键词（标题/简介/作者/子分类）" },
        category: {
          type: "string",
          enum: ["creative_design", "practical_tools", "games", "business_website", "learning_education", "marketing_promotion", "other"]
        },
        industry: {
          type: "string",
          enum: ["short_drama", "culture_entertainment", "design", "ecommerce", "games", "advertising", "lifestyle", "office", "education", "social", "sports", "other"]
        },
        sort: { type: "string", enum: ["recommend", "hot", "updated", "created", "title", "favorite"], description: "排序（对齐站点枚举），默认 recommend" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "返回条数，默认 10" }
      },
      additionalProperties: false
    },
    execute: toolGallery
  },
  vibex_activities: {
    description:
      "查看 VibeX 全部运营活动与公告：站内公告（active/feed/banner）、官方推荐位（showcase）、以及标题含活动/大赛/挑战/激励字样的活动页。",
    args: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 60, description: "活动条目上限，默认 20" } },
      additionalProperties: false
    },
    execute: toolActivities
  },
  vibex_favorites: {
    description: "我收藏的 VibeX 作品列表；传 appId + action=add/remove 收藏或取消收藏。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "作品 id（app-…）" },
        action: { type: "string", enum: ["list", "add", "remove"], description: "默认 list" }
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolFavorites
  },
  vibex_comments: {
    description: "查看某个 VibeX 作品下的评论（作者、内容、时间）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "作品 id" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "默认 20" }
      },
      required: ["appId"],
      additionalProperties: false
    },
    execute: toolComments
  },
  vibex_stats: {
    description: "创作者数据：发布作品的浏览量/激励金额/加价分成，以及创作者资料与徽章。",
    args: { type: "object", properties: {}, additionalProperties: false },
    execute: toolStats
  },
  vibex_generate: {
    description:
      "用 RunningHub OpenAPI 跑图像/视频模型（任务型）：action=submit 传 endpoint + input 提交任务拿 taskId，action=query 用 taskId 查状态与结果。需要企业级-共享 API Key。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["submit", "query"], description: "默认 submit" },
        endpoint: { type: "string", description: "模型 endpoint，如 rhart-image-n-pro/text-to-image" },
        input: { type: "object", description: "模型入参，如 {prompt, aspectRatio, resolution}", additionalProperties: true },
        taskId: { type: "string", description: "action=query 时的任务 id" }
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolGenerate
  }
}

export function buildTools(ctx = {}) {
  const tools = {}
  for (const [name, definition] of Object.entries(TOOL_DEFINITIONS)) {
    tools[name] = {
      description: definition.description,
      args: definition.args,
      // 宿主的 ctx（abort/directory/fetch）必须透传：abort 是 55s 硬超时信号
      async execute(args = {}, hostCtx = {}) {
        const merged = { ...ctx, ...hostCtx }
        if (merged.abort && !merged.signal) merged.signal = merged.abort
        const result = await definition.execute(merged, args)
        if (!isAuthFailure(result)) return result
        // M7：写工具（建项目/删项目/收藏/提交任务/改 key）只有「鉴权层明确拒绝、可证明首个请求
        // 未执行」时才允许刷新后重跑；网络中断/5xx/无标记的 auth 失败一律不重跑，防重复写。
        if (definition.writes === true && !(result.reason === "auth" && result.authRejected === true)) return result
        // RH 令牌按 epoch 轮换：先从本机浏览器就地刷新一次，成功才重跑（只重试一次）
        const doRefresh = typeof merged.refreshWebToken === "function" ? merged.refreshWebToken : refreshWebToken
        const refreshed = await doRefresh(merged)
        if (!refreshed?.ok) return result
        const second = await definition.execute(merged, args)
        if (second?.ok === false) {
          return {
            ...second,
            hint: [str(second.hint), "已尝试从本机浏览器刷新登录态后重试，仍失败；请在浏览器里重新登录 RunningHub 后再试。"]
              .filter(Boolean)
              .join(" ")
          }
        }
        return second
      }
    }
  }
  return tools
}
