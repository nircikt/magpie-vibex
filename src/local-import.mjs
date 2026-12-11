import { readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

import { jwtExpiry } from "./auth.mjs"
import { isFullKey } from "./rh-key.mjs"

// VibeX / RunningHub 把网页令牌同时写在 cookie（Rh-Accesstoken）和 localStorage（Rh-Accesstoken）。
// cookie 库（LevelDB 之外的 SQLite Cookies）在 Chrome 运行时被独占锁定，读不了；
// 而 Local Storage 的 leveldb .log/.ldb 允许共享读 —— 实测能直接 readFileSync。
// 所以「一键从本机导入」走 leveldb，不碰 Cookies 数据库。

const BROWSER_ROOTS = {
  win32: (env) => [
    ["Chrome", join(env.LOCALAPPDATA ?? "", "Google/Chrome/User Data")],
    ["Chrome Beta", join(env.LOCALAPPDATA ?? "", "Google/Chrome Beta/User Data")],
    ["Chromium", join(env.LOCALAPPDATA ?? "", "Chromium/User Data")],
    ["Edge", join(env.LOCALAPPDATA ?? "", "Microsoft/Edge/User Data")],
    ["Brave", join(env.LOCALAPPDATA ?? "", "BraveSoftware/Brave-Browser/User Data")],
    ["360 极速", join(env.LOCALAPPDATA ?? "", "360ChromeX/Chrome/User Data")],
    ["QQ 浏览器", join(env.LOCALAPPDATA ?? "", "Tencent/QQBrowser/User Data")]
  ],
  darwin: () => [
    ["Chrome", join(homedir(), "Library/Application Support/Google/Chrome")],
    ["Edge", join(homedir(), "Library/Application Support/Microsoft Edge")],
    ["Brave", join(homedir(), "Library/Application Support/BraveSoftware/Brave-Browser")],
    ["Chromium", join(homedir(), "Library/Application Support/Chromium")]
  ],
  linux: (env) => {
    const config = env.XDG_CONFIG_HOME ?? join(homedir(), ".config")
    return [
      ["Chrome", join(config, "google-chrome")],
      ["Chromium", join(config, "chromium")],
      ["Edge", join(config, "microsoft-edge")],
      ["Brave", join(config, "BraveSoftware/Brave-Browser")]
    ]
  }
}

const PROFILE_DIR = /^(?:Default|Profile \d+|Guest Profile)$/u
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu
const TOKEN_AFTER_KEY = /Rh-Accesstoken[^A-Za-z0-9]{0,24}(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/giu
const HOST_TOKEN =
  /(https?:\/\/[a-z0-9.:[\]-]+)[^A-Za-z0-9]{0,40}Rh-Accesstoken[^A-Za-z0-9]{0,24}(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/giu

// 1.3.2：域名必须真的落在 RunningHub 之下。原来的 `[a-z0-9.]*runninghub\\.[a-z.]+` 等于
// 「runninghub. 出现在 :// 之后任何位置」，https://runninghub.evil.com、
// https://attack.runninghub.cn.evil.com、https://runninghub.cn.attacker.net 全部命中，
// 再叠加「www 域优先」就会被诱饵顶掉真令牌（实测 pickBrowserToken 返回诱饵的 uid）。
export function isRunningHubHost(raw) {
  try {
    const hostname = new URL(String(raw)).hostname.toLowerCase()
    return (
      hostname === "runninghub.cn" ||
      hostname.endsWith(".runninghub.cn") ||
      hostname === "runninghub.com" ||
      hostname.endsWith(".runninghub.com")
    )
  } catch {
    return false
  }
}

// 0=无 host（弱），1=runninghub 子域，2=www.runninghub.cn（UC + /vc/api 都能用）
function hostRank(raw) {
  if (!raw) return 0
  try {
    const hostname = new URL(String(raw)).hostname.toLowerCase()
    if (hostname === "www.runninghub.cn") return 2
    return isRunningHubHost(raw) ? 1 : 0
  } catch {
    return 0
  }
}

export const LOCAL_IMPORT_HINT =
  "没在本机找到 VibeX 登录态：请先用浏览器打开 https://vibex.runninghub.cn/ 登录一次（RunningHub 账号），再点「一键导入本机登录态」；如果浏览器是自定义数据目录，改成粘贴 Rh-Accesstoken。"

function profileDirs(root) {
  const dirs = []
  let entries = []
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return dirs
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!PROFILE_DIR.test(entry.name)) continue
    dirs.push(join(root, entry.name))
  }
  return dirs
}

function levelDbFiles(profileDir) {
  const directory = join(profileDir, "Local Storage", "leveldb")
  const files = []
  let names = []
  try {
    names = readdirSync(directory)
  } catch {
    return files
  }
  for (const name of names) {
    if (!/\.(?:log|ldb)$/iu.test(name)) continue
    const path = join(directory, name)
    let mtime = 0
    try {
      mtime = statSync(path).mtimeMs
    } catch {
      continue
    }
    files.push({ path, mtime })
  }
  return files.sort((left, right) => right.mtime - left.mtime)
}

function claimsOf(token) {
  try {
    const payload = token.split(".")[1].replace(/-/gu, "+").replace(/_/gu, "/")
    const padded = payload.padEnd(payload.length + ((4 - (payload.length % 4)) % 4), "=")
    return JSON.parse(Buffer.from(padded, "base64").toString("utf8"))
  } catch {
    return null
  }
}

// RunningHub 的网页令牌特征：sub 是纯数字用户 id，且带 username / userRegion（实测载荷）
function isRunningHubToken(token) {
  const claims = claimsOf(token)
  if (!claims || typeof claims !== "object") return false
  if (!/^\d{6,}$/u.test(String(claims.sub ?? ""))) return false
  return Boolean(claims.username || claims.userRegion || claims.epoch)
}

// 1.3.2：leveldb 的 .log 在重度使用的 profile 里能到几十上百 MB（实测 40MB 单文件同步读 57ms，
// 且 latin1 再翻一倍内存）。本模块在 oauth 回调与 412 自愈热路径上同步调用，必须设上限。
const MAX_LEVELDB_BYTES = 8 * 1024 * 1024

// 1.3.11（效率）：SSO 轮询每 2s 全量重扫 LevelDB（180s 预算最多 90 轮），文件没变也整份
// readFileSync + 3 个全局正则——实测 36MB 夹具单轮 39ms，90 轮同步读 3.17GB、阻塞主线程 3.9s。
// 按「mtimeMs+size+ctimeMs+ino 未变」复用上一轮命中结果；文件变了才重读。
// 1.3.12：判据对齐 json-cache.sameFile——旧版只看 mtime+size，弱于本仓库 1.3.2 收紧的标准
// （NTFS 同毫秒等长覆盖 mtime 完全相同；ctime 每次写必更新、ino 识别删除重建）。
const FILE_SCAN_CACHE = new Map()
const FILE_SCAN_CACHE_MAX = 512
// 测试钩子：验证 memo 复用/失效判据（生产不用）。
export const fileScanInternals = { FILE_SCAN_CACHE }

function tokensInFile(path) {
  let stat
  try {
    stat = statSync(path)
  } catch {
    FILE_SCAN_CACHE.delete(path)
    return []
  }
  if (stat.size > MAX_LEVELDB_BYTES) return []
  const cached = FILE_SCAN_CACHE.get(path)
  if (
    cached &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size &&
    cached.ctimeMs === stat.ctimeMs &&
    cached.ino === stat.ino
  ) {
    return cached.hits
  }
  let buffer
  try {
    buffer = readFileSync(path)
  } catch {
    return []
  }
  const text = buffer.toString("latin1")
  const hits = []
  const push = (token, host, weak = false) => {
    if (hits.some((item) => item.token === token)) return
    if (!isRunningHubToken(token)) return
    hits.push({ token, host: host || "", weak })
  }
  // 先按「域名 + 键名」精确取：www 域的令牌能同时用于 UC 与 /vc/api，vibex 域的只能用于 /vc/api（实测）
  for (const match of text.matchAll(HOST_TOKEN)) {
    if (!isRunningHubHost(match[1])) continue
    push(match[2], match[1])
  }
  for (const match of text.matchAll(TOKEN_AFTER_KEY)) push(match[1], "")
  if (hits.length === 0) {
    // 键名被拆到别的块里时的兜底：只看载荷形状。兜底候选没有域名佐证，必须标 weak——
    // 否则同 profile 里任何「sub 是数字 + 有 username」的别站 JWT 都可能凭更晚的 exp 抢到第一位。
    for (const match of text.matchAll(JWT)) push(match[0], "", true)
  }
  // 1.3.12：满时按插入序淘汰最旧一条——旧版全清，文件总数 >512 的机器（多浏览器×多 profile）
  // 每轮互相清掉，memo 永不命中，效率目标落空。
  if (FILE_SCAN_CACHE.size >= FILE_SCAN_CACHE_MAX) {
    const oldest = FILE_SCAN_CACHE.keys().next().value
    if (oldest !== undefined) FILE_SCAN_CACHE.delete(oldest)
  }
  FILE_SCAN_CACHE.set(path, { mtimeMs: stat.mtimeMs, size: stat.size, ctimeMs: stat.ctimeMs, ino: stat.ino, hits })
  return hits
}

/**
 * 扫本机所有 Chromium 系浏览器的 Local Storage，按「文件越新越可能是当前登录态」排序。
 * 返回 [{ token, browser, profile, file, mtime }]
 */
export function scanLocalTokens({ env = process.env, platform = process.platform, roots } = {}) {
  const table = roots ?? (BROWSER_ROOTS[platform] ?? BROWSER_ROOTS.linux)(env)
  const found = []
  const seen = new Set()
  for (const [browser, root] of table) {
    for (const profileDir of profileDirs(root)) {
      for (const file of levelDbFiles(profileDir)) {
        for (const hit of tokensInFile(file.path)) {
          const token = hit.token
          if (seen.has(token)) {
            // 1.3.14：dedup 遇强证据（host 非空/非 weak）升级已有 weak 记录而非直接 skip——
            // 同 token 先以裸 JWT weak 碎片出现时，旧版丢掉旧文件里的 host+key 强证据，
            // 多账号排序选错（一键导入取首个验真通过项可能导入错账号）。
            const existing = found.find((f) => f.token === token)
            // 1.3.16：host 强度按 hostRank 比较，不只看「有没有」——旧版只在 existing.host 为空时升级，
            // 同一枚令牌先以 vibex 域（rank1）出现、之后在旧文件里带 www 域（rank2）时强证据被整个丢弃，
            // 排序把真登录态排到别的账号之后（pickBrowserToken 导入错账号）。只升不降。
            const strongerHost = Boolean(hit.host) && hostRank(hit.host) > hostRank(existing?.host)
            if (existing && (strongerHost || (existing.weak && hit.weak !== true))) {
              if (strongerHost) existing.host = hit.host
              existing.weak = existing.weak && hit.weak === true
            }
            if (existing) {
              // 1.3.15：证据强度与新鲜度独立合并。升级强证据不把最新 mtime 回退成旧文件，
              // file/browser/profile 始终取同一份最新来源，避免排序倒退及诊断来源错配。
              if (file.mtime > existing.mtime) {
                existing.file = file.path
                existing.browser = browser
                existing.profile = profileDir.split(/[\\/]/u).pop()
                existing.mtime = file.mtime
              }
            }
            continue
          }
          seen.add(token)
          const claims = claimsOf(token)
          found.push({
            token,
            host: hit.host,
            browser,
            profile: profileDir.split(/[\\/]/u).pop(),
            file: file.path,
            mtime: file.mtime,
            // 1.3.5：weak 必须原样带过来——tokensInFile 标了它，排序也读它，中间这层漏掉就永远
            // 退化为「只比 host/exp/mtime」，兜底 JWT 凭更晚的 exp 挤掉真令牌（KNOWN_ISSUES ⑨）。
            weak: hit.weak === true,
            userId: String(claims?.sub ?? ""),
            // 1.3.18：到期时间走 auth.jwtExpiry 单一来源（只认秒级数字/9-11 位数字串，区间守卫）——
            // 旧 Number(claims.exp)*1000 是 1.3.2 在 jwtExpiry 修掉的毫秒强转同类漏网：毫秒 exp 的
            // 诱饵令牌 expiresAt 变 1.7e15 永远排第一，pickBrowserToken/续期自愈/一键导入兜底取错令牌。
            expiresAt: jwtExpiry(token)
          })
        }
      }
    }
  }
  // 排序：有域名佐证的优先于兜底扫描；www.runninghub.cn 优先（UC + /vc/api 都能用）；
  // 同级再按 exp 新、文件新。原来只比 `www\.runninghub` 裸正则 + exp，host 为空时两边都是 0，
  // 别站 JWT 只要 exp 更晚就能抢到 candidates[0]（实测 7777777 挤掉真账号 1111111）。
  return found.sort((left, right) => {
    const leftWeak = left.weak ? 1 : 0
    const rightWeak = right.weak ? 1 : 0
    if (leftWeak !== rightWeak) return leftWeak - rightWeak
    const byHost = hostRank(right.host) - hostRank(left.host)
    if (byHost !== 0) return byHost
    const byExp = (right.expiresAt ?? 0) - (left.expiresAt ?? 0)
    return byExp !== 0 ? byExp : right.mtime - left.mtime
  })
}

/** 取本机最新可用的 RH 网页令牌（优先 www 域；跳过已过期） */
export function pickBrowserToken(options = {}) {
  const candidates = scanLocalTokens(options).filter((item) => {
    const exp = item.expiresAt
    return !exp || exp - 60_000 > Date.now()
  })
  return candidates[0] ?? null
}

/** 本机是否存过 RunningHub API Key（部分用户会把它写进环境变量或 .env） */
export function scanLocalApiKey({ env = process.env } = {}) {
  for (const name of ["RH_API_KEY", "RUNNINGHUB_API_KEY", "VIBEX_RH_API_KEY"]) {
    const value = String(env[name] ?? "").trim()
    // 1.3.2：必须过 isFullKey（非掩码、非 JWT、≥16 字符）。原来「不是 eyJ 开头」就算 key，
    // 于是 RH_API_KEY="1" 被当成 API Key 收下并**顶掉可用的 web-token 兜底** → 对话必 401，
    // 且 chatReady 因 key 非空被当成「已就绪」。
    if (isFullKey(value)) return { key: value, source: `env:${name}` }
  }
  return null
}
