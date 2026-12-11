import { API } from "./context.mjs"
import { vibexHeaders } from "./auth.mjs"
import { describeError, isVibexAuthFailure, request } from "./http.mjs"

/**
 * VibeX 站点客户端（/vc/api）。
 * 所有路径都来自前端产物里的 API 客户端函数（见 README「逆向依据」）。
 * 失败不抛异常，统一返回 { ok, data, status, reason, error }：
 *   reason = ok | auth | http | network | timeout
 */
export function createVibexClient({ token, fetchImpl, signal, timeoutMs = 30_000 } = {}) {
  async function call(path, { method = "GET", body, query, headers, timeout } = {}) {
    let url = `${API}${path}`
    if (query && Object.keys(query).length > 0) {
      const search = new URLSearchParams()
      for (const [name, value] of Object.entries(query)) {
        if (value === undefined || value === null || value === "") continue
        search.set(name, String(value))
      }
      const suffix = search.toString()
      if (suffix) url += `${url.includes("?") ? "&" : "?"}${suffix}`
    }
    const result = await request({
      url,
      method,
      headers: vibexHeaders(token, headers),
      body,
      timeoutMs: timeout ?? timeoutMs,
      fetchImpl,
      signal
    })
    if (result.ok) {
      // 200 也可能藏业务错误信封（code≠0/200）：归一成失败，避免 17 个工具假成功（坑 A9/K3）。
      const bizCode = result.json?.code
      // 1.3.13：成功码只认有限数字/非空白数字串（0/200）——Number([])/Number("")/Number(false)
      // 都强转成 0，旧版把畸形信封当成功（fail-open）。其余类型一律走失败分支（fail-closed）。
      const numericCode =
        (typeof bizCode === "number" || (typeof bizCode === "string" && bizCode.trim() !== "")) &&
        Number.isFinite(Number(bizCode))
      const codeSuccess =
        bizCode === undefined || bizCode === null || (numericCode && (Number(bizCode) === 0 || Number(bizCode) === 200))
      if (!codeSuccess) {
        const code = Number(bizCode)
        // 1.3.2：业务信封里的鉴权码与 HTTP 401/403 同义。原来一律归成 reason:"http"，
        // 于是「令牌被 epoch 轮换」的 412 在工具层表现为「已登录但余额 null / 项目读不到」，
        // 既不触发刷新重跑，又让 account 报 ok:true signedIn:true（静默假成功）。
        if (isVibexAuthFailure(result.json) || code === 401 || code === 403 || code === 412) {
          return {
            ok: false,
            reason: "auth",
            authRejected: true,
            status: result.status,
            error: `VibeX 登录态无效或已过期（业务码 ${code}）`,
            json: result.json,
            ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {})
          }
        }
        return { ok: false, reason: "http", status: result.status, error: describeError(result), json: result.json, ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {}) }
      }
      // 1.3.13：200 无顶层 code（或 code:0）但带鉴权信封（detail.code 412 / msg TOKEN_*）——
      // 与 verifyWebToken 同源无条件跑 isVibexAuthFailure，消除跨路径口径漂移（O1）。
      if (isVibexAuthFailure(result.json)) {
        return {
          ok: false,
          reason: "auth",
          authRejected: true,
          status: result.status,
          error: "VibeX 登录态无效或已过期",
          json: result.json,
          ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {})
        }
      }
      return { ok: true, reason: "ok", status: result.status, data: result.json ?? result.text }
    }
    // 1.3.7：HTTP 403 只有带鉴权信封（code 401/403/412 或 TOKEN_* msg）才算 auth——
    // CDN/WAF/限流的裸 403（HTML）与无鉴权字段的 JSON 403（{"error":"throttled"}）都不是令牌失效，
    // 旧写法标 authRejected:true 会让写工具白刷新重跑、真因被压成「登录态无效」。对齐 renew.isAuthReject。
    const auth403 = result.status === 403 && isVibexAuthFailure(result.json)
    if (isVibexAuthFailure(result.json) || result.status === 401 || auth403) {
      // authRejected：鉴权层在业务 handler 之前就拒了，请求可证明没执行——写操作（POST/DELETE/PATCH）
      // 只有带上这个标记才允许刷新令牌后重试（M7，防重复建项目/重复删/重复提交）。
      // 1.3.14：与其余三分支同源，透传 Retry-After（旧版 HTTP auth 分支丢失退避指引）。
      return { ok: false, reason: "auth", authRejected: true, status: result.status, error: "VibeX 登录态无效或已过期", json: result.json,
        ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {}) }
    }
    return {
      ok: false,
      reason: result.reason === "ok" ? "http" : result.reason,
      status: result.status,
      // 网络/超时/取消保留传输层真因（「请求超时：…」「已取消」），别被 describeError 压成 HTTP 0
      error: result.reason === "network" || result.reason === "timeout" || result.reason === "aborted" ? result.error : describeError(result),
      json: result.json,
      // 1.3.7：429 限流的 Retry-After 透传给工具层（契约「429 带 Retry-After」）。
      ...(result.headers?.get?.("retry-after") ? { retryAfter: result.headers.get("retry-after") } : {})
    }
  }

  return {
    token,
    call,

    // ---- 账号 / 额度 ----------------------------------------------------
    capabilities: () => call("/capabilities"),
    wallet: () => call("/me/wallet-balance"),
    liteUsage: () => call("/me/lite-usage"),
    codingUsage: (query) => call("/me/coding-llm-usage", { query }),
    creatorProfile: () => call("/me/creator-profile"),
    revenue: () => call("/stats/revenue"),

    // ---- 模型目录（编码模型 / 能力） -------------------------------------
    llmProviders: () => call("/llm-providers"),
    capabilitiesOptions: (query = {}) =>
      call("/capabilities/options", {
        query: { app_type: query.app_type ?? "web", locale: query.locale ?? "zh-CN", flow: query.flow ?? query.app_type ?? "web" }
      }),

    // ---- 项目（apps） ---------------------------------------------------
    apps: () => call("/apps"),
    app: (appId) => call(`/apps/${encodeURIComponent(appId)}`),
    createApp: (body) => call("/apps", { method: "POST", body }),
    startApp: (appId) => call(`/apps/${encodeURIComponent(appId)}/start`, { method: "POST", body: {} }),
    deleteApp: (appId) => call(`/apps/${encodeURIComponent(appId)}`, { method: "DELETE" }),
    // 删除结果兜底查询：CONTRACT.md §2.1 / CA@313691（GET {app_id, job_id, state}）。
    // 1.3.10：delete 命中 5xx/408/超时/断网时上游可能已经建了删除 job，旧版只标 ambiguous 不查证，
    // 用户只能自己去网页看。这里按剩余预算单次查询，把 job 真相带回工具结果。
    deletionStatus: (appId, opts = {}) =>
      call(`/apps/${encodeURIComponent(appId)}/deletion-status`, { timeout: opts.timeout }),
    appCapabilities: (appId, locale) =>
      call(`/apps/${encodeURIComponent(appId)}/capabilities`, { query: { locale } }),
    setAppLlmProvider: (appId, providerId) =>
      call(`/apps/${encodeURIComponent(appId)}/llm-provider`, {
        method: "PATCH",
        // 1.3.9：llm_test:true 才让服务端校验并激活该模型的代理路由（对齐 switchCodingModel 实测：
        // 未激活时 prompt 报 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED）。1.3.8 误发 false → app_action
        // 切到从未激活的模型后 ok:true，网页端首聊报 unsupported。免费通道另有 true 激活愈环不受影响。
        body: { provider_id: providerId, llm_test: true }
      }),
    // 回滚到检查点：CONTRACT.md §2.2 / CA@312510 `jh`（POST {commit}，上游逐字证据）
    rollback: (appId, commit) => call(`/apps/${encodeURIComponent(appId)}/rollback`, { method: "POST", body: { commit } }),
    // 二创（以他人项目为模板建新项目）：CONTRACT.md §2.1 / CA@309110 `uh`（{name, llm_provider_id} 均可 null）
    remix: (appId, body = {}) =>
      call(`/apps/${encodeURIComponent(appId)}/remix`, {
        method: "POST",
        body: { name: body.name ?? null, llm_provider_id: body.llm_provider_id ?? null }
      }),
    // 保存项目能力：CONTRACT.md §2.8 / CA@305940 `Hm`（PUT {enabled, expected_config_revision}）
    setAppCapabilities: (appId, enabled, expectedConfigRevision) =>
      call(`/apps/${encodeURIComponent(appId)}/capabilities`, {
        method: "PUT",
        body: { enabled, expected_config_revision: expectedConfigRevision }
      }),

    // ---- 发布 -----------------------------------------------------------
    // 静态策略/就绪度都支持 timeout 覆盖：工具层按剩余预算钳制，保证在宿主 55s 硬超时内返回。
    publishPolicy: (opts = {}) => call("/apps/public-publish-policy", { timeout: opts.timeout }),
    publishUrlCapabilities: (opts = {}) => call("/apps/publish-url-capabilities", { timeout: opts.timeout }),
    publishReadiness: (appId, opts = {}) => call(`/apps/${encodeURIComponent(appId)}/publish/readiness`, { timeout: opts.timeout }),
    slugCheck: (appId, slug, opts = {}) => call(`/apps/${encodeURIComponent(appId)}/slug-check`, { query: { slug }, timeout: opts.timeout }),
    slugSuggest: (appId, opts = {}) => call(`/apps/${encodeURIComponent(appId)}/slug-suggest`, { timeout: opts.timeout }),

    // ---- 源码 / 检查点 --------------------------------------------------
    sourceTree: (appId) => call(`/apps/${encodeURIComponent(appId)}/source/tree`),
    sourceFile: (appId, path) =>
      call(`/apps/${encodeURIComponent(appId)}/source/file`, { query: { path } }),
    checkpoints: (appId, query) => call(`/apps/${encodeURIComponent(appId)}/checkpoints`, { query }),

    // ---- 灵感广场 / 活动 ------------------------------------------------
    gallery: (query, opts = {}) => call("/gallery", { query, timeout: opts.timeout }),
    favorites: () => call("/gallery/favorites"),
    // 收藏必须 PUT + {source:"gallery"}：上游 Kg（CA@323432）逐字如此；旧版 POST+{} 是必坏写法
    favorite: (appId) => call(`/gallery/favorites/${encodeURIComponent(appId)}`, { method: "PUT", body: { source: "gallery" } }),
    unfavorite: (appId) => call(`/gallery/favorites/${encodeURIComponent(appId)}`, { method: "DELETE" }),
    comments: (appId, query) => call(`/gallery/${encodeURIComponent(appId)}/comments`, { query }),
    // 发评论：CONTRACT.md §2.4 / CA@322341 `Fg`（POST {content}）
    postComment: (appId, content) => call(`/gallery/${encodeURIComponent(appId)}/comments`, { method: "POST", body: { content } }),
    announcements: () => call("/announcements/active"),
    announcementSurface: () => call("/announcements/surface"),

    // ---- AIGC（应用内沙箱中转） ------------------------------------------
    sandboxToken: (appId) => call("/sandbox-token/exchange", { method: "POST", body: { app_id: appId } })
  }
}
