import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname } from "node:path"

import { storePath } from "./store.mjs"

// 插件自己的会话缓存：不碰 magpie 的 plugin-auth.json（工作区铁律：宿主会用内存态回写，改写有抹号风险）。
// 这里只存「浏览器里最新的网页令牌」和「插件自己创建/重置得到的完整 API Key」，
// 读取时覆盖账号库里的旧值 —— RH 令牌按 epoch 轮换，旧令牌会立刻 412，必须能就地刷新。
export function sessionPath(directory) {
  if (process.env.VIBEX_SESSION_FILE) return process.env.VIBEX_SESSION_FILE
  return storePath(directory).replace(/plugin-auth\.json$/u, "vibex-session.json")
}

export function readSession(directory) {
  try {
    const parsed = JSON.parse(readFileSync(sessionPath(directory), "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export function writeSession(directory, patch = {}) {
  const path = sessionPath(directory)
  const current = readSession(directory)
  const next = { ...current, ...patch, updatedAt: Date.now() }
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify(next, null, 2), "utf8")
    return { ok: true, path }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  }
}

export function clearSession(directory) {
  return writeSession(directory, { webToken: "", apiKey: "" })
}