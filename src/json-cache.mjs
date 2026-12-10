// 凭据库 / 会话文件的进程内读缓存（M12）：命中 30s、未命中 5s，mtime+size 失效。
// 避免每个请求都 readFileSync+parse 两个文件；写入方写完必须 invalidateJsonCache(path)。
import { readFileSync, statSync } from "node:fs"

const HIT_TTL_MS = 30_000
const MISS_TTL_MS = 5_000
// 挂 globalThis（参照 ws-bridge）：网关与 GUI 双份加载共享同一份读缓存，不再各读各的盘。
const cache = (globalThis.__magpieVibexJsonCache ??= new Map())

export function readJsonCached(path) {
  const now = Date.now()
  let stat = null
  try {
    stat = statSync(path)
  } catch {
    stat = null
  }
  const hit = cache.get(path)
  if (hit && now - hit.at < (hit.found ? HIT_TTL_MS : MISS_TTL_MS)) {
    if (!stat && !hit.found) return hit.data
    if (stat && hit.found && stat.mtimeMs === hit.mtimeMs && stat.size === hit.size) return hit.data
  }
  let data = {}
  let found = false
  if (stat) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"))
      if (parsed && typeof parsed === "object") {
        data = parsed
        found = true
      }
    } catch {
      // 坏文件按空处理，但不缓存（下次重读，给写入方修复机会）
    }
  }
  cache.set(path, { data, found, at: now, mtimeMs: stat?.mtimeMs ?? 0, size: stat?.size ?? 0 })
  return data
}

export function invalidateJsonCache(path) {
  if (path) cache.delete(path)
  else cache.clear()
}