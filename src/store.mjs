import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER } from "./context.mjs"
import { isJwt } from "./auth.mjs"
import { readJsonCached } from "./json-cache.mjs"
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
  // M12：进程内缓存（命中 30s / 未命中 5s，mtime+size 失效），不再每请求读盘解析
  const parsed = readJsonCached(storePath(directory))
  return parsed && typeof parsed === "object" ? parsed : {}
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
  // 契约 B3：key 优先（续期写回顶层 key 后，旧 access 不得压掉新值）；与 llm.mjs 读取器同序。
  // 1.3.2：`??` 只跳过 null/undefined，不跳空串——{key:"", access:<JWT>} 的老记录会被判成未登录（整号 401）。
  const top = (String(auth?.key ?? "").trim() || String(auth?.access ?? "").trim() || String(auth?.apiKey ?? "").trim())
  const webToken = String(metadata.vibexToken ?? "").trim()
  // P3：与 auth.mjs/llm.mjs 用同一个 isJwt 判据（三段各 ≥8 字符），消除「store 认 web、loader 认 apiKey」的分类分歧。
  const isWeb = isJwt(top)
  return {
    webToken: webToken || (isWeb ? top : ""),
    apiKey: isWeb ? "" : top,
    userId: String(metadata.userId ?? "").trim(),
    name: String(metadata.displayName ?? metadata.name ?? "").trim(),
    plan: String(metadata.plan ?? "").trim(),
    chatReady: metadata.chatReady === true,
    chatKeySource: String(metadata.chatKeySource ?? "").trim()
  }
}

/**
 * 账号指纹（C3）：userId 优先（令牌轮换也不变），否则取凭据 SHA-256 前 16 位。
 * 只用于分文件/分缓存，绝不进日志或返回值里的凭据字段。
 */
export function credentialFingerprint({ webToken, apiKey, userId } = {}) {
  const rawUid = String(userId ?? "").trim()
  const uid = rawUid.replace(/[^A-Za-z0-9_-]/gu, "")
  // 1.3.2：只接受「无损、且长度安全」的 userId 直接当文件名。
  //  - 240 字符的指纹会拼出 >260 字符路径 → Windows MAX_PATH 写入失败，令牌轮换永远落不了盘；
  //  - sanitize 有损时 "a/b" 与 "ab" 折叠成同一文件 → 两个账号共用一个会话，串用令牌。
  if (uid && uid === rawUid && uid.length <= 64) return uid
  const seed = String(webToken || apiKey || "").trim()
  if (!seed) return ""
  return createHash("sha256").update(seed).digest("hex").slice(0, 16)
}

/**
 * 按账号读会话（C3）：只认本账号指纹的分文件；分文件不存在时才考虑旧全局文件，
 * 且仅当 userId 一致或凭据指纹一致才收养（升级迁移），绝不把别的账号的会话拿过来。
 */
export function accountSession(directory, credential = {}) {
  const fp = credentialFingerprint(credential)
  if (!fp) return { fingerprint: "", session: readSession(directory) }
  let session = readSession(directory, fp)
  if (!session.webToken && !session.apiKey && !session.userId) {
    const legacy = readSession(directory)
    const legacyUserId = String(legacy.userId ?? "")
    const userId = String(credential.userId ?? "")
    const legacyFp = credentialFingerprint({ webToken: legacy.webToken, apiKey: legacy.apiKey })
    if ((legacyUserId && userId && legacyUserId === userId) || (legacyFp && legacyFp === fp)) {
      session = legacy
    }
  }
  return { fingerprint: fp, session }
}

/**
 * 当前登录的 VibeX 账号。传 accountKey 时取指定账号（请求方账号是权威，C3）；
 * 不传时取第一个（仅供无账号作用域的工具兜底）。会话缓存按账号指纹隔离，
 * 同账号的新令牌/新 key 覆盖账号库旧值，跨账号绝不串。
 */
export function currentCredential(directory, accountKey) {
  const store = readStore(directory)
  const keys = accountKeys(store)
  // N4：指定了 accountKey 就必须精确命中——未命中返回 null，绝不静默回落第一个账号（串号烧额度）。
  if (accountKey && !keys.includes(accountKey)) return null
  const key = accountKey || keys[0]
  if (!key) {
    // 账号库还没写（例如刚装完插件），但会话缓存里已有可用凭据时也要能干活
    const session = readSession(directory)
    if (!session.webToken && !session.apiKey) return null
    return {
      accountKey: PROVIDER,
      fingerprint: "",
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
  const { fingerprint, session } = accountSession(directory, base)
  base.fingerprint = fingerprint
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
