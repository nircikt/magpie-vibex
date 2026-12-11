// 凭据库 / 会话文件的进程内读缓存（M12）：命中 2s、未命中 2s，mtime+size+ctime+ino 失效。
// 避免每个请求都 readFileSync+parse 两个文件；写入方写完必须 invalidateJsonCache(path)。
//
// 1.3.2：命中 TTL 从 30s 收到 2s。stat 只能看到「元数据变化」，同一毫秒内的等长覆盖
// （mtime/ctime 粒度都是 1ms，inode 不变）在任何 stat-only 方案下都发现不了——实测 NTFS
// 同毫秒连写三次 mtime 完全相同。本插件的写入方（writeSession）会主动 invalidate，但
// plugin-auth.json 是 magpie 宿主写的，插件这边只能靠 TTL 兜底：2s 把「读到旧令牌」的
// 窗口压到秒级，而两个小文件的 readFileSync+parse 是微秒级开销。
import { readFileSync, statSync } from "node:fs"

const HIT_TTL_MS = 2_000
const MISS_TTL_MS = 2_000
// 挂 globalThis（参照 ws-bridge）：网关与 GUI 双份加载共享同一份读缓存，不再各读各的盘。
const cache = (globalThis.__magpieVibexJsonCache ??= new Map())

// 1.3.2：mtimeMs 在 Windows/1ms 粒度卷上只到毫秒——同一毫秒内「等长替换」会 mtime 与 size 全等，
// 于是命中旧缓存（实测同一毫秒连写三次 mtime 完全相同）。ctimeMs 由内核在每次写时更新且粒度更细，
// ino 变化能识别「删除后重建」，两者都相等才认作同一份内容。
function sameFile(stat, hit) {
  return stat.mtimeMs === hit.mtimeMs && stat.size === hit.size && stat.ctimeMs === hit.ctimeMs && stat.ino === hit.ino
}

// 1.3.4：所有返回一律**深拷贝**（structuredClone，文件本来就是纯 JSON）。原来直接把缓存
// 对象交出去，调用方（tools/usage 里读凭据、读会话的十来处）只要就地补一个默认值——包括
// 嵌套的 metadata 字段——就会写进缓存，于是后续 2 秒内所有调用方都看到那个被污染的对象，
// 甚至下次写盘把污染字段一起落进凭据库。浅拷贝挡不住嵌套改写，这里一步到位；
// 两个小文件的克隆是微秒级，不构成热路径开销。
function copyOut(data) {
  try {
    return structuredClone(data)
  } catch {
    // 极端环境没有 structuredClone（Node <17）：JSON 往返等价（数据源就是 JSON.parse）
    return JSON.parse(JSON.stringify(data))
  }
}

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
    if (!stat && !hit.found) return copyOut(hit.data)
    if (stat && hit.found && sameFile(stat, hit)) return copyOut(hit.data)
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
      // 坏文件按空处理：found 保持 false，命中条件要求 found，所以这些条目永不命中（下次必重读）
    }
  }
  cache.set(path, { data, found, at: now, mtimeMs: stat?.mtimeMs ?? 0, size: stat?.size ?? 0, ctimeMs: stat?.ctimeMs ?? 0, ino: stat?.ino ?? 0 })
  // 首个调用方同样只拿拷贝——否则「第一个人改缓存、后面的人全中招」只是从第二次读取挪到了第一次。
  return copyOut(data)
}

export function invalidateJsonCache(path) {
  if (path) cache.delete(path)
  else cache.clear()
}
