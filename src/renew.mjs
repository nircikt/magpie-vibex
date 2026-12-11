import { decodeJwt, jwtExpiry } from "./auth.mjs"
import { UC, WEB_ORIGIN } from "./context.mjs"
import { request, str } from "./http.mjs"
import { writeSession } from "./session.mjs"
import { accountSession, currentCredential } from "./store.mjs"

// 自动续期（1.3.0）：RH 的 /uc/token/refresh 接受「仍有效的 access」或「refresh_token」作 Bearer，
// 回 {access_token, refresh_token, expire_in}（实测 access +24h、refresh +48h）。
// 过期 access 会被鉴权层 412 拒（无宽限），所以必须在过期前主动续；refresh_token 把窗口拉到 48h。
// 每次续期都回新的 refresh_token，只要插件在 48h 内续过一次就永不再需要浏览器。
export const RENEW_AHEAD_MS = 30 * 60 * 1000 // 请求路径：剩 <30min 就顺手续
export const KEEPALIVE_INTERVAL_MS = 30 * 60 * 1000 // 保活巡检间隔
export const KEEPALIVE_AHEAD_MS = 12 * 60 * 60 * 1000 // 保活：剩 <12h 就续（空闲也自维持）

/** 服务端续期：Bearer 可以是有效 access 或 refresh_token。失败永不抛，返回 {ok:false,...}。 */
export async function serverRefresh(token, { fetchImpl, signal, timeoutMs = 12_000, host = UC } = {}) {
  const seed = str(token).trim()
  if (!seed) return { ok: false, reason: "empty" }
  // 双域兜底：www 主站失败时换 vibex 域（两域实测都挂同一套 /uc；某域被维护/限流不至于阻断续期）。
  const hosts = [...new Set([str(host).trim() || UC, `${WEB_ORIGIN}/uc`])]
  let last = { ok: false, reason: "auth" }
  for (const base of hosts) {
    const result = await request({
      url: `${base}/token/refresh`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${seed}`,
        "content-type": "application/json",
        "rh-client-type": "5"
      },
      timeoutMs,
      fetchImpl,
      signal
    })
    const json = result.json
    if (!result.ok || !json || Number(json.code) !== 0) {
      last = { ok: false, reason: "auth", status: result.status, json }
      continue
    }
    const data = json.data ?? {}
    const accessToken = str(data.access_token)
    if (!accessToken) {
      last = { ok: false, reason: "shape", json }
      continue
    }
    return {
      ok: true,
      accessToken,
      refreshToken: str(data.refresh_token),
      expireIn: Number(data.expire_in) || null,
      expiresAt: jwtExpiry(accessToken),
      identify: str(data.identify)
    }
  }
  return last
}

// 同账号并发只续一次（跨模块实例共享），避免请求洪峰把续期端点打爆 / 互相踩轮换。
const renewTasks = (globalThis.__magpieVibexRenewTasks ??= new Map())

/**
 * 主动续期：access 剩余寿命 > aheadMs 时原样返回（不打网络）；否则用 refresh_token（优先）
 * 或 access 本身去服务端续，成功写回本账号分会话并返回新 access。归属不符（sub 对不上）拒绝收养。
 */
export async function ensureFreshWeb(
  directory,
  { webToken, refreshToken, fp, userId, fetchImpl, aheadMs = RENEW_AHEAD_MS } = {}
) {
  const current = str(webToken).trim()
  const expiry = jwtExpiry(current)
  if (expiry !== null && expiry - Date.now() > aheadMs) return current
  const seed = str(refreshToken).trim() || current
  if (!seed) return current
  const taskKey = str(fp)
  const inflight = renewTasks.get(taskKey)
  if (inflight) return inflight
  const task = (async () => {
    const renewed = await serverRefresh(seed, { fetchImpl })
    if (!renewed.ok) return current
    const got = str(decodeJwt(renewed.accessToken)?.sub ?? "")
    const expected = str(userId).trim()
    if (expected && got && expected !== got) return current
    writeSession(
      directory,
      {
        webToken: renewed.accessToken,
        refreshToken: renewed.refreshToken || str(refreshToken).trim(),
        userId: got || expected
      },
      fp || undefined
    )
    return renewed.accessToken
  })().finally(() => renewTasks.delete(taskKey))
  renewTasks.set(taskKey, task)
  return task
}

/**
 * 保活定时器：进程内只装一份（globalThis 守卫），每 intervalMs 巡检当前账号，
 * access 剩 < aheadMs 就服务端续。unref 不拖住宿主退出；装载即先跑一次。
 */
export function startKeepalive({
  directory,
  fetchImpl,
  intervalMs = KEEPALIVE_INTERVAL_MS,
  aheadMs = KEEPALIVE_AHEAD_MS
} = {}) {
  if (globalThis.__magpieVibexKeepalive) return globalThis.__magpieVibexKeepalive
  const tick = async () => {
    try {
      const stored = currentCredential(directory)
      const webToken = str(stored?.webToken).trim()
      if (!webToken) return
      const { fingerprint, session } = accountSession(directory, {
        webToken,
        apiKey: str(stored?.apiKey),
        userId: str(stored?.userId)
      })
      await ensureFreshWeb(directory, {
        webToken: str(session.webToken).trim() || webToken,
        refreshToken: str(session.refreshToken),
        fp: fingerprint,
        userId: str(stored?.userId),
        fetchImpl,
        aheadMs
      })
    } catch {
      // 保活失败静默：下次巡检或请求路径再续
    }
  }
  const timer = setInterval(tick, intervalMs)
  if (timer.unref) timer.unref()
  globalThis.__magpieVibexKeepalive = timer
  tick()
  return timer
}