import { bizCodeOf, jwtExpiry, jwtSubject } from "./auth.mjs"
import { UC, WEB_ORIGIN } from "./context.mjs"
import { request, numMs, str, isVibexAuthFailure } from "./http.mjs"
import { writeSession } from "./session.mjs"
import { accountKeys, accountSession, currentCredential, readStore } from "./store.mjs"

// 自动续期（1.3.0/1.3.1）：RH 的 /uc/token/refresh 只认一个鉴权通道 —— Authorization: Bearer <seed>。
// 实测（无凭据/伪凭据探针，2026-12-11）：不带 Authorization → 200 {"code":403,"msg":"TOKEN_MISSION"}；
// 伪 Bearer → 200 {"code":412,"msg":"TOKEN_INVALID"}；加 rh-client-type / body / form / grant_type
// 都不改变结果，GET 与 POST 结果一致 → method 与 body 不参与该端点鉴权。
// 有效 seed 回 {data:{access_token, refresh_token, expire_in}}（实测 access +24h、refresh +48h），
// 每次续期都会滚一个新的 refresh_token，所以「48h 内续过一次」即可无限自维持。
export const RENEW_AHEAD_MS = 30 * 60 * 1000 // 请求路径：剩 <30min 就顺手续
export const KEEPALIVE_INTERVAL_MS = 30 * 60 * 1000 // 保活巡检间隔
export const KEEPALIVE_AHEAD_MS = 12 * 60 * 60 * 1000 // 保活：剩 <12h 就续（空闲也自维持）
const RECENT_MS = 60 * 1000 // 刚续过（跨路径共享）就复用，避免三条触发点互踩轮换
const EXPIRED_GRACE_MS = 5 * 60 * 1000 // 过期超过此值且无 refresh_token → 服务端必 412，别徒劳打网络
// 1.3.15：未落盘 refresh 的内存兜底寿命——服务端 refresh_token 窗口 48h，超窗这枚必已作废，
// 再拿它当 seed 只会白打一次 412；到点回落调用方盘上值，让正常续期/重登接管。
const UNSAVED_REFRESH_TTL_MS = 48 * 60 * 60 * 1000

// globalThis 键统一加插件命名空间并校验类型：裸键（__magpieVibexKeepalive 之类）可能被别的插件占用，
// 拿到非预期类型会让 unref/Map 操作直接抛。
const TASKS_SLOT = "magpie.vibex.renewTasks"
const RECENT_SLOT = "magpie.vibex.renewRecent"
const KEEPALIVE_SLOT = "magpie.vibex.keepalive"

function slotMap(slot) {
  const current = globalThis[slot]
  if (current instanceof Map) return current
  const made = new Map()
  globalThis[slot] = made
  return made
}
const taskMap = () => slotMap(TASKS_SLOT)
const recentMap = () => slotMap(RECENT_SLOT)

function keepaliveRegistry() {
  const current = globalThis[KEEPALIVE_SLOT]
  if (current instanceof Map) return current
  const made = new Map()
  globalThis[KEEPALIVE_SLOT] = made
  return made
}

/** 明确表示「这把 seed 不被接受」的业务码：同域鉴权层共享，换域没有意义。 */
function isAuthReject(result) {
  // 1.3.16：与 http.isVibexAuthFailure / vibex.call 的 numericCode 同源——旧版裸 Number(code)
  // 把 {code:[403]} / {code:[412]} 强转成鉴权码，JSON 形 WAF/限流信封被判终局 auth，
  // 上层 failInfo.reason="auth" → plugin.refresh 抛 signIn:expired，把健康账号标死（粘性）。
  const code = bizCodeOf(result?.json?.code)
  const msg = str(result?.json?.msg)
  if (code === 401 || code === 403 || code === 412) return true
  // 1.3.3：HTTP 401/412 是鉴权层的明确拒绝，换域无意义；HTTP 403 不是——
  // CDN/WAF/限流也会回 403（响应体是 HTML，json 为 null）。只有能解析出 JSON 信封时才当鉴权拒绝，
  // 否则继续走第二域兜底，避免把「一次 WAF 拦截」误判成「令牌已废」白丢一个续期窗口。
  if (result?.status === 401 || result?.status === 412) return true
  // 1.3.8：对齐 vibex/rh-key/auth 本轮收紧——403 须带鉴权信封（code/msg/detail），
  // JSON 形 WAF/限流 403（{"error":"throttled"}）不是鉴权拒绝，旧版「任意 JSON 即 auth」
  // 会把有效账号标死（failInfo.reason=auth → plugin.refresh 抛 signIn:expired）。
  if (result?.status === 403 && isVibexAuthFailure(result.json)) return true
  return msg === "TOKEN_INVALID" || msg === "TOKEN_MISSION"
}

/**
 * 服务端续期：Bearer 可以是有效 access 或 refresh_token。失败永不抛，返回 {ok:false, reason, status, json}。
 * 双域兜底只用于「非鉴权失败」（网络/超时/5xx/维护）：两域共用同一鉴权层，412/403 换域只是白打一次。
 */
export async function serverRefresh(token, { fetchImpl, signal, timeoutMs = 12_000, host = UC, oneTime = false } = {}) {
  const seed = str(token).trim()
  if (!seed) return { ok: false, reason: "empty" }
  const hosts = [...new Set([str(host).trim() || UC, `${WEB_ORIGIN}/uc`])]
  let last = { ok: false, reason: "auth" }
  for (const base of hosts) {
    const result = await request({
      url: `${base}/token/refresh`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${seed}`,
        "content-type": "application/json",
        "rh-client-type": "5"
      },
      timeoutMs,
      fetchImpl,
      signal
    })
    const json = result.json
    // 1.3.16：成功码走 bizCodeOf（fail-closed）——旧版 Number(json.code) 让 {code:[0]} / {code:" "} /
    // {code:false} 强转成 0，畸形信封被当续期成功并收养其中的 access_token。缺失码仍不算成功。
    if (!result.ok || !json || bizCodeOf(json.code) !== 0) {
      // 1.3.7：非鉴权失败保留传输层真因（http/timeout/network/aborted），不再一律压成 auth——
      // 否则上层按 reason 判终局时会把断网/5xx 误判成「令牌已废」标 expired。
      const rejected = isAuthReject(result)
      // 1.3.14：200 业务失败时 result.reason="ok"——旧版产出 {ok:false,reason:"ok"} 矛盾对象，
      // 对齐 authTagged：传输真因非 ok 才用，否则归 http。
      const transport = str(result.reason)
      const failure = { ok: false, reason: rejected ? "auth" : transport && transport !== "ok" ? transport : "http", host: base, status: result.status, json }
      if (!last.host && !last.json) last = failure // 保留首域证据（别被第二域覆盖成"看不出来源"）
      if (rejected) return failure
      // 1.3.6/1.3.7：seed 是一次性 refresh_token 时，首域任何非鉴权拒绝的失败（超时/断网/5xx/网关错误）
      // 都可能已消费并滚出新 token——再拿同一枚已作废 seed 打第二域必 412，新 token 永远读不到。
      // 一律保留真因返回，让调用方留旧 refresh 稍后重试。access seed（oneTime=false）可复用，保留双域兜底。
      if (oneTime) {
        return { ok: false, reason: transport && transport !== "ok" ? transport : "http", host: base, status: result.status, json }
      }
      // 1.3.8：首域证据已由上面 `if (!last.host && !last.json)` 保留——旧版这里再无条件
      // `last = failure`，第二域失败照样覆盖首域证据，注释承诺落空（诊断失真）。
      continue
    }
    const data = json.data ?? {}
    // 1.3.18：回包令牌统一 trim（四读取器/写入方同源收口）——带 padding 的 access 过不了收养闸
    // （isJwt/jwtSubject 对空白必失败）→ 续期静默失败返回旧令牌；padding 的 refresh_token 落盘后
    // 每次 seed 选择都得再 trim。在源头 trim 一次，先 trim 再做空守卫（"   " 不得绕过 shape 分支）。
    const accessToken = str(data.access_token).trim()
    if (!accessToken) {
      // 1.3.7：code:0 成功信封但缺 access_token（形状漂移）——服务端已宣告成功，一次性 seed 必已轮换，
      // 同样不得拿旧 seed 打第二域。
      if (oneTime) return { ok: false, reason: "shape", host: base, json }
      // 1.3.14：shape 分支同守首域证据（1.3.8 只守了 failure 分支，次域 shape 仍覆盖首域 500 真因）。
      if (!last.host && !last.json) last = { ok: false, reason: "shape", host: base, json }
      continue
    }
    return {
      ok: true,
      host: base,
      accessToken,
      refreshToken: str(data.refresh_token).trim(),
      expireIn: Number(data.expire_in) || null,
      expiresAt: jwtExpiry(accessToken),
      identify: str(data.identify).trim()
    }
  }
  return last
}

/**
 * 收养闸（1.3.1）：一把「候选新令牌」要替换现有令牌，必须同时满足
 *   ① 与现有令牌不同；② 归属可判（有 sub）且与账号作用域一致；③ 不比你手上那把更旧（exp 不得变小）。
 * ③ 专治单飞/复用把「同 seed 的旧结果」当成本次续期结果返回（跨路径串号 + 令牌降级）。
 */
// 1.3.14（P2）：收养闸拒收 access 时，一次性 seed 已被服务端消费、新 refresh 已滚出——
// 不落盘新 refresh 则续期链断（下次拿已作废的旧 seed 必 412）。只浅合并写 refreshToken，
// 不收养 access/userId；sub 明确不匹配（他人账号）的拒收不调用本函数，防跨账号污染。
// 1.3.15（P2）：写盘失败时无条件写内存槽（旧版只在槽已存在时浅更新，首次失败新 refresh 直接蒸发）；
// ensureFreshWeb/seedRefreshToken 的 seed 选择优先 unsaved 槽里的轮换 refresh，下次续期用它
// 打网络并把结果落盘，链自愈（与 1.3.3 主路径「写盘失败仍返回并记槽」策略对齐）。
// 无作用域（scope 空）不建内存槽：槽键只剩目录，多账号会互相覆盖串号；只尝试落盘（全局会话）。
function persistRotatedRefresh(renewed, directory, scope, userId) {
  const nextRefresh = str(renewed?.refreshToken).trim()
  if (!nextRefresh) return
  const saved = writeSession(directory, { refreshToken: nextRefresh }, scope || undefined)
  if (!scope) return
  const rk = `${scope}|${str(directory)}`
  const recent = recentMap().get(rk)
  if (saved?.ok) {
    // 落盘成功即恢复：清 unsaved 标记，后续 seed 回到盘上值（不再依赖内存兜底）。
    if (recent) recentMap().set(rk, { ...recent, refresh: nextRefresh, unsaved: false })
    return
  }
  // 写盘失败：无条件留内存兜底（槽不存在也建），unsaved 标记让 seed 选择优先它。
  // userId 记录本次续期的账号归属，供 rotatedRefreshOf 做跨账号隔离。
  recentMap().set(rk, {
    access: str(recent?.access),
    refresh: nextRefresh,
    userId: str(userId).trim() || str(recent?.userId),
    at: Date.now(),
    unsaved: true
  })
}

// 1.3.15（P2）：seed 选择优先「已轮换但未落盘」的 refresh——persistRotatedRefresh 写盘失败时
// 盘上还是已作废的旧 seed，直接用必 412；unsaved 槽里的才是服务端最新滚出的那枚。
// 隔离三道闸：① 无作用域不读（防跨账号）；② 归属不符不借（槽 userId 与本次 expected 不一致）；
// ③ 超 48h TTL 不借（服务端 refresh 窗口已过，这枚必作废）。
function rotatedRefreshOf(scope, directory, expected) {
  if (!scope) return ""
  const recent = recentMap().get(`${scope}|${str(directory)}`)
  if (!recent?.unsaved || !recent.refresh) return ""
  if (!Number.isFinite(recent.at) || Date.now() - recent.at >= UNSAVED_REFRESH_TTL_MS) return ""
  const want = str(expected).trim()
  if (want && (!recent.userId || recent.userId !== want)) return ""
  const refresh = str(recent.refresh).trim()
  // 即使 access 尚够新、调用方会早退，也先重试保存一次 refresh，恢复后退出 unsaved 模式。
  const saved = writeSession(directory, { refreshToken: refresh }, scope)
  if (saved?.ok) recentMap().set(`${scope}|${str(directory)}`, { ...recent, unsaved: false })
  return refresh
}

function adoptable(candidate, current, expected) {
  const next = str(candidate).trim()
  if (!next) return false
  if (next === current) return false
  // 1.3.16：sub 走 jwtSubject 定型——旧版 str(sub ?? "") 让 sub:false → "false"、sub:{} → "[object Object]"
  // 都是 truthy，不可归属的令牌被当成合法身份收养（并把假 userId 写进分会话）。
  const got = jwtSubject(next)
  if (!got) return false
  if (expected && expected !== got) return false
  const nextExp = jwtExpiry(next)
  const curExp = jwtExpiry(str(current).trim())
  // 1.3.7：exp 秒级——同秒二次 force 续期铸出的新 access exp 与上一枚相等——旧 `<=` 会拒收，
  // 其新 refresh_token 不落盘而服务端已作废上一枚 → 续期链断。相等且不同令牌（前面已挡 next===current）
  // 是真实新轮换，放行；只拒「严格更旧」。
  if (nextExp !== null && curExp !== null && nextExp < curExp) return false
  return true
}

/**
 * 主动续期：access 剩余寿命 > aheadMs 时原样返回（不打网络）；否则用 refresh_token（优先）
 * 或 access 本身去服务端续，成功写回本账号分会话并返回新 access。
 * @param force 忽略剩余寿命直接续（宿主判定令牌已废时的显式续期）
 */
export async function ensureFreshWeb(
  directory,
  {
    webToken,
    refreshToken,
    fp,
    userId,
    fetchImpl,
    signal,
    aheadMs = RENEW_AHEAD_MS,
    timeoutMs,
    force = false,
    failInfo
  } = {}
) {
  const current = str(webToken).trim()
  const scope = str(fp).trim()
  const expected = str(userId).trim() || jwtSubject(current)
  const refresh = rotatedRefreshOf(scope, directory, expected) || str(refreshToken).trim()
  const expiry = jwtExpiry(current)
  const remaining = expiry === null ? null : expiry - Date.now()
  // 1.3.3：aheadMs 可能是 undefined/NaN（宿主或旧调用点传进来）：`remaining > NaN` 恒 false
  // → 每个请求都续一次，60s 复用槽根本挡不住（RECENT_MS 也是 60s），refresh_token 会被烧穿。
  const ahead = numMs(aheadMs, RENEW_AHEAD_MS)
  if (!force && remaining !== null && remaining > ahead) return current
  const seed = refresh || current
  if (!seed) {
    if (failInfo) failInfo.reason = "auth"
    return current
  }
  // access 已死且没有 refresh_token：服务端一定 412，省掉两次无用往返，把失败原因留给调用方判。
  if (!refresh && remaining !== null && remaining < -EXPIRED_GRACE_MS) {
    if (failInfo) failInfo.reason = "auth"
    return current
  }

  const tasks = taskMap()
  // 单飞键 = 目录 + 账号作用域（+ 无作用域时的完整 seed）。
  // 1.3.3：原来键里恒带 seed —— 同一账号的两条路径（一条只拿到 access、一条有 refresh_token）
  // 拿着不同 seed 时不会合并，各自打一次网络，同一 refresh_token 被轮换两次，
  // 服务端只保留最后一次，另一次当场作废（下次 412）。
  // 有 scope（账号指纹）时按账号合并是安全的；scope 为空时不同账号可能撞键，仍然带上 seed。
  const taskKey = `${str(directory)}|${scope}|${scope ? "" : seed}`
  const inflight = tasks.get(taskKey)
  if (inflight) {
    // 同键即同 seed，结果按理可用；仍过一遍收养闸——否则「同 seed 但手上已有更新令牌」的调用方
    // 会把别人那次续期的旧结果当成自己的续期结果（令牌降级）。
    const shared = await inflight.promise
    // 1.3.9：创建方终局失败时共享结果是它自己的旧 current（死令牌）。加入方若手上令牌更旧，
    // 旧版会过 adoptable（exp 更大、同 sub）把这把死令牌当「服务端新铸」返回 → plugin.refresh
    // 免验真合并进宿记录、tools 报 ok:true，expired 被掩盖。先判 reason：失败即回填真因、返回自己的 current。
    // 成功路径 slot.reason 恒 ""，不受影响。
    if (inflight.reason) {
      if (failInfo) failInfo.reason = inflight.reason
      return current
    }
    if (adoptable(shared, current, expected)) return shared
    return current
  }

  const slot = { promise: null, reason: "" }
  const task = (async () => {
    // 三条触发点（请求前 / 保活 / 宿主 refresh）× 多实例可能同时续同一个账号：
    // 60s 内刚续过且新令牌仍够用就复用，避免拿同一个 refresh_token 二次轮换被 412。
    // 1.3.3：复用槽必须带账号作用域才可用 —— scope 为空时槽键只剩目录，多个无作用域调用共用一格，
    // 会把 B 的新令牌当成 A 的续期结果（串号）；另外即使有 scope，槽里的 userId 也要和这次的一致。
    const recent = scope ? recentMap().get(`${scope}|${str(directory)}`) : null
    const sameAccount = !expected || !recent?.userId || recent.userId === expected
    if (recent?.access && sameAccount && Date.now() - recent.at < RECENT_MS && adoptable(recent.access, current, expected)) {
      const live = jwtExpiry(recent.access)
      if (live === null || live - Date.now() > ahead) {
        const saved = writeSession(
          directory,
          {
            webToken: recent.access,
            // 1.3.8：与主路径/seedRefreshToken 一致条件展开——复用槽 refresh 空 + 调用方 refresh 空时
            // 旧版无条件写 refreshToken:"" 会抹掉盘上已有的 48h refresh_token（跨实例陈旧读），提前掉线。
            ...(recent.refresh || refresh ? { refreshToken: recent.refresh || refresh } : {}),
            userId: recent.userId
          },
          scope || undefined
        )
        // 1.3.7：写盘失败也返回槽里的新令牌（与主路径一致）——旧版回落网络用的是调用方旧 seed
        // （可能已作废）→ 412 → 返回旧 current，明明槽里有有效新令牌却不用。下次命中再尝试落盘。
        recentMap().set(`${scope}|${str(directory)}`, { ...recent, unsaved: !saved?.ok })
        return recent.access
      }
    }
    let renewed = await serverRefresh(seed, { fetchImpl, signal, timeoutMs, oneTime: Boolean(refresh) })
    // 1.3.7：refresh_token 已作废（auth 拒绝）但 access 可能仍有效——Bearer access 同样可续。
    // 旧版 seed 恒优先 refresh、失败即返回旧 access，死 refresh 永久堵死续期哪怕 access 还有 24h。
    if (!renewed.ok && renewed.reason === "auth" && refresh && current && current !== seed && (remaining === null || remaining > -EXPIRED_GRACE_MS)) {
      renewed = await serverRefresh(current, { fetchImpl, signal, timeoutMs, oneTime: false })
    }
    if (!renewed.ok) {
      slot.reason = renewed.reason || "auth"
      if (failInfo) failInfo.reason = slot.reason
      return current
    }
    const got = jwtSubject(renewed.accessToken)
    // 归属闸：新令牌必须带 sub；有账号作用域时 sub 必须相等。任一方缺失一律拒绝收养
    // （令牌无 sub 无法归属，收养它等于把不可辨识的凭据写进别的账号会话）。
    if (!got) {
      persistRotatedRefresh(renewed, directory, scope, expected)
      return current
    }
    if (expected && expected !== got) return current
    if (!adoptable(renewed.accessToken, current, expected)) {
      persistRotatedRefresh(renewed, directory, scope, expected)
      return current
    }
    const nextRefresh = renewed.refreshToken || refresh
    const saved = writeSession(
      directory,
      {
        webToken: renewed.accessToken,
        userId: got,
        ...(nextRefresh ? { refreshToken: nextRefresh } : {})
      },
      scope || undefined
    )
    // 1.3.3：写盘失败时**仍然返回**这把新令牌。服务端这次已经把旧 refresh_token 轮换作废了，
    // 「回退到旧令牌」等于把本地状态钉死在一把已被作废的凭据上 —— 下次续期必 412，用户被迫重登。
    // 内存里继续用新的，并记进复用槽（下次命中会再尝试落盘），比谎报「没变」更接近真相。
    recentMap().set(`${scope}|${str(directory)}`, {
      access: renewed.accessToken,
      refresh: nextRefresh,
      userId: got,
      at: Date.now(),
      ...(saved?.ok ? {} : { unsaved: true })
    })
    if (!saved?.ok) return renewed.accessToken
    return renewed.accessToken
  })().finally(() => tasks.delete(taskKey))

  slot.promise = task
  tasks.set(taskKey, slot)
  return task
}

/**
 * 登录/导入后立刻铸一枚 refresh_token 并落盘（1.3.1）：不依赖「等到剩 30min 才续」，
 * 账号从第一天起就有 48h 窗口。返回可用的最新 access（铸成功就是服务端新铸的那把）。
 */
export async function seedRefreshToken(
  directory,
  { webToken, userId, fp, refreshToken, fetchImpl, signal, timeoutMs = 12_000 } = {}
) {
  const current = str(webToken).trim()
  if (!current) return current
  const scope = str(fp).trim()
  const expected = str(userId).trim() || jwtSubject(current)
  const refresh = rotatedRefreshOf(scope, directory, expected) || str(refreshToken).trim()
  // 1.3.7：与保活/请求路径共享 60s 复用槽——登录回调与保活 tick 同秒并发时，同一 access seed
  // 被轮换两次服务端只留最后一次，另一次当场 412。刚续过且新令牌仍够用就直接复用，不再打网络。
  const recent = scope ? recentMap().get(`${scope}|${str(directory)}`) : null
  if (recent?.access && Date.now() - recent.at < RECENT_MS && adoptable(recent.access, current, expected)) {
    return recent.access
  }
  // 1.3.12：与请求/保活路径共用同一把按账号单飞锁（同 taskKey 公式）——旧版只查「完成后」的
  // 复用槽，登录回调铸 seed 与 ensureFreshWeb 同时在途时同一枚一次性 refresh_token 被双消费，
  // 服务端只留最后一次轮换，败者 412 拿回旧 access（可能已 epoch 作废）。
  // 1.3.15：seed 优先 unsaved 槽里已轮换未落盘的 refresh（盘上旧 seed 可能已被服务端作废）。
  const seed = refresh || current
  const tasks = taskMap()
  const taskKey = `${str(directory)}|${scope}|${scope ? "" : seed}`
  const inflight = tasks.get(taskKey)
  if (inflight) {
    const shared = await inflight.promise
    if (!inflight.reason && adoptable(shared, current, expected)) return shared
    return current
  }
  const slot = { promise: null, reason: "" }
  const task = (async () => {
  const renewed = await serverRefresh(seed, { fetchImpl, signal, timeoutMs, oneTime: Boolean(refresh) })
  if (!renewed.ok) {
    slot.reason = renewed.reason || "auth"
    return current
  }
  const got = jwtSubject(renewed.accessToken)
  if (!got) {
    persistRotatedRefresh(renewed, directory, scope, expected)
    return current
  }
  if (expected && expected !== got) return current
  // 1.3.3：refreshToken 只在「本次响应真的给了」时才写。writeSession 是浅合并，
  // `refreshToken: ""` 会把已存盘的 48h refresh_token 抹掉（下一次续期就只剩 access）。
  const keepRefresh = str(renewed.refreshToken) || refresh
  const saved = writeSession(
    directory,
    { webToken: renewed.accessToken, userId: got, ...(keepRefresh ? { refreshToken: keepRefresh } : {}) },
    scope || undefined
  )
  // 1.3.7：写盘失败仍返回新令牌并记槽（对齐 ensureFreshWeb）——服务端已把 seed 轮换作废，
  // 旧版返回 current（死 access）会让 successOf 把死令牌写进宿主记录，新 refresh 既没落盘也没进内存 → 登录即死。
  recentMap().set(`${scope}|${str(directory)}`, {
    access: renewed.accessToken,
    refresh: keepRefresh,
    userId: got,
    at: Date.now(),
    ...(saved?.ok ? {} : { unsaved: true })
  })
  return renewed.accessToken
  })().finally(() => tasks.delete(taskKey))
  slot.promise = task
  tasks.set(taskKey, slot)
  return task
}

// 1.3.4：保活失败原来是两处裸 catch 全静默——令牌过期后表现成「突然未登录」，
// 日志里一点线索都没有（1.3.2 的续期契约注释也提到过这个盲区）。定时器不能抛（会崩宿主），
// 但按「目录 + 账号 + 错误文本」限流告警：同一原因 1 小时内只说一次，测试进程不刷。
// 1.3.7：改用命名空间 slotMap（instanceof 守卫）——裸键 ??= 只挡 null/undefined，被他插件占成非 Map
// truthy 时 .get 抛错会在定时器回调里变成 unhandledRejection。
const warnedRenew = () => slotMap("magpie.vibex.renewWarned")

function redactRenewError(error) {
  const raw = String(error?.message ?? error ?? "未知错误")
  // 错误文本里可能带整段 URL/响应体，把长令牌片段抹掉再进日志。
  // 1.3.7：头段阈值 {24,} 漏掉 HS256 标准头（eyJhbGciOiJIUzI1NiJ9 仅 20 字符）→ 整枚 JWT 进日志。降到 {8,}。
  return raw.replace(/[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{8,}/gu, "<token>").slice(0, 300)
}

function warnRenew(directory, accountKey, error) {
  if (process.env.NODE_TEST_CONTEXT) return
  const warned = warnedRenew()
  const key = `${str(directory)}|${str(accountKey)}`
  const message = redactRenewError(error)
  const last = warned.get(key)
  if (last && last.message === message && Date.now() - last.at < 3_600_000) return
  warned.set(key, { message, at: Date.now() })
  while (warned.size > 32) warned.delete(warned.keys().next().value)
  process.emitWarning?.(`VibeX 令牌保活失败（${str(accountKey) || "默认账号"}）：${message}`, { code: "VIBEX_RENEW_FAIL" })
}

/**
 * 保活定时器：按 directory 各装一份（多账号/多目录互不串），每 intervalMs 巡检该目录当前账号，
 * access 剩 < aheadMs 就服务端续。unref 不拖住宿主退出；装载即先跑一次。
 */
export function startKeepalive({
  directory,
  fetchImpl,
  intervalMs = KEEPALIVE_INTERVAL_MS,
  aheadMs = KEEPALIVE_AHEAD_MS
} = {}) {
  const registry = keepaliveRegistry()
  const key = str(directory)
  const existing = registry.get(key)
  // 1.3.3：注册表挂 globalThis，插件 off/on 后新实例会拿到**旧实例**的定时器，
  // 而旧定时器闭包里握着上一个宿主上下文的 fetchImpl —— 重载后续期静默失效（还每 30 分钟白打一次）。
  // 参数变了就换掉旧定时器重建。
  if (existing?.timer) {
    const ctx = existing.ctx ?? {}
    if (ctx.fetchImpl === fetchImpl && ctx.intervalMs === intervalMs && ctx.aheadMs === aheadMs) return existing.timer
    // 1.3.7：Node/Bun 定时器没有 .clear 方法（只有 close/ref/unref），旧守卫 `if (timer.clear)` 恒 falsy
    // → 旧定时器从不被清，off/on 后带着上一宿主 fetchImpl 永久存活并与新定时器重复巡检。clearInterval 对任意值安全。
    clearInterval(existing.timer)
    registry.delete(key)
  }

  const tick = async () => {
    try {
      // 1.3.2：遍历**全部** vibex 账号，不再只看 keys[0]。CHANGELOG 1.3.0 说「修了保活绑死第一个账号」，
      // 实际只改成按 directory 分装定时器，tick 仍只续首个账号——多账号时第 2 个起空闲就会真掉线。
      const store = readStore(directory)
      const keys = accountKeys(store)
      const targets = keys.length > 0 ? keys : [""]
      for (const accountKey of targets) {
        try {
          const stored = currentCredential(directory, accountKey || undefined)
          const webToken = str(stored?.webToken).trim()
          if (!webToken) continue
          const { fingerprint, session } = accountSession(directory, {
            webToken,
            apiKey: str(stored?.apiKey),
            userId: str(stored?.userId)
          })
          await ensureFreshWeb(directory, {
            // 1.3.18：currentCredential 已对「会话/记录」两枚令牌做过 newerWebToken 择优，
            // 这里必须用择优结果——旧写法 `session.webToken || webToken` 会话无条件优先，是
            // 1.3.6 修掉的「续期写盘失败后永久用旧 access」同族漏网：宿主记录里的新令牌
            // 永远不被保活看到（旧会话令牌每 30min 白打 412、空烧一次轮换），会话也修不回来。
            webToken,
            refreshToken: str(session.refreshToken).trim(),
            fp: fingerprint,
            userId: str(stored?.userId),
            fetchImpl,
            aheadMs
          })
        } catch (error) {
          // 单个账号失败不影响其他账号（1.3.4：至少留一条限流告警）
          warnRenew(directory, accountKey, error)
        }
      }
    } catch (error) {
      // 保活失败静默不致命：下次巡检或请求路径再续；但要留线索
      warnRenew(directory, "", error)
    }
  }
  const timer = setInterval(tick, intervalMs)
  if (timer.unref) timer.unref()
  registry.set(key, { timer, ctx: { directory, fetchImpl, intervalMs, aheadMs } })
  tick()
  return timer
}

/** 停掉某个 directory 的保活（插件卸载/测试收尾）；不传 directory 则全停。 */
export function stopKeepalive(directory) {
  const registry = keepaliveRegistry()
  const keys = directory === undefined ? [...registry.keys()] : [str(directory)]
  for (const key of keys) {
    const entry = registry.get(key)
    if (entry?.timer) clearInterval(entry.timer)
    registry.delete(key)
  }
}
