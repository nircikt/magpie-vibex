/**
 * upload 动作的两道闸（1.3.19）。
 *
 * 背景：`generate action=upload` 会把本机文件字节 POST 到 RunningHub 的
 * CDN。1.3.10 的实现只按扩展名猜 fileType，认不出就当 image，于是
 * `filePath: ~/.config/magpie/plugin-auth.json` 会被当成图片上传 —— 一次
 * 模型误调用就把账号凭据交给了第三方。这里把「只传公开媒体」写成硬规则。
 */
import { homedir } from "node:os"
import { basename, resolve, sep } from "node:path"

/** 扩展名 → 上游接受的 fileType。表外一律拒绝（没有「猜成 image」兜底）。 */
export const MEDIA_TYPE_BY_EXT = Object.freeze({
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
  ".gif": "image",
  ".bmp": "image",
  ".avif": "image",
  ".heic": "image",
  ".mp3": "audio",
  ".wav": "audio",
  ".m4a": "audio",
  ".aac": "audio",
  ".flac": "audio",
  ".ogg": "audio",
  ".mp4": "video",
  ".mov": "video",
  ".webm": "video",
  ".mkv": "video",
  ".avi": "video",
  ".zip": "zip"
})

/** 文件名或目录名一旦命中就拒绝（凭据 / 私钥 / 会话）。 */
const DENY_NAME_RE = /^(?:plugin-auth\.json|providers\.json|settings\.json|credentials(?:\.[a-z0-9]+)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|\.env(?:\.[\w.-]+)?|\.npmrc|\.netrc|\.pgpass|auth\.json|cookies?\.(?:sqlite|db))$/iu

/** 目录命中即拒绝：这些位置整体属于凭据区，不看文件名。 */
function denyDirs() {
  const home = (() => {
    try {
      return homedir()
    } catch {
      return ""
    }
  })()
  const dirs = [
    process.env.MAGPIE_CONFIG_DIR,
    home ? resolve(home, ".config", "magpie") : "",
    home ? resolve(home, ".ssh") : "",
    home ? resolve(home, ".aws") : "",
    home ? resolve(home, ".gnupg") : "",
    home ? resolve(home, ".kube") : "",
    home ? resolve(home, ".config", "gcloud") : "",
    process.env.APPDATA ? resolve(process.env.APPDATA, "magpie") : "",
    process.env.LOCALAPPDATA ? resolve(process.env.LOCALAPPDATA, "magpie") : "",
    process.env.LOCALAPPDATA ? resolve(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data") : "",
    process.env.APPDATA ? resolve(process.env.APPDATA, "Mozilla", "Firefox", "Profiles") : ""
  ]
  return dirs.filter(Boolean)
}

/**
 * @param {string} absPath 已解析的绝对路径
 * @returns {string|null} 命中的原因（用于报错文案），未命中返回 null
 */
export function secretPathReason(absPath) {
  const text = String(absPath ?? "").trim()
  if (!text) return null
  let abs
  try {
    abs = resolve(text)
  } catch {
    return null
  }
  // Windows 路径大小写不敏感：统一小写比较，避免 Plugin-Auth.json 绕过。
  const lower = abs.toLowerCase()
  for (const dir of denyDirs()) {
    const dirLower = resolve(dir).toLowerCase()
    if (lower === dirLower || lower.startsWith(dirLower + sep)) return "凭据目录"
  }
  if (DENY_NAME_RE.test(basename(abs))) return "凭据文件名"
  // 任意层级的 `.git` 内部对象（可能含提交里的密钥）不作为媒体源
  if (lower.split(sep).some((part) => part === ".git")) return "版本库内部目录"
  return null
}

/**
 * 统一入口：既校验扩展名，又校验路径。
 * @returns {{ ok: true, type: string } | { ok: false, error: string, supported?: string[] }}
 */
export function checkUploadSource(absPath) {
  const deny = secretPathReason(absPath)
  if (deny) {
    return {
      ok: false,
      error: `拒绝上传：${absPath} 落在${deny}，本工具只上传公开媒体文件`
    }
  }
  const ext = String(absPath ?? "").toLowerCase().match(/\.[a-z0-9]+$/u)?.[0] ?? ""
  const type = MEDIA_TYPE_BY_EXT[ext]
  if (!type) {
    return {
      ok: false,
      error: `拒绝上传：${ext || "（无扩展名）"} 不是受支持的媒体类型`,
      supported: Object.keys(MEDIA_TYPE_BY_EXT)
    }
  }
  return { ok: true, type }
}
