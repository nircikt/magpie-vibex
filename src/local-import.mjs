import { readFileSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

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

function tokensInFile(path) {
  let buffer
  try {
    buffer = readFileSync(path)
  } catch {
    return []
  }
  const text = buffer.toString("latin1")
  const hits = []
  for (const match of text.matchAll(TOKEN_AFTER_KEY)) {
    const token = match[1]
    if (hits.includes(token)) continue
    if (isRunningHubToken(token)) hits.push(token)
  }
  if (hits.length === 0) {
    // 键名被拆到别的块里时的兜底：只看载荷形状
    for (const match of text.matchAll(JWT)) {
      const token = match[0]
      if (hits.includes(token)) continue
      if (isRunningHubToken(token)) hits.push(token)
    }
  }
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
        for (const token of tokensInFile(file.path)) {
          if (seen.has(token)) continue
          seen.add(token)
          const claims = claimsOf(token)
          found.push({
            token,
            browser,
            profile: profileDir.split(/[\\/]/u).pop(),
            file: file.path,
            mtime: file.mtime,
            userId: String(claims?.sub ?? ""),
            expiresAt: Number(claims?.exp ?? 0) * 1000 || null
          })
        }
      }
    }
  }
  return found.sort((left, right) => right.mtime - left.mtime)
}

/** 本机是否存过 RunningHub API Key（部分用户会把它写进环境变量或 .env） */
export function scanLocalApiKey({ env = process.env } = {}) {
  for (const name of ["RH_API_KEY", "RUNNINGHUB_API_KEY", "VIBEX_RH_API_KEY"]) {
    const value = String(env[name] ?? "").trim()
    if (value && !/^eyJ/u.test(value)) return { key: value, source: `env:${name}` }
  }
  return null
}
