import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"

import { PROVIDER } from "./context.mjs"
import { isJwt, newerWebToken } from "./auth.mjs"
import { readJsonCached } from "./json-cache.mjs"
import { listSessionFingerprints, readSession, removeSession, writeSession } from "./session.mjs"

// 和 magpie 自己的凭据库对齐：Linux/mac 走 XDG_CONFIG_HOME，Windows 走 %USERPROFILE%\.config。
export const CONFIG_HOME = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")

export function storePath(directory) {
  if (process.env.VIBEX_AUTH_STORE) return process.env.VIBEX_AUTH_STORE
  // 宿主给 ctx.directory 时优先用它（插件目录内的 plugin-auth.json）
  if (typeof directory === "string" && directory) return join(directory, "plugin-auth.json")
  return join(CONFIG_HOME, "magpie", "plugin-auth.json")
}

export function readStore(directory) {
  // M12：进程内缓存（命中 2s / 未命中 2s，mtime+size+ctime+ino 失效，见 json-cache），不再每请求读盘解析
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
  const metaWeb = String(metadata.vibexToken ?? "").trim()
  // P3：与 auth.mjs/llm.mjs 用同一个 isJwt 判据（三段各 ≥8 字符），消除「store 认 web、loader 认 apiKey」的分类分歧。
  const isWeb = isJwt(top)
  const topWeb = isWeb ? top : ""
  // 1.3.14：两枚皆 web 时按 exp 择优（外部部分写只改 key 会让 metadata 停旧，旧版无条件 metadata 优先）。
  const webToken = metaWeb && topWeb ? (newerWebToken(metaWeb, topWeb) || metaWeb) : (metaWeb || topWeb)
  return {
    webToken,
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
 *
 * 1.3.4：再加一层「指纹漂移认领」。指纹来自 `credentialFingerprint()`，它优先用
 * `metadata.userId`，缺失时退化成凭据哈希——而宿主那边 userId 是会变的输入
 * （`accounts import` 少带字段、GUI 编辑 metadata、插件升级前后的老写法）。
 * 一旦 userId 在某次读取里缺席，同一账号的会话就换了名字，表现为「登录过却未登录」，
 * 续期时还会重铸一枚 refresh_token（48h 窗口清零、旧文件变孤儿）。
 * 所以按「会话里记的 userId」→「会话里记的凭据本体」两级比对认领，认出来就迁到
 * 当前指纹名下并清掉旧文件；两级都对不上就不认（宁可重登，也不跨账号串号）。
 */
export function accountSession(directory, credential = {}) {
  let fp = credentialFingerprint(credential)
  if (!fp) return { fingerprint: "", session: readSession(directory) }
  const empty = (s) => !s || (!s.webToken && !s.apiKey && !s.userId && !s.refreshToken)
  let session = readSession(directory, fp)
  // 1.3.18：入参 userId 统一 trim（调用方除已 trim 的 store/plugin 外，还有 usage/llm 工具路径
  // 直传的会话/记录值）——带空白的 userId 让 sameUser 比对失配，同账号的漂移认领失效。
  const userId = String(credential.userId ?? "").trim()
  const webToken = String(credential.webToken ?? "").trim()
  const apiKey = String(credential.apiKey ?? "").trim()
  if (empty(session)) {
    // 旧全局文件（无指纹）也一样：userId 或凭据本体对得上才认
    const legacy = readSession(directory)
    const legacyUserId = String(legacy.userId ?? "")
    const sameUser = Boolean(legacyUserId && userId && legacyUserId === userId)
    // 1.3.6：apiKey 可被多账号共享（options.rhApiKey / 本机同一把 key），绝不能单独当归属证据——
    // 否则 A（userId 缺失）会认领 B 的会话，把 B 的 webToken/userId 串进 A（烧 B 额度）。
    // 只有「候选不含 webToken」的纯 apiKey 会话才允许用 apiKey 认领（不会串进别人的网页令牌）。
    const sameToken = Boolean(
      (webToken && String(legacy.webToken ?? "").trim() === webToken) ||
        (apiKey && !String(legacy.webToken ?? "").trim() && String(legacy.apiKey ?? "").trim() === apiKey)
    )
    if (!empty(legacy) && (sameUser || sameToken)) session = legacy
  }
  if (empty(session)) {
    for (const other of listSessionFingerprints(directory)) {
      if (other === fp) continue
      const candidate = readSession(directory, other)
      if (empty(candidate)) continue
      const candidateUserId = String(candidate.userId ?? "")
      const sameUser = Boolean(candidateUserId && userId && candidateUserId === userId)
      // 凭据本体相同 = 就是这枚令牌的会话（轮换后对不上，所以只当第二证据）。
      // 1.3.6：apiKey 共享，仅当候选无 webToken 时才作证据（防跨账号认领网页令牌）。
      const sameToken = Boolean(
        (webToken && String(candidate.webToken ?? "").trim() === webToken) ||
          (apiKey && !String(candidate.webToken ?? "").trim() && String(candidate.apiKey ?? "").trim() === apiKey)
      )
      if (!sameUser && !sameToken) continue
      session = candidate
      // 1.3.7：纯 apiKey 认领（候选无 webToken，归属未验）绝不把指纹钉到候选 userId——
      // 否则 A 的指纹=B，B 一旦网页登录把 webToken 写进同一文件，A 直接命中 B 的网页令牌（两步串号后门）。
      // 只就地借用候选内容（apiKey 等），不迁移文件、不改指纹。
      const webEvidence = Boolean(String(candidate.webToken ?? "").trim())
      if (!sameUser && !webEvidence) break
      // sameUser 时当前指纹已是对的；sameToken（有网页令牌佐证）时用会话里的 userId 把指纹钉正
      const pinned = sameUser ? fp : credentialFingerprint({ userId: candidateUserId, webToken: candidate.webToken, apiKey: candidate.apiKey })
      if (pinned && pinned !== other && writeSession(directory, candidate, pinned).ok) {
        removeSession(directory, other)
        fp = pinned
      }
      break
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
  // 1.3.14（P1）：具名账号凭据全空且无 userId 时指纹必为 ""——旧版走 accountSession 的 fp=""
  // 分支直读全局会话文件，把他人令牌/身份缝进本账号（跨账号凭据泄漏，A 的工具静默烧 B 额度）。
  // 空凭据如实未登录（needToken 回身份白名单），绝不借全局会话。无账号库的全局兜底在上方分支，不受影响。
  if (!base.webToken && !base.apiKey && !String(base.userId ?? "").trim()) return { ...base, fingerprint: "" }
  const { fingerprint, session } = accountSession(directory, base)
  base.fingerprint = fingerprint
  // 1.3.6：会话与账号记录两枚令牌都在时取 exp 更大者（续期写盘失败后会话停在旧 token，
  // 旧写法无条件会话优先 → 永久 412，宿主手里的新令牌从没被看过）。
  const webToken = newerWebToken(String(session.webToken ?? "").trim(), String(base.webToken ?? "").trim())
  const apiKey = String(session.apiKey ?? "").trim()
  if (webToken) base.webToken = webToken
  if (apiKey) {
    base.apiKey = apiKey
    base.chatReady = true
    // 1.3.8：`??` 不跳空串——会话 chatKeySource:"" 会抹掉记录里的真实来源，取首个非空。
    base.chatKeySource = String(session.chatKeySource ?? "").trim() || String(base.chatKeySource ?? "").trim() || "session"
  }
  // 1.3.6：纯 apiKey 认领（候选无 webToken）不许把别人的 userId/name 串进本账号。
  // 1.3.7：删掉 `!base.userId` 逃逸口——无网页令牌佐证的会话身份一律不收养（共享 key 下
  // 会话里的 userId 可能是别人的），只有会话带网页令牌（归属已验）才采纳会话身份。
  if (session.userId && String(session.webToken ?? "").trim()) base.userId = String(session.userId)
  if (session.name && String(session.webToken ?? "").trim()) base.name = String(session.name)
  return base
}
