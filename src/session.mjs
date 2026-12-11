import { chmodSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"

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
  // 1.3.2：base 兜底可能**恰好等于账号库路径**——custom VIBEX_AUTH_STORE 的基名不是 plugin-auth.json 时
  // replace 不匹配，base 原样就是账号库文件。那时 writeSession(undefined, …) 会把 {webToken,apiKey}
  // 当伪账号并进 plugin-auth.json，坏库时甚至整库被会话覆盖。这里强制换到同目录的会话文件名。
  const session = sameStorePath(base, directory) ? join(dirname(base), "vibex-session.json") : base
  if (!fp) return session
  // ③：基名非 .json 结尾也要追加指纹后缀（否则 env 自定义基名下隔离静默失效）。
  return /\.json$/u.test(session) ? session.replace(/\.json$/u, `-${fp}.json`) : `${session}-${fp}`
}

function sameStorePath(path, directory) {
  try {
    // 1.3.3：只比 basename 会漏 —— VIBEX_SESSION_FILE 指向**另一个目录**里的同名 plugin-auth.json 时
    // 判定为「不是账号库」，会话就被改名写到那个目录去（凭据落进别人的目录，ACL 由那边决定）。
    // 先比解析后的绝对路径，退一步再比基名（storePath 可能因目录不存在而无法解析）。
    return resolve(path) === resolve(storePath(directory)) || basename(path) === basename(storePath(directory))
  } catch {
    return false
  }
}

export function readSession(directory, fingerprint) {
  const parsed = readJsonCached(sessionPath(directory, fingerprint))
  return parsed && typeof parsed === "object" ? parsed : {}
}

/**
 * 列出该目录下所有「分账号」会话文件的指纹（vibex-session-<fp>.json）。
 * 用途只有一个：指纹漂移时认领旧文件。指纹曾在 userId 与「凭据哈希」之间切换过
 * （宿主改写/丢掉 metadata.userId、accounts import 少字段、升级前的老写法），
 * 于是同一账号的会话可能躺在另一个名字下；不认领就会表现为「明明登录过却未登录」，
 * 并在续期时重铸一枚 refresh_token 把 48h 窗口清零。
 * 全局文件（vibex-session.json）与崩溃残留（.tmp-…）都不算。
 */
export function listSessionFingerprints(directory) {
  const base = sessionPath(directory, "")
  // 1.3.6：列表口径必须与 sessionPath 的写入口径一致——基名非 .json 时写入是 `${base}-${fp}`（无后缀），
  // 旧列表只认 .json 结尾 → 自定义基名下永远列不出 → 指纹漂移认领静默失效。
  const jsonBase = /\.json$/u.test(base)
  const stem = basename(base).replace(/\.json$/u, "")
  let names = []
  try {
    names = readdirSync(dirname(base))
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.startsWith(`${stem}-`)) continue
    if (jsonBase && !name.endsWith(".json")) continue
    if (name.includes(".tmp-")) continue
    const fp = jsonBase ? name.slice(stem.length + 1, -".json".length) : name.slice(stem.length + 1)
    if (!/^[A-Za-z0-9_-]{1,64}$/u.test(fp)) continue
    out.push(fp)
  }
  return out
}

// 迁移成功后删掉旧指纹文件（内容已完整写到新文件）。失败不影响本次读取。
export function removeSession(directory, fingerprint) {
  try {
    unlinkSync(sessionPath(directory, fingerprint))
    invalidateJsonCache(sessionPath(directory, fingerprint))
    return true
  } catch {
    return false
  }
}

// 崩溃残留的 .tmp-<pid>-<ms> 里是完整凭据：读取路径不会误读，但文件会一直躺着。写入前顺手清 1 小时前的。
function sweepStaleTmp(path) {
  const dir = dirname(path)
  const prefix = `${basename(path)}.tmp-`
  const cutoff = Date.now() - 3_600_000
  let names = []
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    const full = join(dir, name)
    try {
      if (statSync(full).mtimeMs > cutoff) continue
      unlinkSync(full)
    } catch {
      // 并发/权限问题都不影响本次写入
    }
  }
}

// POSIX 上 mode 0600 由 open(2) 直接生效；Windows 上 mode 只映射只读位、不设 DACL，
// 权限完全靠继承（实测会话文件对 Authenticated Users 可读写）。这里补一次 chmod 让 POSIX
// 语义在 rename 后仍然成立，并对 Windows 的宽权限给出一次性告警（不阻塞，不假装已修好）。
let warnedLoosePerms = false
function enforcePermissions(path) {
  try {
    chmodSync(path, 0o600)
  } catch {
    // Windows / 无权限都不致命
  }
  // 测试进程（node --test）里不刷这条告警，免得测试输出被噪声污染
  if (process.platform !== "win32" || warnedLoosePerms || process.env.NODE_TEST_CONTEXT) return
  try {
    const mode = statSync(path).mode & 0o077
    if (mode !== 0) {
      warnedLoosePerms = true
      process.emitWarning?.(
        `VibeX 会话文件对本机其他用户可读（mode & 0o077 = ${mode.toString(8)}）：Windows 不支持 POSIX 权限位，` +
          `ACL 由父目录继承。文件含网页令牌与 API Key，建议把 ${dirname(path)} 的 ACL 收紧到仅本人/SYSTEM/Administrators。`,
        { code: "VIBEX_LOOSE_PERMS" }
      )
    }
  } catch {
    // 读 stat 失败就算了
  }
}

// M5：tmp+rename 原子写（半截 JSON 不会砸掉有效会话），mode 0600（POSIX 上仅本人可读）。
export function writeSession(directory, patch = {}, fingerprint) {
  const path = sessionPath(directory, fingerprint)
  // 双保险：任何情况下都不许把会话写进账号库
  if (basename(path) === basename(storePath(directory))) {
    return { ok: false, error: `拒绝写入：会话路径与账号库路径相同（${path}）` }
  }
  const current = readSession(directory, fingerprint)
  const next = { ...current, ...patch, updatedAt: Date.now() }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
  try {
    mkdirSync(dirname(path), { recursive: true })
    sweepStaleTmp(path)
    writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 })
    renameSync(tmp, path)
    enforcePermissions(path)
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

// 登出：必须连 refreshToken 一起清。只清 webToken/apiKey 时，下一次 ensureFreshWeb 会拿旧
// refresh_token 铸出新的 access —— 表现为「登出后又自动复活」。
export function clearSession(directory, fingerprint) {
  return writeSession(directory, { webToken: "", apiKey: "", refreshToken: "", refreshExpiresAt: 0, userId: "" }, fingerprint)
}
