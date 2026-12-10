import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER } from "./context.mjs"
import { readSession } from "./session.mjs"

// 和 magpie 自己的凭据库对齐：Linux/mac 走 XDG_CONFIG_HOME，Windows 走 %USERPROFILE%\.config。
export const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")

export function storePath(directory) {
  if (process.env.VIBEX_AUTH_STORE) return process.env.VIBEX_AUTH_STORE
  // 宿主给 ctx.directory 时优先用它（插件目录内的 plugin-auth.json）
  if (typeof directory === "string" && directory) return join(directory, "plugin-auth.json")
  return join(CONFIG_HOME, "magpie", "plugin-auth.json")
}

export function readStore(directory) {
  try {
    return JSON.parse(readFileSync(storePath(directory), "utf8")) ?? {}
  } catch {
    return {}
  }
}

export function accountKeys(store = readStore()) {
  return Object.keys(store).filter((key) => key === PROVIDER || key.startsWith(`${PROVIDER}#`))
}

/**
 * 从 magpie 账号记录里取两把凭据：
 *   webToken  —— Rh-Accesstoken（站点接口用）
 *   apiKey    —— RunningHub API Key（LLM 网关 / OpenAPI 用）
 * 历史记录可能只存了 key（顶层），按类型判断落到哪一边。
 */
export function readCredential(auth) {
  const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
  const top = String(auth?.access ?? auth?.key ?? "").trim()
  const webToken = String(metadata.vibexToken ?? "").trim()
  const isJwt = /^eyJ[A-Za-z0-9_-]{8,}\./u.test(top)
  return {
    webToken: webToken || (isJwt ? top : ""),
    apiKey: isJwt ? "" : top,
    userId: String(metadata.userId ?? "").trim(),
    name: String(metadata.displayName ?? metadata.name ?? "").trim(),
    plan: String(metadata.plan ?? "").trim(),
    chatReady: metadata.chatReady === true,
    chatKeySource: String(metadata.chatKeySource ?? "").trim()
  }
}

/** 当前登录的 VibeX 账号（多账号时取第一个）；插件会话缓存里的新令牌/新 key 覆盖账号库旧值 */
export function currentCredential(directory) {
  const store = readStore(directory)
  const key = accountKeys(store)[0]
  const session = readSession(directory)
  if (!key) {
    // 账号库还没写（例如刚装完插件），但会话缓存里已有可用凭据时也要能干活
    if (!session.webToken && !session.apiKey) return null
    return {
      accountKey: PROVIDER,
      webToken: String(session.webToken ?? ""),
      apiKey: String(session.apiKey ?? ""),
      userId: String(session.userId ?? ""),
      name: String(session.name ?? ""),
      plan: "",
      chatReady: Boolean(session.apiKey),
      chatKeySource: String(session.chatKeySource ?? "")
    }
  }
  const entry = store[key]
  if (!entry || typeof entry !== "object") return null
  const base = { accountKey: key, ...readCredential(entry) }
  const webToken = String(session.webToken ?? "").trim()
  const apiKey = String(session.apiKey ?? "").trim()
  if (webToken) base.webToken = webToken
  if (apiKey) {
    base.apiKey = apiKey
    base.chatReady = true
    base.chatKeySource = String(session.chatKeySource ?? base.chatKeySource ?? "session")
  }
  if (session.userId) base.userId = String(session.userId)
  if (session.name) base.name = String(session.name)
  return base
}
