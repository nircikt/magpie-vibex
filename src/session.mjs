import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { invalidateJsonCache, readJsonCached } from "./json-cache.mjs"
import { storePath } from "./store.mjs"

// 插件自己的会话缓存：不碰 magpie 的 plugin-auth.json（工作区铁律：宿主会用内存态回写，改写有抹号风险）。
// 这里只存「浏览器里最新的网页令牌」和「插件自己创建/重置得到的完整 API Key」，
// 读取时覆盖账号库里的旧值 —— RH 令牌按 epoch 轮换，旧令牌会立刻 412，必须能就地刷新。
// C3：会话文件按账号指纹分文件（vibex-session-<fp>.json），多账号绝不共享一个全局文件；
// 不带指纹 = 无账号作用域（刚装完插件 / 工具兜底），沿用旧全局文件名。
export function sessionPath(directory, fingerprint) {
  const fp = String(fingerprint ?? "").replace(/[^A-Za-z0-9_-]/gu, "")
  // env 覆盖只换基名，绝不豁免指纹隔离（否则测试/自定义路径下多账号共用一个文件 → 串号）。
  const base = process.env.VIBEX_SESSION_FILE || storePath(directory).replace(/plugin-auth\.json$/u, "vibex-session.json")
  if (!fp) return base
  // ③：基名非 .json 结尾也要追加指纹后缀（否则 env 自定义基名下隔离静默失效）。
  return /\.json$/u.test(base) ? base.replace(/\.json$/u, `-${fp}.json`) : `${base}-${fp}`
}

export function readSession(directory, fingerprint) {
  const parsed = readJsonCached(sessionPath(directory, fingerprint))
  return parsed && typeof parsed === "object" ? parsed : {}
}

// M5：tmp+rename 原子写（半截 JSON 不会砸掉有效会话），mode 0600（POSIX 上仅本人可读）。
export function writeSession(directory, patch = {}, fingerprint) {
  const path = sessionPath(directory, fingerprint)
  const current = readSession(directory, fingerprint)
  const next = { ...current, ...patch, updatedAt: Date.now() }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, path)
    invalidateJsonCache(path)
    return { ok: true, path }
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // tmp 可能根本没写出来
    }
    return { ok: false, error: String(error?.message ?? error) }
  }
}

export function clearSession(directory, fingerprint) {
  return writeSession(directory, { webToken: "", apiKey: "" }, fingerprint)
}