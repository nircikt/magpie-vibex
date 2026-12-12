import { API_KEY_PAGE, BALANCE_HINT, DEFAULT_REGION, LLM_REGIONS, OPENAPI, VIBEX_HOME } from "./context.mjs"
import { newerWebToken, verifyWebToken } from "./auth.mjs"
import { request, str, num, numMs } from "./http.mjs"
import { checkUploadSource } from "./upload-guard.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { fetchCatalog } from "./llm.mjs"
import { readFile } from "node:fs/promises"
import { basename, extname, isAbsolute, resolve as resolvePath } from "node:path"
import { apiKeyStatus, resetOpenapiKey, resolveChatKey } from "./rh-key.mjs"
import { ensureFreshWeb } from "./renew.mjs"
import { readSession, writeSession } from "./session.mjs"
import { currentCredential } from "./store.mjs"
import { createVibexClient } from "./vibex.mjs"
import { invalidateAppsCache, capMap } from "./ws-bridge.mjs"

const NOT_LOGGED_IN = {
  ok: false,
  error: "未登录 VibeX",
  hint: "在 magpie 里对 VibeX 点「登录」→ 选「一键导入本机登录态」（本机浏览器登录过 vibex.runninghub.cn 即可）。"
}

// 灵感广场一次返回 3765 条 / 4.7MB，且服务端忽略任何过滤参数（实测 q/search/page/limit 都无效），
// 所以只能拉一次、缓存、本地过滤。工具输出一律裁剪，避免把 4.7MB 塞进模型上下文。
// 缓存挂 globalThis（参照 ws-bridge）：网关与 GUI 双份加载共享同一份，4.7MB 不再拉两次。
const GALLERY_TTL = 5 * 60_000
const galleryCache = (globalThis.__magpieVibexGalleryCache ??= { at: 0, items: null, inflight: null })

// 厂商未报的数字（undefined/null/非有限数）一律省略，绝不填 0（G/N5 铁律）：
// 新版积分账号不回 point_balance，填 0 会被误判「余额耗尽」。
function optNum(value) {
  if (value === undefined || value === null) return undefined
  const parsed = num(value, Number.NaN)
  return Number.isFinite(parsed) ? parsed : undefined
}

// P2：generate 的 results/raw 可能是 base64 图像/音频或大数组，整块进模型上下文会爆。
// 超过上限就截断成预览 + 大小标记，绝不原样透出大字节。
function capPayload(value, maxChars = 8_000) {
  if (value === null || value === undefined) return value
  let text
  try { text = JSON.stringify(value) } catch { return { error: "结果无法序列化" } }
  if (text.length <= maxChars) return value
  return { truncated: true, size: text.length, preview: text.slice(0, maxChars), hint: "结果过大已截断；完整结果请到 RunningHub 控制台查看。" }
}

function trimmed(item) {
  return {
    id: str(item.app_id),
    // 1.3.8：与 appBrief 一致补 appId 别名——gallery/favorites 条目下游参数（favorites add/remove、
    // comments、remix）全叫 appId，只回 id 会让模型转述时传错键。
    appId: str(item.app_id),
    title: str(item.title || item.app_name),
    summary: str(item.summary || item.publish_summary).replace(/\s+/gu, " ").slice(0, 140),
    type: str(item.app_type),
    category: str(item.gallery_category),
    subcategory: str(item.gallery_subcategory),
    industry: str(item.gallery_industry),
    showcase: str(item.showcase_group) || undefined,
    // 1.3.3：未报的数字用 optNum 省略（num 会填 0 —— 0 分会显示成「踩」，0 次浏览会被当成「没人用」）
    score: optNum(item.recommend_score),
    pv: optNum(item.pv),
    favorites: optNum(item.favorite_users),
    author: str(item.author),
    authorBadge: str(item.author_badge_key) || undefined,
    remixable: item.remixable === true,
    createdAt: str(item.created_at).slice(0, 10) || undefined,
    url: str(item.publish_url) || `${VIBEX_HOME}/app-preview/${str(item.app_id)}/`
  }
}

// 调用方自己的 signal 与共享 promise 竞速：取消只影响本调用方，不连带共享 fetch。
function raceSignal(promise, signal, onAbort) {
  // 1.3.3：ctx 里的取消句柄不一定是真 AbortSignal（框架包装/假对象，只有 aborted 字段）。
  // 没有事件接口就当「不可取消」，别在 addEventListener 上抛掉整次工具调用。
  if (!signal || typeof signal.addEventListener !== "function") return promise
  if (signal.aborted) return Promise.resolve(onAbort())
  return new Promise((resolve, reject) => {
    const handleAbort = () => resolve(onAbort())
    signal.addEventListener("abort", handleAbort, { once: true })
    promise.then(
      (value) => {
        // 1.3.14：鸭子 signal 可能只有 addEventListener 没有 removeEventListener（同 ws-bridge
        // 1.3.13 修过的挂死类）——非可选调用在 resolve 前抛 → raceSignal 永不 settle、工具挂到 55s。
        signal.removeEventListener?.("abort", handleAbort)
        resolve(value)
      },
      (error) => {
        signal.removeEventListener?.("abort", handleAbort)
        reject(error)
      }
    )
  })
}

async function galleryItems(client, { signal, fetchImpl } = {}) {
  const now = Date.now()
  if (galleryCache.items && now - galleryCache.at < GALLERY_TTL) return { ok: true, items: galleryCache.items, cached: true }
  if (!galleryCache.inflight) {
    // 共享 fetch 只带内部 40s 超时、不带任何调用方 signal：A 取消不连带 B（跨账号共享 inflight）。
    const sharedClient = createVibexClient({ token: client.token, fetchImpl })
    galleryCache.inflightOwner = client.token
    galleryCache.inflight = (async () => {
      try {
        const result = await sharedClient.gallery(undefined, { timeout: 40_000 })
        // 1.3.9：gallery 不走 fail()，429 的 status/retryAfter 旧版在此丢失——补透传。
        // 1.3.16：gallery 共享腿 auth 结果必须透传 authRejected——否则 activities 作品流腿 auth
        // 虽 ok:false reason:auth，却缺 authRejected，与 stats/revenue/surface 腿口径漂移（契约4）。
        if (!result.ok) return { ok: false, error: result.error, reason: result.reason, status: result.status, ...(result.authRejected === true ? { authRejected: true } : {}), ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}) }
        const items = Array.isArray(result.data?.items) ? result.data.items : []
        // 1.3.2：正常广场是 3700+ 条，空数组只可能是上游异常/字段改名。原来无条件写缓存，
        // 于是一次坏响应把「广场为空」钉死 5 分钟（后续 gallery/activities 全空且 ok:true）。
        if (items.length === 0) {
          return { ok: false, reason: "http", error: "广场返回空列表（上游异常或字段漂移：预期 items[] 非空），未写入缓存，请稍后重试" }
        }
        galleryCache.items = items
        galleryCache.at = Date.now()
        return { ok: true, items }
      } finally {
        galleryCache.inflight = null
      }
    })()
  }
  const inflight = galleryCache.inflight
  const owner = galleryCache.inflightOwner
  const shared = await raceSignal(inflight, signal, () => ({
    ok: false,
    reason: "cancelled",
    error: "调用已取消（广场拉取仍在后台进行并写入缓存，下次调用直接命中）"
  }))
  // 1.3.13：auth 失败不跨账号共享（广场是公共数据，成功缓存仍全局共享）——加入方令牌与创建方
  // 不同且共享结果是 auth 时用自己的令牌重发，避免有效账号继承过期账号的 auth 失败、
  // 触发无谓的 refresh_token 轮换，重试又加入对方新 inflight 持续失败。
  if (!shared.ok && shared.reason === "auth" && owner !== client.token) {
    const ownClient = createVibexClient({ token: client.token, fetchImpl, signal })
    const own = await ownClient.gallery(undefined, { timeout: 40_000 })
    if (!own.ok) {
      // 1.3.16：同 R15-A 共享腿 auth 分支，自备令牌重发失败也要透传 authRejected（契约4）。
      return { ok: false, error: own.error, reason: own.reason === "aborted" ? "cancelled" : own.reason, ...(own.authRejected === true ? { authRejected: true } : {}), status: own.status, ...(own.retryAfter ? { retryAfter: own.retryAfter } : {}) }
    }
    const items = Array.isArray(own.data?.items) ? own.data.items : []
    if (items.length === 0) {
      return { ok: false, reason: "http", error: "广场返回空列表（上游异常或字段漂移：预期 items[] 非空），未写入缓存，请稍后重试" }
    }
    galleryCache.items = items
    galleryCache.at = Date.now()
    return { ok: true, items }
  }
  return shared
}

export function clearGalleryCache() {
  galleryCache.at = 0
  galleryCache.items = null
  galleryCache.inflight = null
}

// RH 网页令牌按 epoch 轮换：旧 token 立刻 412 TOKEN_INVALID，而浏览器 leveldb 里总存着最新的。
// 这里就地取最新令牌 → 验真 → 写进插件自有会话缓存（不碰 magpie 的 plugin-auth.json）。
export async function refreshWebToken(ctx = {}) {
  // C3：写进该账号自己的分会话（无账号作用域时 fp="" 走旧全局文件），不污染别的账号
  const credential = currentCredential(ctx.directory, ctx.accountKey)
  const fp = credential?.fingerprint ?? ""
  // 1.3.1：服务端续期优先（/uc/token/refresh，refresh_token 48h 窗口）——不需要浏览器、不需要用户操作。
  // 旧版只扫浏览器，导致「refresh_token 明明有效」时也报「浏览器里没有登录态」，文案误导。
  const scopedSession = readSession(ctx.directory, fp || undefined)
  // 1.3.7：seed 用 newerWebToken 择优（会话旧令牌不得压过账号记录里的新令牌，与 store/llm/plugin 同源）。
  const scopeToken = newerWebToken(str(scopedSession.webToken).trim(), str(credential?.webToken).trim())
  // 1.3.7：续期透传取消信号与剩余预算（包装层算好的 refreshTimeout 旧版只用在验真上，
  // ensureFreshWeb 拿不到 → 双域默认可挂 24s，宿主 55s abort 后仍在跑）。failInfo 区分终局/瞬态。
  const failInfo = {}
  // 1.3.9：续期链多腿（serverRefresh 双域 + access 回落 + verifyWebToken）旧版各拿全额 ctx.timeoutMs，
  // 最坏 3× 穿预算（探针 timeoutMs1500 实测 3003ms）。按总预算分摊：每腿 ≤ 预算/3，验真吃剩余。
  const totalBudget = numMs(ctx.timeoutMs, 12_000)
  const refreshDeadline = Date.now() + totalBudget
  const legMs = Math.max(1_000, Math.floor(totalBudget / 3))
  if (scopeToken) {
    const renewed = await ensureFreshWeb(ctx.directory, {
      webToken: scopeToken,
      // 只传真正的 refresh_token（缺失时 ensureFreshWeb 内部回落 scopeToken）
      refreshToken: str(scopedSession.refreshToken).trim(),
      fp: fp || undefined,
      userId: str(credential?.userId ?? "") || str(scopedSession.userId ?? ""),
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal,
      timeoutMs: legMs,
      force: true,
      failInfo
    })
    if (renewed && renewed !== scopeToken) return { ok: true, token: renewed, source: "server-refresh" }
  }
  const picked = pickBrowserToken(ctx.roots ? { roots: ctx.roots } : {})
  if (!picked?.token) {
    // 1.3.7：只有服务端明确拒绝（终局 auth）才说「均失效」；网络/超时是瞬态，别误导用户重登。
    const why = !scopeToken
      ? "本账号没有可续的网页令牌"
      : failInfo.reason === "auth"
        ? "令牌与 refresh_token 均失效"
        : "服务端续期瞬时失败（网络/上游），稍后会自动重试"
    return {
      ok: false,
      error: `服务端续期被拒（${why}），本机浏览器里也没有可用的 RunningHub 登录态`
    }
  }
  const verified = await verifyWebToken(picked.token, { fetchImpl: ctx.fetchImpl, signal: ctx.signal, timeoutMs: Math.max(1_000, refreshDeadline - Date.now()), light: true })
  if (!verified.ok) return { ok: false, reason: verified.reason, error: verified.error }
  // R6/N4：有账号作用域时强制验归属——浏览器里可能登录的是 B，绝不能把 B 的令牌写进 A 的分会话
  // （与 llm.freshWebToken 同判据：双方 userId 必须已知且相等）。无作用域（fp=""）才放行全局兜底。
  const expected = str(credential?.userId ?? "")
  const got = str(verified.userId ?? "")
  if (fp && (!expected || !got || expected !== got)) {
    return { ok: false, reason: "auth", error: "本机浏览器登录态与当前账号不一致，已拒绝刷新（避免串号烧错账号额度）" }
  }
  const saved = writeSession(
    ctx.directory,
    {
      webToken: picked.token,
      userId: verified.userId,
      name: verified.name,
      chatKeySource: "local-refresh"
    },
    fp
  )
  if (!saved?.ok) return { ok: false, error: `刷新令牌写盘失败：${saved?.error ?? "未知错误"}` }
  return { ok: true, token: picked.token, verified }
}

function isAuthFailure(result) {
  if (!result || result.ok !== false) return false
  if (result.reason === "auth") return true
  // M7：只认确切的鉴权业务码（旧正则里的“已过期”会把 "model requires premium token expired"
  // 这类模型级错误误判成登录失效，触发无意义刷新+重跑）
  // P3：412 只认「码前缀」形态（412 后紧跟冒号，如 "412: TOKEN_INVALID"），避免命中 appId/计数里的 "412"（app-412、1412）。
  return /TOKEN_INVALID|TOKEN_MISSION/u.test(str(result.error)) || /(?:^|[^\d])412\s*:/u.test(str(result.error))
}

function needToken(ctx = {}, accountKey) {
  const credential = currentCredential(ctx.directory, accountKey)
  if (!credential?.webToken) {
    // P0：未登录分支绝不把完整凭据对象塞进返回体——apiKey/webToken 是明文密钥，进模型上下文即泄漏。
    // 只回白名单身份字段（账号键/用户 id/昵称/套餐/对话就绪），供模型判断该登录哪个账号。
    const account = credential
      ? { accountKey: credential.accountKey, userId: credential.userId, name: credential.name, plan: credential.plan, chatReady: credential.chatReady }
      : null
    return { error: { ...NOT_LOGGED_IN, account } }
  }
  return { credential }
}

function clientFor(ctx = {}, args = {}) {
  const { credential, error } = needToken(ctx, str(args.account_key).trim() || undefined)
  if (error) return { error }
  // 1.3.13：单次超时按剩余预算钳制——刷新后重跑只把 budgetMs 传给 execute，publish/generate
  // 自己消费，站点客户端却一律默认 30s：首次慢 + 刷新耗掉大半预算后重跑挂死请求可超 55s 墙钟
  // （旧版只能靠宿主 abort 兜底）。现在每个 call 自己在剩余预算内 timeout 收口。
  const timeoutMs = Math.max(1_000, Math.min(30_000, num(ctx.budgetMs, 30_000)))
  const client = createVibexClient({ token: credential.webToken, fetchImpl: ctx.fetchImpl, signal: ctx.signal, timeoutMs })
  return { client, credential }
}

// 1.3.2：失败分支统一取错误文本。http.mjs 的 network/timeout/aborted 早退体**没有 text 字段**，
// 直接 `result.text.slice(...)` 会抛 TypeError（工具崩溃、宿主只看到内部错误、且诱导模型重试=重复扣费）。
function errText(result, cap = 400) {
  return str(result?.text).slice(0, cap) || str(result?.error).slice(0, cap) || "上游请求失败（无错误体）"
}

// 1.3.2：提交类写操作的「结果未知」语义——POST 已发出但没读到响应（超时/断网/取消），
// 上游可能已经建了任务并扣费，必须让调用方先核对而不是无脑重试。
function ambiguousOf(result) {
  const reason = str(result?.reason)
  // 1.3.7：502/503/504 经代理回包时上游可能已执行（旧 key 已失效/任务已建），同样「结果未知」。
  // 1.3.9：扩到任何 5xx 与 408（CONTRACT §2.1 delete 要求任何 5xx/网络错查 deletion-status 兜底）——
  // 500/524 同样可能已执行，旧版只认 502-504 会诱导重提 delete/重复写。
  if (reason === "http" && (Number(result?.status) >= 500 || Number(result?.status) === 408)) return true
  // 1.3.8：DELETE 上游显式「删除结果未知/进行中」业务码（CONTRACT.md APP_DELETE_RESULT_UNKNOWN 等）——
  // 旧版只认传输层，200 信封带这些码被当普通失败重提 delete（可能产生第二个删除 job）。
  if (/APP_DELETE_RESULT_UNKNOWN|APP_DELETING|APP_DELETE_PENDING/u.test(str(result?.error))) return true
  return reason === "timeout" || reason === "network" || reason === "aborted"
}

// 1.3.3：结果未知时统一附带的标记。旧版只在 generate submit 上带，其余写操作（评论、建项目、
// 删项目）结果未知时模型会当成普通失败重试 —— 重复发表/重复建项目/白扣额度。
function ambiguousFields(result) {
  return ambiguousOf(result)
    ? { ambiguous: true, hint: "提交结果未知，先核对再重试（上游可能已经执行并扣费）" }
    : {}
}

// 1.3.2：appId 形状校验。encodeURIComponent("..") 仍是 ".."，URL 规范化会把
// /vc/api/apps/.. 改写成 /vc/api/ —— 请求实际打到另一个端点（实测 appId=".." 时 DELETE 落到 /vc/api/）。
// 上游真实 id 形如 app-601b8d00affc4c0487e401c2cc372802，这里只放行该字符集。
const APP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
function badAppId(appId) {
  if (APP_ID_RE.test(appId)) return null
  return {
    ok: false,
    error: `appId 形状不合法：${String(appId).slice(0, 64)}（应形如 app-601b8d00affc4c0487e401c2cc372802，不能含 . / \\ 空格 或为空）`
  }
}

function fail(result) {
  return {
    ok: false,
    status: result.status,
    reason: result.reason,
    error: result.error,
    // M7：写操作只有「鉴权层拒了、可证明未执行」才允许重试
    ...(result.authRejected === true ? { authRejected: true } : {}),
    // 1.3.8：透传 429 Retry-After——vibex.call 已产出 retryAfter，旧版 fail() 丢弃，
    // 13 个站点工具拿不到等待指引 → 立即重试 → 更多 429（1.3.7 透传对工具层是死接线）。
    ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}),
    ...(result.reason === "auth" ? { hint: NOT_LOGGED_IN.hint } : {})
  }
}

// 1.3.15（R15-B）：站点创建响应可为 app / data.app / data / 顶层 app 对象。
// 必须拿到有效 app_id 才报成功；200 空对象意味着 POST 可能已执行，保留 ambiguous 禁止盲目重提。
function createdAppOf(data) {
  const app = data?.app ?? data?.data?.app ?? data?.data ?? data
  return app && typeof app === "object" && !Array.isArray(app) && APP_ID_RE.test(str(app.app_id)) ? app : null
}
function missingCreatedApp(action) {
  return { ok: false, reason: "shape", ambiguous: true, error: `${action} 响应未返回有效 app_id（形状漂移），提交结果未知`, hint: "先用 apps 或 VibeX 网页核对是否已创建；不要直接重提 POST（可能重复创建项目）" }
}

function appBrief(app) {
  return {
    // 1.3.2：同时给 appId——下游 app_detail/app_source/app_action/publish/favorites/comments
    // 的参数名都是 appId，只回 id 会让模型把 id 当别的字段，转述时传错键。
    id: str(app.app_id),
    appId: str(app.app_id),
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

async function toolAccount(ctx, args = {}) {
  const credential = currentCredential(ctx?.directory, str(args.account_key).trim() || undefined)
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
  // 1.3.15（R15-C）：account 直建客户端此前漏掉 clientFor 同款预算钳制——四腿各吃 30s 默认超时，
  // ctx.budgetMs 被穿透（探针 budgetMs=2000 实测墙钟 4001ms）。与 clientFor 同源钳制。
  const accountTimeoutMs = Math.max(1_000, Math.min(30_000, num(ctx.budgetMs, 30_000)))
  const client = createVibexClient({ token: credential.webToken, fetchImpl: ctx.fetchImpl, signal: ctx.signal, timeoutMs: accountTimeoutMs })
  const [wallet, lite, capability, coding] = await Promise.all([
    client.wallet(),
    client.liteUsage(),
    client.capabilities(),
    client.codingUsage({ days: 7 })
  ])
  // 1.3.2：鉴权失败要走 fail()（带 reason:"auth"），否则 NOT_LOGGED_IN 里没有 reason，
  // 包装层的 isAuthFailure 认不出来 → 令牌被轮换后 account 只会说「未登录，去浏览器导入」，
  // 明明服务端续期可用（1.3.0）却永远不触发。
  // 1.3.13：取消统一收口 ok:false reason:cancelled（对齐 gallery）——旧版 aborted 落进 errors[]
  // 仍报 ok:true degraded，把「已取消」表述成「部分数据不可用但成功」。
  if (ctx.signal?.aborted || [wallet, lite, capability, coding].some((leg) => leg.reason === "aborted")) {
    return { ok: false, reason: "cancelled", error: "已取消" }
  }
  // 1.3.13：四腿任一 auth 即自愈——旧版只查 wallet 腿，wallet 恰好正常而其余腿 412 时
  // 报 ok:true signedIn:true degraded，包装层见 ok:true 不刷新。
  const authLeg = [wallet, lite, capability, coding].find((leg) => !leg.ok && leg.reason === "auth")
  if (authLeg) return { ...fail({ ...authLeg, reason: "auth" }), expired: true }
  // 1.3.3：其余子请求（5xx/超时/形状漂移）不能静默变成 null 还报 ok:true ——
  // 用户会看到「余额 null」并以为账号余额为零，排障时也看不出是上游挂了。
  const errors = []
  if (!wallet.ok) errors.push(`钱包：${str(wallet.error)}`)
  if (!lite.ok) errors.push(`Lite 额度：${str(lite.error)}`)
  if (!capability.ok) errors.push(`能力清单：${str(capability.error)}`)
  if (!coding.ok) errors.push(`编码用量：${str(coding.error)}`)
  const walletData = wallet.ok ? wallet.data ?? {} : null
  const liteData = lite.ok ? lite.data ?? {} : null
  const codingData = coding.ok ? coding.data ?? {} : null
  out.site = {
    loggedIn: true,
    ...(errors.length > 0 ? { degraded: true, errors, hint: "部分站点数据不可用（null 表示没取到，不是 0）" } : {}),
    capabilities: capability.ok ? capability.data : null,
    // 厂商未报的数字字段一律省略（optNum），绝不填 0：新版计费账号不回 point_balance 等旧字段
    wallet: walletData
      ? {
          billingVersion: str(walletData.billing_version) || undefined,
          points: optNum(walletData.point_balance),
          unit: str(walletData.balance_unit) || undefined,
          cash: walletData.wallet_balance === null ? null : optNum(walletData.wallet_balance),
          currency: str(walletData.currency) || undefined,
          rhCoins: str(walletData.total_coin) || undefined,
          rechargeUrl: str(walletData.recharge_url) || undefined
        }
      : null,
    dailyQuota: liteData
      ? (() => {
          const used = optNum(liteData.tokens_weighted)
          const limit = optNum(liteData.daily_token_limit_weighted)
          return {
            tokensWeighted: used,
            limitWeighted: limit,
            usedPercent:
              used !== undefined && limit !== undefined && limit > 0
                ? Number(((used / limit) * 100).toFixed(2))
                : undefined,
            costYuan: optNum(liteData.cost_yuan),
            resetAt: str(liteData.reset_at) || undefined
          }
        })()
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
  const credential = currentCredential(ctx?.directory, str(args.account_key).trim() || undefined)
  if (!credential?.webToken) return { ...NOT_LOGGED_IN }
  const fp = str(credential.fingerprint)
  const action = str(args.action || "status").toLowerCase()
  // 1.3.15（R15-C）：api_key 三动作直连 UC 此前各吃 15s/20s 默认超时，ctx.budgetMs 被穿透
  // （探针 budgetMs=2000 实测墙钟 4004ms）。按剩余预算钳制（上限取 rh-key 最大默认 20s）。
  const opts = { fetchImpl: ctx.fetchImpl, signal: ctx.signal, timeoutMs: Math.max(1_000, Math.min(20_000, num(ctx.budgetMs, 20_000))) }
  if (action === "status") {
    const status = await apiKeyStatus(credential.webToken, opts)
    const session = readSession(ctx?.directory, fp)
    const saved = str(session.apiKey)
    // 1.3.2：走 fail() 而不是手拼——status 是只读请求，412 时鉴权层已拒、可证明未执行，
    // 带上 authRejected 包装层才会刷新令牌后重跑（否则「读 key 状态」在轮换后永远失败）。
    if (!status.ok) return fail(status)
    return {
      ...status,
      sessionKeySaved: Boolean(saved),
      sessionKeyPreview: saved ? keyPreview(saved) : null
    }
  }
  if (action === "create") {
    const resolved = await resolveChatKey(credential.webToken, opts)
    if (!resolved.ok) {
      // 1.3.5：走 fail() 保留 reason/authRejected（create 幂等，鉴权拒绝可安全重跑），
      // 不再手拼对象把标记剥掉；needsReset 提示照旧。
      // 1.3.8：create 是唯一缺 ambiguous 的写操作——超时/断网/502-504 上游可能已建 key，
      // 完整 key 只回一次随未读响应永久丢失；盲重试 create 命中 301 会诱导破坏性 reset。
      const amb = ambiguousFields(resolved)
      return {
        ...fail(resolved),
        ...amb,
        ...(resolved.needsReset
          ? { needsReset: true, hint: "个人 API Key 已存在但插件没存过完整值：确认要换新 key 时用 action=reset + confirm:true（旧 key 立即失效）。" }
          : amb.ambiguous
            ? { hint: "API Key 可能已在上游创建且完整值已随未读响应丢失：先 action=status 核对，再决定是否 reset（reset 会让旧 key 立即失效）。" }
            : {})
      }
    }
    const saved = writeSession(ctx?.directory, { apiKey: resolved.key, chatKeySource: resolved.source }, fp)
    if (!saved?.ok) {
      // P1：完整 key 上游只回一次，写盘失败必须如实报错（否则 ok:true 假成功 → key 永久丢失）。
      return { ok: false, error: `API Key 已创建但写盘失败：${saved?.error ?? "未知错误"}。请用 action=reset + confirm:true 重新生成并保存。`, keyPreview: keyPreview(resolved.key) }
    }
    return { ok: true, created: true, keyPreview: keyPreview(resolved.key), hint: "对话已可用" }
  }
  if (action === "reset") {
    if (args.confirm !== true) return { ok: false, error: "重置会让旧 API Key 立即失效", needConfirm: true }
    const reset = await resetOpenapiKey(credential.webToken, opts)
    // 1.3.6：走 fail() 保留 reason/status/hint（旧版手拼对象把 412 的 reason:auth 剥掉，与 create 不一致）；
    // 结果未知标 ambiguous——上游可能已执行：旧 key 已立即失效、新 key 没读到，绝不能引导无脑再 reset。
    if (!reset.ok) {
      const amb = ambiguousFields(reset)
      return {
        ...fail(reset),
        ...amb,
        ...(amb.ambiguous ? { hint: "旧 API Key 可能已失效而新 key 未读到：先到 RunningHub 控制台核对，再决定是否重新 reset。" } : {})
      }
    }
    const saved = writeSession(ctx?.directory, { apiKey: reset.key, chatKeySource: "auto:reset" }, fp)
    if (!saved?.ok) {
      // P1：旧 key 已在上游立即失效，新 key 没落盘 = 凭据净丢失，绝不能报 ok:true「对话已可用」。
      return { ok: false, error: `旧 API Key 已失效，但新 key 写盘失败：${saved?.error ?? "未知错误"}。请立即再用 action=reset + confirm:true 重新生成。`, keyPreview: keyPreview(reset.key) }
    }
    return { ok: true, reset: true, keyPreview: keyPreview(reset.key), hint: "对话已可用（旧 key 已失效）" }
  }
  return { ok: false, error: `不支持的 action: ${action}（status | create | reset）` }
}

// ---------------------------------------------------------------- 模型

async function toolModels(ctx, args = {}) {
  const region = str(args.region || DEFAULT_REGION).toLowerCase() === "hk" ? "hk" : "cn"
  // 透传宿主取消信号（ctx.abort 已在包装层合并成 ctx.signal）：已取消就不再拉目录
  const models = await fetchCatalog({ region, fetchImpl: ctx.fetchImpl, signal: ctx.signal })
  const wantReasoning = args.reasoning === true
  const wantTools = args.tools === true
  const wantVision = args.vision === true
  const wantVideo = args.video === true
  const wantDocument = args.document === true
  const wantWebSearch = args.webSearch === true
  const wantStructured = args.structuredOutputs === true
  const wantContextCache = args.contextCache === true
  let list = models
  if (wantReasoning) list = list.filter((model) => model.reasoning)
  if (wantTools) list = list.filter((model) => model.tools)
  if (wantVision) list = list.filter((model) => model.vision)
  if (wantVideo) list = list.filter((model) => model.video)
  if (wantDocument) list = list.filter((model) => model.document)
  if (wantWebSearch) list = list.filter((model) => model.webSearch)
  if (wantStructured) list = list.filter((model) => model.structuredOutputs)
  if (wantContextCache) list = list.filter((model) => model.contextCache)
  const query = str(args.query).toLowerCase()
  if (query) list = list.filter((model) => model.id.toLowerCase().includes(query))
  const limit = Math.min(Math.max(num(args.limit, 30) || 30, 1), 120)
  // 1.3.2：目录拉失败时 fetchCatalog 会回退写死的静态表并打 fellBack 标记，原先工具层不转出，
  // 于是模型把编造的 context/tools 当权威去选模型（选到不存在的能力）。如实标记。
  const degraded = models[Symbol.for("magpie.fellBack")] === true
  return {
    ok: true,
    region,
    baseUrl: LLM_REGIONS[region],
    total: models.length,
    matched: list.length,
    ...(degraded
      ? {
          degraded: true,
          warning: "这是插件内置的静态兜底目录（拉动态目录失败，已缓存 30s）：模型 id 可能已下架，context/tools 是估计值；除 tools 外的能力位（vision/video/document/webSearch/structuredOutputs/contextCache/reasoning）均为未知、按 false 处理——按这些能力过滤得到的空集不代表真实无支持。稍后重试或到 RunningHub 控制台核对。"
        }
      : {}),
    // 1.3.11：这些是网关对话 id，不是站内编码 llmProviderId——两个 id 空间不同，明确指引防误填。
    note: "这些是 RunningHub LLM 网关（OpenAI 兼容）的模型；个人 API Key 即可对话（企业级-共享 key 也可）。此处 id 不是编码模型的 llmProviderId——app_create/switchCodingModel 请用 code_models 工具查到的 id。",
    models: list.slice(0, limit).map((model) => ({
      id: model.id,
      name: model.name,
      context: model.context,
      vision: model.vision,
      tools: model.tools,
      reasoning: model.reasoning,
      video: model.video,
      document: model.document,
      webSearch: model.webSearch,
      structuredOutputs: model.structuredOutputs,
      contextCache: model.contextCache,
      inputModalities: model.inputModalities,
      outputModalities: model.outputModalities,
      inputPrice: model.pricing?.input?.amount ?? undefined,
      outputPrice: model.pricing?.output?.amount ?? undefined,
      priceUnit: model.pricing?.input?.unit ?? undefined
    }))
  }
}

async function toolCodeModels(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const result = await client.llmProviders()
  if (!result.ok) return fail(result)
  const providers = Array.isArray(result.data?.providers) ? result.data.providers : []
  // 1.3.13：键缺失（undefined）≠ 空数组——上游形状漂移时 0 不代表真实为空，如实标 degraded。
  // 1.3.15（R15-G）：非数组形状（对象/字符串等）同样不是「真实为空」——旧版只判 undefined，
  // providers:{} 被静默当空表 ok:true total:0 无 degraded（探针实测）。统一按「非数组即漂移」。
  const shapeDrift = !Array.isArray(result.data?.providers)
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
    ...(shapeDrift ? { degraded: true } : {}),
    note: shapeDrift
      ? "上游未返回 providers 数组（键缺失或形状漂移），0 不代表真实无模型；请稍后重试或改用 models 工具。"
      : "VibeX 编码模型（写代码用哪个模型）。tier=lite 走免费额度，pro/custom 走 RunningHub API Key 计费。",
    models: filtered.map((provider) => ({
      id: str(provider.id),
      name: str(provider.display_name || provider.label),
      upstream: str(provider.display_model),
      tier: str(provider.billing_tier),
      // 1.3.13：optNum 铁律——未报一律省略。旧版 num(…,1) 把「未报倍率」编造成「无倍率」，
      // num(sort_order) 把未报编造成 0，都是计费/排序语义的数据编造。
      ...(optNum(provider.quota_token_multiplier) !== undefined ? { quotaMultiplier: optNum(provider.quota_token_multiplier) } : {}),
      description: str(provider.description).slice(0, 120) || undefined,
      ...(optNum(provider.sort_order) !== undefined ? { sortOrder: optNum(provider.sort_order) } : {})
    }))
  }
}

async function toolCapabilities(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const action = str(args.action || "options").toLowerCase()
  if (action === "set") {
    // CONTRACT.md §2.8 / CA@305940 `Hm`：PUT /apps/{id}/capabilities {enabled, expected_config_revision}
    const appId = str(args.appId || args.app_id).trim()
    if (!appId) return { ok: false, error: "保存能力需要 appId" }
    { const bad = badAppId(appId); if (bad) return bad }
    if (!Array.isArray(args.enabled)) {
      return { ok: false, error: "保存能力需要 enabled（能力名数组，可为空数组=只保留必选；先用 app_detail 查当前配置）" }
    }
    const revision = optNum(args.expectedConfigRevision)
    if (revision === undefined) {
      return { ok: false, error: "保存能力需要 expectedConfigRevision（先用 app_detail 查 config_revision，防并发覆盖）" }
    }
    const enabled = args.enabled.map((name) => str(name).trim()).filter(Boolean)
    // 1.3.7：保存能力会覆盖项目当前配置（可能停用付费/生图生视频能力）——破坏性写须显式确认（契约 §2.8）。
    if (args.confirm !== true) {
      return {
        ok: false,
        needConfirm: true,
        error: "保存能力会覆盖项目当前配置：确认请传 confirm:true（先用 app_detail 查 config_revision 与现有 enabled）",
        preview: { appId, enabled, expectedConfigRevision: revision }
      }
    }
    const result = await client.setAppCapabilities(appId, enabled, revision)
    // 1.3.7：PUT 结果未知（超时/断网/5xx）可能已覆盖配置，标 ambiguous 防无脑重试。
    if (!result.ok) return { ...fail(result), ...ambiguousFields(result) }
    return { ok: true, action, appId, enabled, data: result.data }
  }
  if (action !== "options") return { ok: false, error: `不支持的 action: ${action}（options | set）` }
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
    // 1.3.2：形状守卫——上游把数组改成对象（字段漂移）时 .map 会抛 TypeError
    required: (Array.isArray(data.required) ? data.required : []).map(shape),
    optional: (Array.isArray(data.optional) ? data.optional : []).map(shape)
  }
}

// ---------------------------------------------------------------- 项目

async function toolApps(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const result = await client.apps()
  if (!result.ok) return fail(result)
  const apps = (Array.isArray(result.data?.apps) ? result.data.apps : []).map(appBrief)
  // 1.3.13：键缺失（undefined）≠ 空数组——形状漂移如实标 degraded，0 不代表真实无项目。
  // 1.3.15（R15-G）：非数组形状同样按漂移处理（旧版只判 undefined，apps:{} 静默空表）。
  const shapeDrift = !Array.isArray(result.data?.apps)
  const query = str(args.query).toLowerCase()
  const filtered = query ? apps.filter((app) => `${app.name} ${app.id}`.toLowerCase().includes(query)) : apps
  // 1.3.7：带 query 过滤时回 matched（过滤命中数），并支持 offset 翻页（对齐 favorites/comments）。
  const limit = Math.min(Math.max(num(args.limit, 50) || 50, 1), 200)
  const offset = Math.max(num(args.offset, 0) || 0, 0)
  return {
    ok: true,
    total: apps.length,
    ...(shapeDrift ? { degraded: true, note: "上游未返回 apps 数组（键缺失或形状漂移），0 不代表真实无项目。" } : {}),
    ...(query ? { matched: filtered.length } : {}),
    running: apps.filter((app) => app.status === "running").length,
    published: apps.filter((app) => app.published).length,
    offset,
    hasMore: offset + limit < filtered.length,
    apps: filtered.slice(offset, offset + limit)
  }
}

async function toolAppCreate(ctx, args = {}) {
  const { client, credential, error } = clientFor(ctx, args)
  if (error) return error
  const name = str(args.name).trim() || "magpie 新项目"
  const appType = str(args.appType || args.app_type || "web")
  const body = { name, app_type: appType, flow: appType }
  if (args.llmProviderId) body.llm_provider_id = str(args.llmProviderId)
  // 1.3.10：创建时直接带上能力开关 / 钉住的出口 IP。
  // 旧路只有「先建 → 再 PATCH」两步，中间那次 PATCH 要带版本号，并发写入会 409 乐观锁失败，
  // 且失败后项目已经建好、能力却没开，调用方容易误以为创建失败而重复建项目（白占免费配额）。
  const caps = Array.isArray(args.enabled_capabilities)
    ? args.enabled_capabilities
    : Array.isArray(args.capabilities)
      ? args.capabilities
      : null
  if (caps) {
    const clean = caps.map((item) => str(item).trim()).filter(Boolean).slice(0, 16)
    if (clean.length) body.enabled_capabilities = clean
  }
  const pinned = str(args.pinnedHostIp || args.pinned_host_ip).trim()
  if (pinned) {
    // 只接受 IP 字面量：这条会写进项目配置影响域名解析，别把任意字符串透传给上游。
    if (!/^[0-9a-fA-F:.]{3,64}$/u.test(pinned)) {
      return { ok: false, error: `pinnedHostIp 不是合法 IP 字面量：${pinned.slice(0, 60)}` }
    }
    body.pinned_host_ip = pinned
  }
  const result = await client.createApp(body)
  if (!result.ok) {
    const extra = /FREE_PROJECT_LIMIT_REACHED/u.test(str(result.error))
      ? { hint: "免费档项目数到顶了：先删/发布一个旧项目，或升级会员。" }
      : undefined
    // 1.3.3：结果未知（超时/断网）可能已经建好了项目，必须让模型先核对再重试
    return { ...fail(result), ...(extra ?? {}), ...ambiguousFields(result) }
  }
  const app = createdAppOf(result.data)
  // POST 已成功响应，即使形状漂移也可能改变列表；作废缓存后 fail-closed 并保留结果未知。
  invalidateAppsCache(credential.webToken)
  if (!app) return missingCreatedApp("创建项目")
  return {
    ok: true,
    app: appBrief(app),
    next: "项目创建后容器要冷启动十几秒；接着可以在 VibeX 网页里用自然语言让它写代码，或用 app_source 工具看源码。"
  }
}

async function toolAppAction(ctx, args = {}) {
  const { client, credential, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  const action = str(args.action).toLowerCase()
  if (!appId) return { ok: false, error: "缺少 appId" }
  { const bad = badAppId(appId); if (bad) return bad }
  if (action === "start") {
    const result = await client.startApp(appId)
    if (result.ok) {
      // 1.3.13：start 改 status_cached（created→running）——作废缓存，别让 metaCache 5min 内滞后。
      invalidateAppsCache(credential.webToken)
      return { ok: true, action, appId, data: result.data }
    }
    return { ...fail(result), ...ambiguousFields(result) }
  }
  if (action === "delete") {
    if (args.confirm !== true) return { ok: false, needConfirm: true, error: "删除项目不可撤销：确认请传 confirm: true" }
    const startedAt = Date.now()
    const result = await client.deleteApp(appId)
    if (!result.ok) {
      // 1.3.9：删除结果未知时标 ambiguous —— 否则模型会重试删除，第二次命中「项目不存在」被当成新错误
      const failed = { ...fail(result), ...ambiguousFields(result) }
      if (!ambiguousOf(result)) return failed
      // 1.3.10：兑现 CHANGELOG/CONTRACT §2.1 的 deletion-status 兜底——旧版只标 ambiguous 不查证。
      // 1.3.14：按 ctx.budgetMs 计算剩余预算（旧版硬编码 45s，穿 ctx 预算契约）。
      const budgetTotal = num(ctx?.budgetMs, 45_000)
      // 1.3.15（R15-H）：旧版 Math.max(1_000, …) 地板会在剩余预算 <1s（甚至已为负）时
      // 仍花 1s 打兜底探针——穿透 ctx.budgetMs 契约。剩余不足 1s 直接跳过探针，保留 ambiguous
      // 让调用方先核对（删除可能已执行，绝不诱导盲目重提）。
      const rawLeft = budgetTotal - (Date.now() - startedAt)
      if (rawLeft < 1_000) {
        return { ...failed, deletionProbeSkipped: "剩余预算不足 1s，未查 deletion-status；删除结果未知，先用 apps 列表核对，不要盲目重试" }
      }
      const left = Math.min(8_000, rawLeft)
      const probe = await client.deletionStatus(appId, { timeout: left })
      const state = str(probe.ok ? probe.data?.state : "").toLowerCase()
      const jobId = str(probe.ok ? probe.data?.job_id : "")
      // 用集合精确匹配，不用子串：`deleting` 含 "delet"，子串判据会把「正在删」误判成「已删除」。
      const DONE_STATES = new Set(["deleted", "done", "succeeded", "success", "completed", "complete", "gone", "removed", "ok"])
      const BUSY_STATES = new Set(["pending", "running", "deleting", "deletion_pending", "deletion_in_progress", "queued", "in_progress", "progress", "busy", "processing"])
      if (probe.ok && DONE_STATES.has(state)) {
        // 1.3.12：删除已证实——同步作废免费通道的 apps memo/池缓存，别让 60s 池 TTL 内继续选中已删 app。
        invalidateAppsCache(credential.webToken)
        return { ok: true, action, appId, verified: true, deletionState: state, ...(jobId ? { jobId } : {}), note: "初次 DELETE 响应丢失，但 deletion-status 证实删除已执行（不要重试）" }
      }
      if (probe.ok && BUSY_STATES.has(state)) {
        return { ...failed, ambiguous: true, deletionState: state, ...(jobId ? { jobId } : {}), hint: "删除任务已在上游排队/执行中，不要重试；稍后用 apps 列表确认该项消失" }
      }
      // 查不到或状态未知：保留 ambiguous，但把上游原文带上，别让调用方凭猜测重试
      return {
        ...failed,
        ...(probe.ok && state ? { deletionState: state } : {}),
        ...(probe.ok ? {} : { deletionProbeError: str(probe.error).slice(0, 200) || "deletion-status 查询失败" })
      }
    }
    // 1.3.12：删除成功即作废免费通道 apps memo/池缓存（旧版池 TTL 60s 内仍列已删 app，
    // codingChat 选中它白跑一轮 APP_DELETING 才自愈）。
    invalidateAppsCache(credential.webToken)
    return { ok: true, action, appId }
  }
  if (action === "llm-provider") {
    const providerId = str(args.llmProviderId || args.providerId)
    if (!providerId) return { ok: false, error: "切模型需要 llmProviderId（先用 code_models 工具查）" }
    const result = await client.setAppLlmProvider(appId, providerId)
    return result.ok ? { ok: true, action, appId, providerId, data: result.data } : { ...fail(result), ...ambiguousFields(result) }
  }
  if (action === "rollback") {
    // CONTRACT.md §2.2 / CA@312510 `jh`：POST /apps/{id}/rollback {commit}
    const commit = str(args.commit).trim()
    if (!commit) return { ok: false, error: "回滚需要 commit（先用 app_detail 工具查检查点列表）" }
    // 1.3.7：回滚把源码切回旧检查点、覆盖当前工作树——破坏性写须显式确认（虽可再滚回最新）。
    if (args.confirm !== true) {
      return { ok: false, needConfirm: true, error: `回滚会覆盖当前源码到检查点 ${commit}：确认请传 confirm:true` }
    }
    const result = await client.rollback(appId, commit)
    // 1.3.7：回滚结果未知可能已执行，标 ambiguous 防重复回滚。
    return result.ok ? { ok: true, action, appId, commit, data: result.data } : { ...fail(result), ...ambiguousFields(result) }
  }
  if (action === "remix") {
    // CONTRACT.md §2.1 / CA@309110 `uh`：POST /apps/{id}/remix {name, llm_provider_id}（均可 null）
    const name = str(args.name).trim()
    const providerId = str(args.llmProviderId || args.providerId).trim()
    const result = await client.remix(appId, { name: name || null, llm_provider_id: providerId || null })
    // 1.3.6：remix 同为创建类写操作，结果未知必须标 ambiguous（旧版漏掉 → 超时重试重复建项目、
    // 重复占免费项目配额）；并复用 app_create 的 FREE_PROJECT_LIMIT 提示。
    if (!result.ok) {
      const extra = /FREE_PROJECT_LIMIT_REACHED/u.test(str(result.error))
        ? { hint: "免费档项目数到顶了：先删/发布一个旧项目，或升级会员。" }
        : undefined
      return { ...fail(result), ...(extra ?? {}), ...ambiguousFields(result) }
    }
    const app = createdAppOf(result.data)
    // remix 同创建：成功响应即作废缓存，缺有效 id 则结果未知，避免再次 POST 重复创建。
    invalidateAppsCache(credential.webToken)
    if (!app) return { ...missingCreatedApp("二创项目"), action, appId }
    return { ok: true, action, appId, app: appBrief(app) }
  }
  return { ok: false, error: `不支持的 action: ${action}（start | delete | llm-provider | rollback | remix）` }
}

async function toolAppDetail(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "缺少 appId" }
  { const bad = badAppId(appId); if (bad) return bad }
  const [detail, capability, checkpoints] = await Promise.all([
    client.app(appId),
    client.appCapabilities(appId, "zh-CN"),
    client.checkpoints(appId)
  ])
  if (!detail.ok) return fail(detail)
  // 1.3.3：capabilities/checkpoints 挂了不能静默变成 null/[]（旧版让「项目详情」看起来正常，
  // 只是功能/检查点「没有」，模型据此误判项目状态）。
  const errors = []
  if (!capability.ok) errors.push(`capabilities：${str(capability.error)}`)
  if (!checkpoints.ok) errors.push(`checkpoints：${str(checkpoints.error)}`)
  // 1.3.16（R16）：checkpoints 非数组（对象/字符串等形状漂移）≠ 真实无检查点——R15-G 漏了 app_detail
  // 这条读取器集合：旧版静默变成 [] 且 checkpointTotal:0，无 degraded/errors。与 code_models/apps 同口径标注。
  if (checkpoints.ok && !Array.isArray(checkpoints.data?.checkpoints)) errors.push("检查点：上游未返回 checkpoints 数组（形状漂移），0 不代表真实无检查点")
  return {
    ok: true,
    ...(errors.length > 0 ? { degraded: true, errors, hint: "部分子资源不可用，下面为能取到的部分" } : {}),
    app: appBrief(detail.data ?? {}),
    capabilities: capability.ok ? capability.data : null,
    checkpoints: checkpoints.ok
      ? (Array.isArray(checkpoints.data?.checkpoints) ? checkpoints.data.checkpoints : []).slice(0, 20).map((item) => ({
          // 1.3.6：commit 是 40 位 SHA，rollback 原样 POST 它——旧版截成 12 位，模型照抄去回滚必失败。
          commit: str(item.commit),
          // 1.3.13：未报省略（旧版 num 填 0，把「未报轮次」编造成「第 0 轮」）。
          ...(optNum(item.turn) !== undefined ? { turn: optNum(item.turn) } : {}),
          subject: str(item.subject || item.message).slice(0, 100) || undefined,
          at: str(item.created_at).slice(0, 19) || undefined
        }))
      : null,
    // 1.3.7：回检查点总数——只回前 20 条时模型知道还有更早版本（可再查/回滚），不致误以为只有这些。
    ...(checkpoints.ok
      ? { checkpointTotal: (Array.isArray(checkpoints.data?.checkpoints) ? checkpoints.data.checkpoints : []).length }
      : {})
  }
}

async function toolAppSource(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "缺少 appId" }
  { const bad = badAppId(appId); if (bad) return bad }
  const path = str(args.path).trim()
  // 1.3.3：path 会拼进上游 URL，形状不校验就会被路径遍历（../..）带出项目根目录。
  if (path) {
    if (path.length > 300) return { ok: false, error: `path 过长（${path.length} 字符，上限 300）` }
    if (path.split(/[\\/]/u).some((segment) => segment === "..")) {
      return { ok: false, error: "path 不能包含 ..（只接受项目内相对路径）" }
    }
  }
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
      // 1.3.13（P2）：上游明示 truncated:true 必须透出——旧版丢弃该标志，部分树被当完整树，
      // 模型据此断言「某文件不存在」、漏读关键文件（真实契约 source-tree.json 顶层含 truncated）。
      ...(tree.data?.truncated === true
        ? { truncated: true, hint: "上游源码树已截断，列表不完整；用 query 过滤或按路径直读文件，别断言文件不存在。" }
        : {}),
      // 1.3.13 + 1.3.16（R16）：非数组（对象/字符串/键缺失）≠ 真实空数组——R15-G 漏了 app_source 这条
      // 读取器：旧版只判 undefined，entries:{} 被静默当空表且无 degraded。与 code_models/apps 同口径。
      ...(!Array.isArray(tree.data?.entries) ? { degraded: true, note: "上游未返回 entries 数组（键缺失或形状漂移），0 不代表真实为空。" } : {}),
      files: list.slice(0, Math.min(Math.max(num(args.limit, 120) || 120, 1), 400)).map((item) => ({
        path: str(item.path),
        // 1.3.13：未报省略（旧版 num 填 0，把「未报大小」编造成「0 字节」）。
        ...(optNum(item.size) !== undefined ? { size: optNum(item.size) } : {}),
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

// 发布静态数据（全局策略/URL 能力）按账号指纹 TTL 缓存，挂 globalThis 跨模块实例共享；
// 三轮串行×30s 曾可达 90s+，现在总预算 45s（宿主 55s 硬超时内），按剩余预算降级。
const PUBLISH_TTL = 5 * 60_000
const TOOL_BUDGET_MS = 45_000
const publishStatics = (globalThis.__magpieVibexPublishStatics ??= new Map())

async function toolPublish(ctx, args = {}) {
  const { client, credential, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  // 1.3.3：publish 是唯一没做 appId 形状校验的 app 类工具 —— ".." 会让 URL 规范化改写端点。
  if (appId) {
    const bad = badAppId(appId)
    if (bad) return bad
  }
  const startedAt = Date.now()
  const budgetMs = num(ctx.budgetMs, TOOL_BUDGET_MS) || TOOL_BUDGET_MS
  const remaining = () => budgetMs - (Date.now() - startedAt)
  const fp = str(credential.fingerprint)
  let policy = null
  let urlCapability = null
  const cached = publishStatics.get(fp)
  if (cached && Date.now() - cached.at < PUBLISH_TTL) {
    policy = cached.policy
    urlCapability = cached.urlCapability
  } else {
    const timeout = Math.max(1_000, Math.min(30_000, remaining()))
    const [policyResult, urlResult] = await Promise.all([
      client.publishPolicy({ timeout }),
      client.publishUrlCapabilities({ timeout })
    ])
    policy = policyResult.ok ? policyResult.data : null
    urlCapability = urlResult.ok ? urlResult.data : null
    // P1：鉴权失败绝不吞成 ok:true（否则包装层 isAuthFailure 见 ok:true 放行，412 轮换后永不刷新自愈）。
    if (!policyResult.ok && policyResult.reason === "auth") return fail(policyResult)
    if (!urlResult.ok && urlResult.reason === "auth") return fail(urlResult)
    if (policyResult.ok && urlResult.ok) {
      publishStatics.set(fp, { at: Date.now(), policy, urlCapability })
      capMap(publishStatics) // 1.3.13：对齐其余共享 Map——多账号长跑条目只增不减会无限长。
    }
    if (!policyResult.ok && policyResult.reason === "timeout" && !appId) {
      return { ok: false, timed_out: true, error: policyResult.error, policy, urlCapability }
    }
  }
  if (!appId) {
    // 1.3.2：静态策略/URL 能力拿不到时不能再 ok:true——原来会返回 policy:null 配一句
    // 「发布要看单个项目」，把一次 5xx 说成正常。
    if (!policy && !urlCapability) {
      return { ok: false, degraded: true, policy, urlCapability, error: "发布静态策略与 URL 能力都没取到，请稍后重试。" }
    }
    return {
      ok: true,
      ...(policy && urlCapability ? {} : { degraded: true }),
      policy,
      urlCapability,
      hint: "发布要看单个项目：传 appId 查就绪度与 slug 可用性。"
    }
  }
  const left = remaining()
  if (left < 2_000) {
    // 预算耗尽：静态数据已拿到就随失败一起返回，不再发第二轮
    return {
      ok: false,
      timed_out: true,
      appId,
      policy,
      urlCapability,
      error: `发布检查超出 ${Math.round(budgetMs / 1000)}s 预算：静态策略已返回，就绪度/slug 未查，请稍后重试。`
    }
  }
  const timeout = Math.min(30_000, left)
  const slug = str(args.slug).trim()
  // slugCheck 与就绪度/建议并行（第三轮不再串行等待）
  const [readiness, suggest, slugCheck] = await Promise.all([
    client.publishReadiness(appId, { timeout }),
    client.slugSuggest(appId, { timeout }),
    slug ? client.slugCheck(appId, slug, { timeout }) : Promise.resolve(null)
  ])
  const partial = {
    appId,
    policy,
    urlCapability,
    slugSuggestion: suggest.ok ? suggest.data : null,
    ...(slugCheck ? { slugCheck: slugCheck.ok ? slugCheck.data : { error: slugCheck.error } } : {})
  }
  // 1.3.15（R15-A）：slugCheck 鉴权失败不得吞成 ok:true——旧版把 412 塞进 slugCheck:{error}
  // 仍报 ok:true（探针 refreshCalled:false），包装层永不刷新重跑。与静态腿同源 fail()。
  if (slugCheck && !slugCheck.ok && slugCheck.reason === "auth") return { ...fail(slugCheck), ...partial }
  if (!readiness.ok) {
    // 1.3.2：除超时/鉴权外的失败（5xx、网络错误）原来也返回 ok:true，等于把一次失败的请求说成
    // 「发布检查通过」，模型据此直接去发布。一律如实失败，并保留已拿到的部分数据。
    return {
      ...fail(readiness),
      ...partial,
      ...(readiness.reason === "timeout" ? { timed_out: true } : { degraded: true })
    }
  }
  return {
    ok: true,
    ...partial,
    // 1.3.6：带 appId 时静态策略/URL 能力取不到也要标 degraded（旧版静默 null，与无 appId 分支不一致，
    // 模型会把「拿不到」读成「没有发布限制」）。1.3.7：slug 建议取不到同样标 degraded，不静默 null。
    // 1.3.15（R15-A）：slugCheck 失败（非 auth）同样计入 degraded/errors——旧版只查前三腿，
    // slug 检查 500 被静默成 slugCheck:{error} 而整体 ok:true 无 degraded（探针实测）。
    ...(policy && urlCapability && suggest.ok && (!slugCheck || slugCheck.ok)
      ? {}
      : {
          degraded: true,
          errors: [
            !policy ? "发布静态策略未取到" : "",
            !urlCapability ? "URL 能力未取到" : "",
            !suggest.ok ? "slug 建议未取到" : "",
            slugCheck && !slugCheck.ok ? "slug 可用性检查未取到" : ""
          ].filter(Boolean)
        }),
    readiness: readiness.data
  }
}

// ---------------------------------------------------------------- 广场 / 活动

async function toolGallery(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const loaded = await galleryItems(client, { signal: ctx.signal, fetchImpl: ctx.fetchImpl })
  if (!loaded.ok) return { ok: false, error: loaded.error, reason: loaded.reason, ...(loaded.status ? { status: loaded.status } : {}), ...(loaded.retryAfter ? { retryAfter: loaded.retryAfter } : {}) }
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
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  // 1.3.6：公告/横幅/作品流三路并行（旧版先串行等公告再拉作品流，最坏 70s 超宿主 55s 预算）。
  const [active, surface, loaded] = await Promise.all([
    client.announcements(),
    client.announcementSurface(),
    galleryItems(client, { signal: ctx.signal, fetchImpl: ctx.fetchImpl })
  ])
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
  const ACTIVITY_WORDS = /活动|大赛|挑战|激励|征集|比赛|赛季|榜单|创作营/u
  const activityApps = loaded.ok
    ? loaded.items
        .filter((item) => str(item.showcase_group) === "recommended" || ACTIVITY_WORDS.test(str(item.title)))
        .sort((left, right) => num(right.official_recommend_score) - num(left.official_recommend_score))
        .slice(0, Math.min(Math.max(num(args.limit, 20) || 20, 1), 60))
        .map(trimmed)
    : []
  // 1.3.13：取消统一收口 ok:false reason:cancelled（对齐 gallery/account）——旧版 aborted 落进
  // errors[] 仍报 ok:true degraded，把「已取消」表述成「部分数据不可用但成功」。
  if (ctx.signal?.aborted || active.reason === "aborted" || surface.reason === "aborted" || loaded.reason === "cancelled") {
    return { ok: false, reason: "cancelled", error: "已取消" }
  }
  // 1.3.3：公告接口鉴权失败（reason:"auth"）必须如实上报 —— 旧写法把它塞进字段里仍然 ok:true，
  // 包装层的「鉴权失败 → 续期 → 重跑」永不触发，用户拿到一张空表还以为账号就这么空。
  // 1.3.13：横幅腿 auth 同样上报（旧版只查公告腿）。
  if (!active.ok && active.reason === "auth") return fail(active)
  if (!surface.ok && surface.reason === "auth") return fail(surface)
  // 1.3.15（R15-E）：作品流腿 auth 同样上报（对齐 account 四腿任一 auth 判据）——旧版把它压进
  // errors[] 仍报 ok:true degraded（探针实测 refreshCalled:false），令牌被拒时不触发刷新重跑。
  // 广场虽是公开数据，但 galleryItems 已做跨账号 auth 重发：自备令牌仍 412 = 令牌真被拒。
  if (!loaded.ok && loaded.reason === "auth") return fail(loaded)
  const errors = []
  if (!active.ok) errors.push(`公告：${str(active.error)}`)
  if (!surface.ok) errors.push(`横幅/feed：${str(surface.error)}`)
  if (!loaded.ok) errors.push(`作品流：${str(loaded.error)}`)
  return {
    ok: true,
    ...(errors.length > 0
      ? { degraded: true, errors, hint: "部分内容源不可用，下面为能取到的部分（重试或核对网络）" }
      : {}),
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
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  // P2：默认 action 与 schema 描述一致（默认 list）——旧版传 appId 不传 action 会静默触发 add 写操作。
  const action = str(args.action || "list").toLowerCase()
  if (action !== "list" && action !== "add" && action !== "remove") {
    return { ok: false, error: `不支持的 action: ${action}（list | add | remove）` }
  }
  if (action === "add" || action === "remove") {
    if (!appId) return { ok: false, error: "收藏/取消收藏需要 appId" }
    { const bad = badAppId(appId); if (bad) return bad }
    const result = action === "add" ? await client.favorite(appId) : await client.unfavorite(appId)
    // 1.3.7：收藏/取消收藏虽幂等，结果未知仍统一标 ambiguous（与 1.3.3 写操作策略一致）。
    if (!result.ok) return { ...fail(result), ...ambiguousFields(result) }
    return { ok: true, action, appId }
  }
  const result = await client.favorites()
  if (!result.ok) return fail(result)
  const items = Array.isArray(result.data?.items) ? result.data.items : []
  // 1.3.15（R15-G）：items 非数组（键缺失/形状漂移）≠ 真实空收藏——对齐 apps/code_models 如实标 degraded。
  const itemsDrift = !Array.isArray(result.data?.items)
  // 1.3.3：固定切成前 50 条会让「我收藏的第 51 个」永久不可见且无从翻页，补 limit/offset。
  const limit = Math.min(Math.max(num(args.limit, 50) || 50, 1), 200)
  const offset = Math.max(num(args.offset, 0) || 0, 0)
  return {
    ok: true,
    total: items.length,
    ...(itemsDrift ? { degraded: true, note: "上游未返回 items 数组（键缺失或形状漂移），0 不代表真实无收藏。" } : {}),
    offset,
    limit,
    hasMore: offset + limit < items.length,
    items: items.slice(offset, offset + limit).map(trimmed)
  }
}

async function toolComments(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const appId = str(args.appId || args.app_id).trim()
  if (!appId) return { ok: false, error: "需要 appId" }
  { const bad = badAppId(appId); if (bad) return bad }
  const action = str(args.action || "list").toLowerCase()
  if (action === "post") {
    // CONTRACT.md §2.4 / CA@322341 `Fg`：POST /gallery/{id}/comments {content}
    // 1.3.2：公开评论本插件未提供删除接口（上游有 DELETE，需到网页操作），与 app_action delete /
    // api_key reset 同级，必须显式 confirm:true；且 str() 兜底会把对象写成 "[object Object]" 照样发出去，类型不对直接拒。
    if (typeof args.content !== "string") return { ok: false, error: "content 必须是字符串（不能是对象/数组）" }
    const content = args.content.trim()
    if (!content) return { ok: false, error: "发评论需要 content" }
    if (args.confirm !== true) {
      return {
        ok: false,
        needConfirm: true,
        error: "发评论需要 confirm:true（公开评论发出后本插件未提供删除接口，需到 VibeX 网页删除）",
        preview: content.slice(0, 500)
      }
    }
    const posted = await client.postComment(appId, content)
    // 1.3.3：评论无从去重，结果未知时必须标 ambiguous，否则模型会重发第二条
    if (!posted.ok) return { ...fail(posted), ...ambiguousFields(posted) }
    return { ok: true, action, appId, data: posted.data }
  }
  if (action !== "list") return { ok: false, error: `不支持的 action: ${action}（list | post）` }
  // 1.3.6：透传 offset（上游支持分页），并在本地按 limit 截断——旧版只把 limit 交给上游、
  // 上游若不认 limit 就整页返回，且没有 offset 无法翻页。
  const limit = Math.min(Math.max(num(args.limit, 20) || 20, 1), 50)
  const offset = Math.max(num(args.offset, 0) || 0, 0)
  const result = await client.comments(appId, { limit, offset })
  if (!result.ok) return fail(result)
  const items = Array.isArray(result.data?.items) ? result.data.items : []
  // 1.3.15（R15-G）：items 非数组（键缺失/形状漂移）≠ 真实无评论——对齐 apps/favorites 如实标 degraded。
  const itemsDrift = !Array.isArray(result.data?.items)
  return {
    ok: true,
    appId,
    ...(itemsDrift ? { degraded: true, note: "上游未返回 items 数组（键缺失或形状漂移），0 不代表真实无评论。" } : {}),
    // 1.3.13：上游未报 total 一律省略——旧版用本页条数兜底，模型把 total 读成「只有这么多评论」。
    ...(optNum(result.data?.total) !== undefined
      ? { total: optNum(result.data?.total) }
      : { totalNote: "上游未报评论总数，items 仅为当前页" }),
    offset,
    // 1.3.7：offset 由上游解释（同 /gallery 可能忽略分页参数，未活体实证）——明示语义，
    // 若翻页返回与首页相同即上游忽略 offset，需到网页查看后续评论。
    offsetNote: "offset 透传上游分页；若上游忽略分页参数，翻页可能仍返回首页",
    items: items.slice(0, limit).map((item) => ({
      id: str(item.id),
      author: str(item.author || item.user_name),
      content: str(item.content).slice(0, 300),
      at: str(item.created_at).slice(0, 19) || undefined,
      replies: Array.isArray(item.replies) ? item.replies.length : undefined
    }))
  }
}

async function toolStats(ctx, args = {}) {
  const { client, error } = clientFor(ctx, args)
  if (error) return error
  const [revenue, profile] = await Promise.all([client.revenue(), client.creatorProfile()])
  if (!revenue.ok && revenue.reason === "auth") return fail(revenue)
  // 1.3.15（R15-D）：任一腿 auth 即触发自愈——旧版只查 revenue 腿，profile 腿 412 时
  // 报 ok:true degraded（探针实测 refreshCalled:false），包装层见 ok:true 放行，令牌轮换后永不刷新。
  if (!profile.ok && profile.reason === "auth") return fail(profile)
  // 1.3.2：两个都失败（5xx/网络）时不再 ok:true——原来会返回 {revenue:{error}, creator:{error}}
  // 且 ok:true，模型会把「拿不到」读成「收益为零」。
  if (!revenue.ok && !profile.ok) {
    return { ok: false, ...fail(revenue), revenue: { error: revenue.error }, creator: { error: profile.error } }
  }
  return {
    ok: true,
    ...(revenue.ok && profile.ok ? {} : { degraded: true }),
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

// 1.3.10：RunningHub 并发上限（同账号同时只能跑一个任务）。
// 证据：站点自身资产 aigc.pb.js 的 /api/aigc/submit 处理器把 TASK_QUEUE_MAXED / code 421 / code 1520 /
// "Concurrency limit reached" 单独映射成 429 +「上一个任务还在生成中, 请等它完成后再试」。
// 旧版本插件把这类错当普通业务失败（hint 为空），模型会立刻重提 → 队列越排越长、白扣一轮额度。
const QUEUE_MAXED_RE = /TASK_QUEUE_MAXED|Concurrency limit reached|"code"\s*:\s*421\b|"code"\s*:\s*1520\b|任务队列已满|并发上限/u
function queueMaxedHint(text) {
  return QUEUE_MAXED_RE.test(str(text)) ? "上一个任务还在生成中（同账号并发上限 1）：等它跑完再提交，别连续重提。" : undefined
}
function queueMaxedOf(text) {
  if (!QUEUE_MAXED_RE.test(str(text))) return {}
  return { status: 429, retryAfter: "60", hint: queueMaxedHint(text) }
}

function openApiBizError(json) {
  const code = json?.errorCode ?? json?.code
  const message = str(json?.errorMessage ?? json?.msg)
  if (code === undefined || code === null) return null
  // 1.3.14：与 vibex.call 的 numericCode 同源（O1）——只认有限数字/非空白数字串再判 0/200。
  // Number([])/Number(false)/Number(" ") 都强转 0，旧版把畸形信封当成功（计费通道 fail-open）。
  const numeric =
    (typeof code === "number" || (typeof code === "string" && code.trim() !== "")) && Number.isFinite(Number(code))
  if (numeric && (Number(code) === 0 || Number(code) === 200)) return null
  const text = `${code} ${message}`.trim()
  // 1.3.10：并发上限在 200 信封里同样出现（code 421/1520 或 msg=TASK_QUEUE_MAXED），此时不是参数错。
  const queued = queueMaxedOf(text)
  return {
    ok: false,
    code: String(code),
    error: text,
    ...(queued.status ? { status: queued.status, retryAfter: queued.retryAfter } : {}),
    hint:
      queued.hint ??
      quotaHint(text) ??
      (/APIKEY|API_KEY|806|1602/u.test(text)
        ? "API Key 无效或无模型 API 权限：先跑 api_key 工具 action=create（已存在则 action=reset + confirm:true），或到 https://www.runninghub.cn/user-center/api-key 手动复制个人 API Key。"
        : undefined)
  }
}

async function toolGenerate(ctx, args = {}) {
  // 1.3.3：action 白名单放在取凭据之前。旧写法只特判 query，任何拼错/不支持的 action
  // （qurey / poll / cancel）都会落进下面的 submit 分支 —— 也就是「真提交一个付费任务」。
  // 先校验参数还有个好处：缺 key 时不会用「缺少 API Key」盖掉「action 写错了」。
  const action = str(args.action || "submit").toLowerCase()
  if (action !== "submit" && action !== "query" && action !== "upload" && action !== "price-preview") {
    return { ok: false, error: `不支持的 action: ${action}（只接受 submit | query | upload | price-preview）` }
  }
  const credential = currentCredential(ctx?.directory, str(args.account_key).trim() || undefined)
  if (!credential?.apiKey) {
    return {
      ok: false,
      error: "缺少 RunningHub API Key",
      hint: "先跑 api_key 工具 action=create 自动创建个人 key；或到 https://www.runninghub.cn/user-center/api-key 复制个人 API Key 后重新登录 VibeX。"
    }
  }
  const headers = { Authorization: `Bearer ${credential.apiKey}`, "content-type": "application/json" }
  // 1.3.7：generate 也吃包装层剩余预算（鉴权刷新后重跑 remaining 可能只剩 5-15s，
  // 旧版写死 40/45s 会超宿主 55s 硬限）。留 2s 余量，地板 3s。
  const genStartedAt = Date.now()
  const genBudgetMs = num(ctx.budgetMs, TOOL_BUDGET_MS) || TOOL_BUDGET_MS
  const genTimeout = (cap) => Math.max(3_000, Math.min(cap, genBudgetMs - (Date.now() - genStartedAt) - 2_000))
  const retryAfterOf = (result) =>
    result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {}
  if (action === "query") {
    const taskId = str(args.taskId || args.task_id).trim()
    if (!taskId) return { ok: false, error: "query 需要 taskId" }
    if (!/^\d+$/u.test(taskId)) return { ok: false, error: "taskId 必须是纯数字（RunningHub OpenAPI 约定，实测非数字直接 1007 parse failed）" }
    const result = await request({
      url: `${OPENAPI}/query`,
      method: "POST",
      headers,
      body: { taskId },
      timeoutMs: genTimeout(40_000),
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal
    })
    if (!result.ok) {
      // 1.3.12：查询超时≠任务失败——上游任务可能仍在跑。补 timed_out + 「再查一次」指引
      // （契约 §P5 两段式；publish 同场景早有 timed_out，query 旧版漏了，模型易当永久失败）。
      const timedOut = result.reason === "timeout"
      return {
        ok: false,
        status: result.status,
        reason: result.reason,
        error: errText(result),
        ...(timedOut ? { timed_out: true, hint: "查询超时，任务可能仍在运行：稍后用同一 taskId 再 query（不要重新 submit）" } : { hint: quotaHint(errText(result)) }),
        ...retryAfterOf(result)
      }
    }
    const biz = openApiBizError(result.json)
    if (biz) return { ...biz, taskId }
    // 1.3.2：上游信封两种形状都认（顶层 / 嵌在 data 里）——同一函数给 results 兼容了 data，
    // status 却只读顶层，末页会得到 ok:false + "unknown" 却同时带着 results。
    const status = str(result.json?.status ?? result.json?.data?.status)
    return {
      ok: Boolean(status),
      taskId,
      status: status || "unknown",
      done: ["SUCCESS", "FAILED", "CANCEL"].includes(status),
      results: capPayload(result.json?.results ?? result.json?.data?.results ?? result.json?.data ?? null),
      raw: status === "FAILED" ? capPayload(result.json, 2_000) : undefined,
      ...(status ? {} : { error: "上游未返回任务状态（status 缺失），请稍后重试 query 或核对 taskId。" })
    }
  }
  // ---- upload：媒体上传（1.3.10 新增）------------------------------------
  // 证据：站点自身资产 aigc.pb.js 的 /api/aigc/upload 处理器逐字调用
  //   POST https://www.runninghub.cn/openapi/v2/media/upload/binary
  //   multipart 字段 file + apiKey，头 Authorization: Bearer <RH key>
  //   → {code, data:{download_url|downloadUrl, fileName|filename, size, type}}
  // 为什么必须有：注册表 546 个 endpoint 里 271 个带必填媒体参数（142 video / 67 image / 26 3d / 9 audio），
  // 没有本机上传就只能传公网 URL —— 图生视频、图生 3D、语音克隆在没有图床时全不可用。
  if (action === "upload") {
    const rawPath = str(args.filePath || args.file).trim()
    if (!rawPath) return { ok: false, error: "upload 需要 filePath（本机文件路径；相对路径按工作目录解析）" }
    const abs = isAbsolute(rawPath) ? rawPath : resolvePath(str(ctx?.directory) || process.cwd(), rawPath)
    // 1.3.19：这个动作会把本机字节发到 RunningHub 的 CDN。原先只按扩展名猜
    // fileType（认不出就当 image），于是 `filePath: ~/.config/magpie/plugin-auth.json`
    // 这种调用会被当作「图片」原样上传，等于把账号凭据交给第三方。
    // 两道闸：① 媒体扩展名白名单；② 凭据目录/文件名黑名单（黑名单优先）。
    const source = checkUploadSource(abs)
    if (!source.ok) {
      return {
        ok: false,
        error: source.error,
        ...(source.supported ? { supported: source.supported } : {}),
        hint: "把要上传的图片/音频/视频先复制到工作目录再传。"
      }
    }
    const mediaType = source.type
    let bytes
    try {
      bytes = await readFile(abs)
    } catch (error) {
      return { ok: false, error: `读不到文件：${abs}（${str(error?.code) || str(error?.message) || "未知错误"}）` }
    }
    if (!bytes.length) return { ok: false, error: `文件为空：${abs}` }
    // 上游处理大文件很慢，且宿主工具预算只有 55s：超过 64MB 直接拒绝，别把预算耗在读盘+上传上。
    if (bytes.length > 64 * 1_024 * 1_024) {
      return { ok: false, error: `文件过大：${(bytes.length / 1_048_576).toFixed(1)}MB（上限 64MB）` }
    }
    const ext = extname(abs).toLowerCase()
    const AUDIO_EXT = new Set([".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg"])
    const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".mkv", ".avi"])
    const ZIP_EXT = new Set([".zip"])
    const fileType = str(args.fileType || args.file_type).trim().toLowerCase() || mediaType
    if (!["image", "audio", "video", "zip"].includes(fileType)) {
      return { ok: false, error: `fileType 只能是 image | audio | video | zip（收到 ${fileType}）` }
    }
    // 声明类型必须和扩展名一致：否则可以把 .mp3 声明成 image 让上游按错误类型落库。
    if (fileType !== mediaType) {
      return {
        ok: false,
        error: `fileType=${fileType} 与扩展名 ${ext} 推断出的 ${mediaType} 不一致`,
        hint: "省略 fileType，让它按扩展名自动判定。"
      }
    }
    const form = new FormData()
    const name = basename(abs) || `upload${ext || ""}`
    form.append("file", new Blob([bytes]), name)
    form.append("fileType", fileType)
    form.append("apiKey", credential.apiKey)
    const result = await request({
      url: `${OPENAPI}/media/upload/binary`,
      method: "POST",
      // 不写 content-type：让 fetch 自己带 multipart boundary（手写会把 boundary 写丢 → 上游 400）。
      headers: { Authorization: `Bearer ${credential.apiKey}` },
      body: form,
      timeoutMs: genTimeout(40_000),
      fetchImpl: ctx.fetchImpl,
      signal: ctx.signal
    })
    if (!result.ok) {
      const text = errText(result)
      return {
        ok: false,
        status: result.status,
        reason: result.reason,
        error: text,
        ...retryAfterOf(result),
        hint:
          /APIKEY|API_KEY|806|1602|TOKEN_INVALID/u.test(text)
            ? "API Key 无效或无上传权限：先跑 api_key 工具 action=create（已存在则 action=reset + confirm:true）。"
            : quotaHint(text),
        // 上传不产生计费任务，但重传可能留下孤儿文件；如实标注而不是让调用方当成普通失败。
        ...(ambiguousOf(result) ? { ambiguous: true } : {})
      }
    }
    const data = result.json?.data && typeof result.json.data === "object" ? result.json.data : result.json ?? {}
    const downloadUrl = str(data.download_url || data.downloadUrl || data.url)
    if (!downloadUrl) {
      return {
        ok: false,
        status: result.status,
        error: "上游未返回 download_url（上传可能未成功）",
        raw: capPayload(result.json, 1_500)
      }
    }
    return {
      ok: true,
      action,
      filePath: abs,
      type: str(data.type) || fileType,
      fileName: str(data.fileName || data.filename) || name,
      size: str(data.size) || String(bytes.length),
      downloadUrl,
      next: "把 downloadUrl 原样填进 generate action=submit 的 input 里对应媒体字段（如 imageUrl / videoUrl / audioUrl）"
    }
  }
  const endpoint = str(args.endpoint).trim()
  if (!endpoint) {
    return {
      ok: false,
      error: "submit 需要 endpoint（例如 rhart-image-n-pro/text-to-image），先用 models 工具或 RunningHub 文档选一个"
    }
  }
  // endpoint 形状校验：「厂商/模型」slug（上游注册表里最多三段，如 rhart-audio/suno-v4.5/custom；
  // 段内允许版本号点号，如 doubao-seed-tts-2.0）。拒绝路径遍历（..）、绝对 URL、反斜杠、超过三段。
  if (!/^[\w.-]+(?:\/[\w.-]+){1,2}$/u.test(endpoint) || endpoint.includes("..")) {
    return { ok: false, error: `endpoint 形状不合法：${endpoint.slice(0, 80)}（必须是「厂商/模型」slug，如 rhart-image-n-pro/text-to-image）` }
  }
  // 1.3.6：拒绝空段与单点段（`rhart-image-n-pro/.`、`./query`）——URL 归一会把 `/.` 折掉，
  // 实际打到另一个 endpoint，扣费/建任务落在非预期模型上。
  if (endpoint.split("/").some((seg) => seg === "" || seg === ".")) {
    return { ok: false, error: `endpoint 含空段或单点段：${endpoint.slice(0, 80)}（每段必须是有效的厂商/模型名）` }
  }
  // 1.3.2：input 必须是对象。原来非对象（含模型常犯的「把 JSON 当字符串传」）被静默换成 {}，
  // 于是空入参照样提交建任务、照样扣费，上游只回 1007/参数错。
  let payload = {}
  if (args.input !== undefined && args.input !== null) {
    if (typeof args.input === "string") {
      const raw = args.input.trim()
      if (!raw) return { ok: false, error: "input 是空字符串；要么省略 input，要么给一个 JSON 对象" }
      try {
        payload = JSON.parse(raw)
      } catch {
        return { ok: false, error: `input 不是合法 JSON：${raw.slice(0, 200)}（应传对象，例如 {"prompt":"cat"}）` }
      }
    } else {
      payload = args.input
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return { ok: false, error: "input 必须是 JSON 对象（不能是数组/字符串/数字）" }
    }
  }
  const isPreview = action === "price-preview"
  const result = await request({
    // 1.3.11：站点自身资产 aigc.pb.js:826 用 POST /openapi/v2/price-preview/<原 endpoint>，
    // payload 与 submit 完全同构；只读不建任务、不扣费，失败不阻塞后续 submit。
    url: `${OPENAPI}/${isPreview ? "price-preview/" : ""}${endpoint}`,
    method: "POST",
    headers,
    body: payload,
    timeoutMs: genTimeout(isPreview ? 20_000 : 45_000),
    fetchImpl: ctx.fetchImpl,
    signal: ctx.signal
  })
  if (isPreview) {
    // 预览失败只报 ok:false，绝不抛/不重试——调用方照常可以 submit。
    if (!result.ok) {
      return {
        ok: false,
        status: result.status,
        reason: result.reason,
        error: errText(result),
        ...retryAfterOf(result),
        hint: quotaHint(errText(result)),
        note: "报价预览失败不影响 submit；可继续提交任务（以控制台实际扣费为准）。"
      }
    }
    const biz = openApiBizError(result.json)
    // 1.3.12：业务码失败也要带「不阻塞 submit」note + action/endpoint——旧版只有传输层失败带，
    // 200 信封业务错（如参数不全）裸返回会让调用方误以为预览失败=不能提交。
    if (biz) return { ...biz, action, endpoint, note: "报价预览失败不影响 submit；可继续提交任务（以控制台实际扣费为准）。" }
    const data = result.json?.data && typeof result.json.data === "object" ? result.json.data : result.json ?? {}
    // 1.3.12：厂商未报一律省略、绝不编造（optNum 铁律）——旧版缺价仍 ok:true、
    // currency 未报写死 "CNY"、freeLimit 未报写死 false，模型把「未报」读成确定值。
    const price = optNum(data.estimatedPrice)
    const point = optNum(data.estimatedPoint)
    const priceText = str(data.priceText).trim()
    const currency = str(data.currency).trim()
    if (price === undefined && point === undefined && !priceText) {
      return {
        ok: false,
        action,
        endpoint,
        error: "上游未返回任何价格信息（预览响应缺 estimatedPrice/estimatedPoint/priceText）",
        note: "报价预览失败不影响 submit；可继续提交任务（以控制台实际扣费为准）。"
      }
    }
    return {
      ok: true,
      action,
      endpoint,
      ...(price !== undefined ? { estimatedPrice: price } : {}),
      ...(point !== undefined ? { estimatedPoint: point } : {}),
      ...(currency ? { currency } : {}),
      ...(priceText ? { priceText } : {}),
      ...(typeof data.freeLimit === "boolean" ? { freeLimit: data.freeLimit } : {}),
      ...(typeof data.isFreeThisCall === "boolean" ? { isFreeThisCall: data.isFreeThisCall } : {}),
      note: "只读预览，不会创建任务或扣费；实际扣费以提交后的控制台记录为准。"
    }
  }
  if (!result.ok) {
    const ambiguous = ambiguousOf(result)
    // 1.3.10：并发上限（TASK_QUEUE_MAXED / 421 / 1520）优先判，别落进通用 hint——否则模型把它当参数错无限重提。
    const queued = queueMaxedOf(errText(result))
    const upstreamRetry = retryAfterOf(result)
    return {
      ok: false,
      status: result.status,
      reason: result.reason,
      // 1.3.2：超时/断网/取消时 POST 可能已被上游受理并扣费——必须显式告知「结果未知」，
      // 否则模型会把 status:0 当参数错而无脑重提，白烧一次配额。
      ...(ambiguous ? { ambiguous: true } : {}),
      error: errText(result),
      // 1.3.7：429 限流透传 Retry-After（契约「429 带 Retry-After」）。
      ...upstreamRetry,
      // 上游自己给了 Retry-After 就用它的，别被写死的 60 盖掉。
      ...(queued.status ? { status: queued.status, ...(upstreamRetry.retryAfter ? {} : { retryAfter: queued.retryAfter }) } : {}),
      hint:
        queued.hint ??
        quotaHint(errText(result)) ??
        (ambiguous
          ? "提交结果未知（请求已发出但没读到响应）：先到 RunningHub 控制台或 vault 里核对是否已生成任务，别直接重提。"
          : result.status === 401
            ? "API Key 无效或无模型 API 权限：先跑 api_key 工具 action=create（已存在则 action=reset + confirm:true），或换个人 API Key。"
            : undefined)
    }
  }
  // 1.3.2：taskId 的嵌套信封兜底写在 json.data 下——原来写的是 result.data（request() 从不返回该字段，
  // 是死代码），上游把 taskId 放 data 里时会被判成「未返回 taskId，提交可能未成功」。
  const taskId = str(result.json?.taskId || result.json?.task_id || result.json?.data?.taskId || result.json?.data?.task_id)
  const biz = openApiBizError(result.json)
  if (biz) return biz
  return {
    ok: Boolean(taskId),
    endpoint,
    taskId: taskId || undefined,
    status: str(result.json?.status ?? result.json?.data?.status) || "submitted",
    next: taskId ? "用 action=query + taskId 轮询（建议 5 秒一次，别超过 30 分钟）" : undefined,
    raw: taskId ? undefined : capPayload(result.json, 2_000),
    // 1.3.6：200 但没 taskId 同样是「结果未知」——上游可能已受理建任务，旧版只说「重试」会诱导重提白扣费。
    ...(taskId ? {} : { ambiguous: true, error: "上游未返回 taskId，提交结果未知：先到 RunningHub 控制台核对是否已生成任务，别直接重提。" })
  }
}

// 工具名一律短名：宿主会再加 magpie-vibex_ 前缀，自写 vibex_* 会变成 magpie-vibex_vibex_gallery 双前缀。
const ACCOUNT_KEY_ARG = {
  type: "string",
  description: "多账号时指定账号 key（如 vibex#2）；不传默认第一个账号"
}

export const TOOL_DEFINITIONS = {
  account: {
    description:
      "查看 VibeX / RunningHub 账号状态：登录方式、余额（积分/RH币/现金）、今日 Lite 免费额度与消耗、7 天编码用量、站点能力开关。厂商未报的数字字段一律省略（不填 0）。不返回任何凭据。",
    args: { type: "object", properties: { account_key: ACCOUNT_KEY_ARG }, additionalProperties: false },
    execute: toolAccount
  },
  api_key: {
    description:
      "管理 RunningHub API Key（模型对话/OpenAPI 用）：status 查看账号上的 key（掩码）与插件是否已存完整 key；create 非破坏地创建个人 key（已存在则提示）；reset 重置个人 key（旧 key 立即失效，必须 confirm:true）。全程只输出掩码。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["status", "create", "reset"], description: "默认 status" },
        confirm: { type: "boolean", description: "action=reset 时必须为 true（旧 key 立即失效）" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolApiKey
  },
  models: {
    description:
      "列出 RunningHub LLM 网关里可用的对话模型（OpenAI 兼容），可按关键词、思考/工具/看图/视频/文档/联网搜索/结构化输出/上下文缓存过滤，含上下文长度与价格。",
    args: {
      type: "object",
      properties: {
        region: { type: "string", enum: ["cn", "hk"], description: "cn=国内网关，hk=海外网关（模型更多）" },
        query: { type: "string", description: "按模型 id 模糊过滤，如 qwen / claude / doubao" },
        reasoning: { type: "boolean", description: "只要支持思考的模型" },
        tools: { type: "boolean", description: "只要支持工具调用的模型" },
        vision: { type: "boolean", description: "只要支持看图的模型" },
        video: { type: "boolean", description: "只要支持视频输入的模型" },
        document: { type: "boolean", description: "只要支持文档/PDF 输入的模型" },
        webSearch: { type: "boolean", description: "只要支持联网搜索的模型" },
        structuredOutputs: { type: "boolean", description: "只要支持结构化输出的模型" },
        contextCache: { type: "boolean", description: "只要支持上下文缓存的模型" },
        limit: { type: "integer", minimum: 1, maximum: 120, description: "返回条数，默认 30" }
      },
      additionalProperties: false
    },
    execute: toolModels
  },
  code_models: {
    description:
      "列出 VibeX 自己的编码模型目录（写网站/应用时用哪个模型）：档位 lite（免费额度）/pro/ultra/custom（按量），含上游模型 id 与额度倍率。",
    args: {
      type: "object",
      properties: {
        tier: { type: "string", enum: ["lite", "pro", "ultra", "custom"], description: "只看某个档位" },
        query: { type: "string", description: "按名称/上游 id 过滤" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    execute: toolCodeModels
  },
  capabilities: {
    description:
      "项目能力：action=options（默认）列 VibeX 项目可配置的能力目录（RunningHub AIGC 生图生视频、RH-API LLM、AI 应用、RH 登录、Agent、Taste/GSAP/图表等设计能力，含必选/可选与冲突关系）；action=set 保存某项目的已启用能力（PUT，需 appId + enabled + expectedConfigRevision + confirm:true，先用 app_detail 查 config_revision）。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["options", "set"], description: "默认 options（读目录）；set 保存项目能力" },
        appType: { type: "string", enum: ["web", "mini_program", "custom"], description: "action=options 时的项目类型，默认 web" },
        appId: { type: "string", description: "action=set 时必填：项目 id" },
        enabled: { type: "array", items: { type: "string" }, description: "action=set 时必填：启用的能力名数组，可为空数组表示只保留必选" },
        expectedConfigRevision: { type: "integer", description: "action=set 时必填：app_detail 返回的 config_revision（乐观锁，防并发覆盖）" },
        confirm: { type: "boolean", description: "action=set 必须显式 true：保存会覆盖该项目已启用能力（可能停用付费/生图生视频能力），先用 app_detail 核对" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    // set 是写操作（PUT）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolCapabilities
  },
  apps: {
    description: "列出我创建的 VibeX 项目：状态（running 等）、编码模型、预览地址、发布地址与已启用能力。",
    args: {
      type: "object",
      properties: {
        query: { type: "string", description: "按项目名/id 过滤" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "返回条数，默认 50" },
        offset: { type: "integer", minimum: 0, description: "起始偏移，默认 0；配合 hasMore 翻页（带 query 时另回 matched 命中数）" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    execute: toolApps
  },
  app_create: {
    description:
      "新建一个 VibeX 项目（网站/小程序/自定义）。会启动容器，返回项目 id 与预览地址。可选 enabled_capabilities / pinnedHostIp 一次写进创建体（省掉「建完再 PATCH 开能力」的 3 步，也避开 PATCH 的乐观锁版本竞态）。",
    args: {
      type: "object",
      properties: {
        name: { type: "string", description: "项目名" },
        appType: { type: "string", enum: ["web", "mini_program", "custom"], description: "默认 web" },
        llmProviderId: { type: "string", description: "编码模型 id（先用 code_models 工具查，如 free-deepseek-v4.1-flash）" },
        enabled_capabilities: {
          type: "array",
          items: { type: "string" },
          description: "创建时即开启的站点能力（如 data_storage、user_login、file_upload），最多 16 条"
        },
        pinnedHostIp: { type: "string", description: "绑定自定义域名时钉住的出口 IP（IPv4/IPv6 字面量）" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolAppCreate
  },
  app_action: {
    description:
      "对 VibeX 项目执行动作：start 启动容器 / delete 删除（不可撤销，要 confirm:true）/ llm-provider 切换编码模型 / rollback 回滚到检查点（要 commit + confirm:true，先用 app_detail 查）/ remix 以他人项目为模板二创新项目。VibeX 没有独立的「停止」接口（容器由平台托管）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id（app-…；remix 时是模板项目 id）" },
        action: { type: "string", enum: ["start", "delete", "llm-provider", "rollback", "remix"] },
        llmProviderId: { type: "string", description: "action=llm-provider 时必填；remix 时可选（新项目编码模型）" },
        confirm: { type: "boolean", description: "delete 与 rollback 时必须为 true（删除不可撤销；回滚覆盖当前源码到检查点）" },
        commit: { type: "string", description: "action=rollback 时必填：检查点 commit（app_detail 可查）" },
        name: { type: "string", description: "action=remix 时可选：新项目名" },
        account_key: ACCOUNT_KEY_ARG
      },
      required: ["appId", "action"],
      additionalProperties: false
    },
    // 写操作（POST/PATCH/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolAppAction
  },
  app_detail: {
    description: "查看单个 VibeX 项目的详情：项目元数据、已启用能力（含 config_revision）、历史检查点（配合 app_action action=rollback 回滚版本）。",
    args: {
      type: "object",
      properties: { appId: { type: "string", description: "项目 id" }, account_key: ACCOUNT_KEY_ARG },
      required: ["appId"],
      additionalProperties: false
    },
    execute: toolAppDetail
  },
  app_source: {
    description: "浏览 VibeX 项目源码：不带 path 时返回源码树（可按关键词过滤），带 path 时返回该文件内容（自动截断）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id" },
        path: { type: "string", description: "文件路径，如 app/src/App.tsx；不传则列目录树" },
        query: { type: "string", description: "列树时按路径关键词过滤" },
        limit: { type: "integer", minimum: 1, maximum: 400, description: "列树条数，默认 120" },
        maxChars: { type: "integer", minimum: 1000, maximum: 120000, description: "读文件时最大字符数，默认 20000" },
        account_key: ACCOUNT_KEY_ARG
      },
      required: ["appId"],
      additionalProperties: false
    },
    execute: toolAppSource
  },
  publish: {
    description: "发布相关：发布配额（免费档可公开几个）、发布就绪度、域名模式能力、slug 建议与可用性检查。静态策略缓存 5 分钟；总预算 45s，超预算如实返回 timed_out。执行发布本身请在 VibeX 网页操作（见 docs backlog）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "项目 id（可选；不传只返回全局发布策略）" },
        slug: { type: "string", description: "想用的二级域名前缀，传了就检查可用性" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    execute: toolPublish
  },
  gallery: {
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
          enum: ["short_drama", "culture_entertainment", "design", "ecommerce", "games", "advertising", "lifestyle", "office", "education", "social", "sports", "iot", "other"]
        },
        sort: { type: "string", enum: ["recommend", "hot", "updated", "created", "title", "favorite"], description: "排序（对齐站点枚举），默认 recommend" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "返回条数，默认 10" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    execute: toolGallery
  },
  activities: {
    description:
      "查看 VibeX 全部运营活动与公告：站内公告（active/feed/banner）、官方推荐位（showcase）、以及标题含活动/大赛/挑战/激励字样的活动页。",
    args: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 60, description: "活动条目上限，默认 20" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    execute: toolActivities
  },
  favorites: {
    description: "我收藏的 VibeX 作品列表（action=list 支持 limit/offset 翻页，默认前 50 条）；传 appId + action=add/remove 收藏或取消收藏（add 走上游实证的 PUT + source:gallery）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "作品 id（app-…）" },
        action: { type: "string", enum: ["list", "add", "remove"], description: "默认 list" },
        // 1.3.5：execute 早已支持 limit/offset，但 schema 没声明且 additionalProperties:false，
        // 宿主按 schema 生成/校验调用时根本传不进来——翻页修复在生产不可达。补上接线。
        limit: { type: "integer", minimum: 1, maximum: 200, description: "action=list 返回条数，默认 50" },
        offset: { type: "integer", minimum: 0, description: "action=list 起始偏移，默认 0；配合 hasMore 翻页" },
        account_key: ACCOUNT_KEY_ARG
      },
      additionalProperties: false
    },
    // 写操作（PUT/DELETE）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolFavorites
  },
  comments: {
    description: "某个 VibeX 作品下的评论：action=list（默认）读评论（作者、内容、时间）；action=post 发评论（要 content）。",
    args: {
      type: "object",
      properties: {
        appId: { type: "string", description: "作品 id" },
        action: { type: "string", enum: ["list", "post"], description: "默认 list" },
        content: { type: "string", description: "action=post 时必填：评论内容" },
        confirm: { type: "boolean", description: "action=post 必须显式 true：公开评论发出后本插件未提供删除接口，需到网页删除" },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "list 条数，默认 20" },
        offset: { type: "integer", minimum: 0, description: "action=list 起始偏移，默认 0；配合 total 翻页" },
        account_key: ACCOUNT_KEY_ARG
      },
      required: ["appId"],
      additionalProperties: false
    },
    // post 是写操作（POST）：auth 重试必须能证明首个请求未执行（M7）
    writes: true,
    execute: toolComments
  },
  stats: {
    description: "创作者数据：发布作品的浏览量/激励金额/加价分成，以及创作者资料与徽章。",
    args: { type: "object", properties: { account_key: ACCOUNT_KEY_ARG }, additionalProperties: false },
    execute: toolStats
  },
  generate: {
    description:
      "用 RunningHub OpenAPI v2 跑任务型模型：action=submit 传 endpoint + input 提交任务拿 taskId，action=query 用 taskId 查状态与结果，action=price-preview 用同款 endpoint+input 只读预览价格/积分（不建任务、不扣费），action=upload 先把本机图片/音频/视频/zip 上传拿 downloadUrl（注册表里 271 个 endpoint 的媒体入参必须是可访问 URL，没有 upload 就只能靠公网图床）。除图像/视频外，同一 submit 通道也可达上游音频（MiniMax speech/豆包语音/Qwen3-TTS 等 43 个语音端点）与 3D 生成（48 个端点）——无专用工具，endpoint 传对即可。需 API Key（个人 key 可过鉴权，按量计费）。",
    args: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["submit", "query", "upload", "price-preview"], description: "默认 submit；price-preview 只读预览价格/积分不建任务不扣费" },
        endpoint: { type: "string", description: "模型 endpoint（「厂商/模型」slug，最多三段），如 rhart-image-n-pro/text-to-image、bytedance/doubao-seed-tts-2.0" },
        input: { type: "object", description: "模型入参，如 {prompt, aspectRatio, resolution}", additionalProperties: true },
        taskId: { type: "string", description: "action=query 时的任务 id" },
        filePath: { type: "string", description: "action=upload 时的本机文件路径（相对路径按工作目录解析，上限 64MB）" },
        fileType: { type: "string", enum: ["image", "audio", "video", "zip"], description: "action=upload 时的媒体类型，省略则按扩展名推断" },
        account_key: ACCOUNT_KEY_ARG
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
        const startedAt = Date.now()
        // 总预算 45s（宿主 55s 硬超时内留余量）；ctx.budgetMs 仅供宿主/测试覆盖
        const budgetMs = num(merged.budgetMs, TOOL_BUDGET_MS) || TOOL_BUDGET_MS
        // 1.3.2：上游字段形状漂移（例如 checkpoints 从数组变成对象）会让工具内部抛 TypeError，
        // 异常直接逃到宿主，模型只看到「工具崩溃」且刷新重试整体被跳过。这里统一归一成失败结果。
        let result
        try {
          result = await definition.execute(merged, args)
        } catch (error) {
          return {
            ok: false,
            reason: "internal",
            tool: name,
            error: `工具内部错误：${str(error?.message, String(error)).slice(0, 300)}（上游返回结构可能与预期不符，已拦截；重试一次通常无用，请换参数或先跑 account 看登录态）`
          }
        }
        if (!isAuthFailure(result)) return result
        // M7：写工具（建项目/删项目/收藏/提交任务/改 key）只有「鉴权层明确拒绝、可证明首个请求
        // 未执行」时才允许刷新后重跑；网络中断/5xx/无标记的 auth 失败一律不重跑，防重复写。
        if (definition.writes === true && !(result.reason === "auth" && result.authRejected === true)) return result
        // RH 令牌按 epoch 轮换：先从本机浏览器就地刷新一次，成功才重跑（只重试一次）
        const accountKey = str(args.account_key).trim() || undefined
        const doRefresh = typeof merged.refreshWebToken === "function" ? merged.refreshWebToken : refreshWebToken
        // P2：刷新本身也吃总预算——按剩余时间收紧验真超时，避免「刷新 30s + 重跑 30s」超宿主 55s 硬限。
        const beforeRefresh = budgetMs - (Date.now() - startedAt)
        const refreshTimeout = Math.max(3_000, Math.min(15_000, beforeRefresh - 5_000))
        // 1.3.3：刷新与重跑同样要接住异常 —— 原来只有第一次 execute 包在 try/catch 里，
        // 刷新抛错或第二次 execute 抛 TypeError 会直接逃到宿主，模型只看到「工具崩了」。
        let refreshed
        try {
          refreshed = await doRefresh({ ...merged, accountKey, timeoutMs: refreshTimeout })
        } catch (error) {
          return {
            ...result,
            refreshError: str(error?.message, String(error)).slice(0, 200),
            hint: [str(result.hint), "刷新登录态时出错，未重跑；请先在浏览器重新登录 RunningHub。"].filter(Boolean).join(" ")
          }
        }
        if (!refreshed?.ok) return result
        // 预算钳制：刷新耗掉的时间算进总预算，剩余不够一次有意义的请求（5s）就不再重跑
        const remaining = budgetMs - (Date.now() - startedAt)
        if (remaining < 5_000) {
          return {
            ...result,
            retrySkipped: "budget",
            hint: [str(result.hint), `登录态已刷新，但剩余预算不足（${Math.max(0, remaining)}ms < 5000ms），未重跑；请直接重试本工具。`]
              .filter(Boolean)
              .join(" ")
          }
        }
        // P2：重跑按剩余预算收紧（预算感知工具如 publish 据此钳制各轮超时），不再用满默认 30–40s。
        let second
        try {
          second = await definition.execute({ ...merged, budgetMs: remaining }, args)
        } catch (error) {
          return {
            ...result,
            reason: "internal",
            error: `刷新登录态后重跑时工具内部错误：${str(error?.message, String(error)).slice(0, 300)}（上游结构可能与预期不符；换参数或稍后重试）`
          }
        }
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
