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
      // 200 也可能藏业务错误信封（code≠0/200）：归一为失败，避免 17 个工具假成功（坑 A9/K3）。
      const bizCode = result.json?.code
      if (bizCode !== undefined && bizCode !== null && Number(bizCode) !== 0 && Number(bizCode) !== 200) {
        return { ok: false, reason: "http", status: result.status, error: describeError(result), json: result.json }
      }
      return { ok: true, reason: "ok", status: result.status, data: result.json ?? result.text }
    }
    if (isVibexAuthFailure(result.json) || result.status === 401 || result.status === 403) {
      // authRejected：鉴权层在业务 handler 之前就拒了，请求可证明没执行——写操作（POST/DELETE/PATCH）
      // 只有带上这个标记才允许刷新令牌后重试（M7，防重复建项目/重复删/重复提交）。
      return { ok: false, reason: "auth", authRejected: true, status: result.status, error: "VibeX 登录态无效或已过期", json: result.json }
    }
    return {
      ok: false,
      reason: result.reason === "ok" ? "http" : result.reason,
      status: result.status,
      error: describeError(result),
      json: result.json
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
    appCapabilities: (appId, locale) =>
      call(`/apps/${encodeURIComponent(appId)}/capabilities`, { query: { locale } }),
    setAppLlmProvider: (appId, providerId) =>
      call(`/apps/${encodeURIComponent(appId)}/llm-provider`, {
        method: "PATCH",
        body: { provider_id: providerId }
      }),

    // ---- 发布 -----------------------------------------------------------
    publishPolicy: () => call("/apps/public-publish-policy"),
    publishUrlCapabilities: () => call("/apps/publish-url-capabilities"),
    publishReadiness: (appId) => call(`/apps/${encodeURIComponent(appId)}/publish/readiness`),
    slugCheck: (appId, slug) => call(`/apps/${encodeURIComponent(appId)}/slug-check`, { query: { slug } }),
    slugSuggest: (appId) => call(`/apps/${encodeURIComponent(appId)}/slug-suggest`),

    // ---- 源码 / 检查点 --------------------------------------------------
    sourceTree: (appId) => call(`/apps/${encodeURIComponent(appId)}/source/tree`),
    sourceFile: (appId, path) =>
      call(`/apps/${encodeURIComponent(appId)}/source/file`, { query: { path } }),
    checkpoints: (appId, query) => call(`/apps/${encodeURIComponent(appId)}/checkpoints`, { query }),

    // ---- 灵感广场 / 活动 ------------------------------------------------
    gallery: (query, opts = {}) => call("/gallery", { query, timeout: opts.timeout }),
    favorites: () => call("/gallery/favorites"),
    favorite: (appId) => call(`/gallery/favorites/${encodeURIComponent(appId)}`, { method: "POST", body: {} }),
    unfavorite: (appId) => call(`/gallery/favorites/${encodeURIComponent(appId)}`, { method: "DELETE" }),
    comments: (appId, query) => call(`/gallery/${encodeURIComponent(appId)}/comments`, { query }),
    announcements: () => call("/announcements/active"),
    announcementSurface: () => call("/announcements/surface"),

    // ---- AIGC（应用内沙箱中转） ------------------------------------------
    sandboxToken: (appId) => call("/sandbox-token/exchange", { method: "POST", body: { app_id: appId } })
  }
}
