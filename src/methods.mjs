import { API_KEY_PAGE, SSO_LOGIN, VIBEX_HOME } from "./context.mjs"
import { accountLabel, credentialKind, isExpired, jwtExpiry, jwtSubject, newerWebToken, normalizeKey, verifyWebToken, vibexHeaders } from "./auth.mjs"
import { pickFetch, request, str } from "./http.mjs"
import { LOCAL_IMPORT_HINT, pickBrowserToken, scanLocalApiKey, scanLocalTokens } from "./local-import.mjs"
import { seedRefreshToken } from "./renew.mjs"
import { resolveChatKey } from "./rh-key.mjs"
import { readSession, writeSession } from "./session.mjs"
import { credentialFingerprint } from "./store.mjs"
import { API } from "./context.mjs"

const POLL_INTERVAL_MS = 2_000
const POLL_BUDGET_MS = 180_000

function sleep(ms, signal) {
  return new Promise((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      // 1.3.5：具名监听器必须摘除——SSO 轮询 3 分钟 ≈90 次，挂在宿主长寿命 signal 上会一路累积。
      signal?.removeEventListener?.("abort", onAbort)
      resolve()
    }
    const onAbort = () => done()
    const timer = setTimeout(done, ms)
    if (timer.unref) timer.unref()
    if (signal?.aborted) done()
    else signal?.addEventListener?.("abort", onAbort, { once: true })
  })
}

/** 插件 options 里能放一把常驻 API Key（不想每次登录时用） */
export function optionApiKey(options = {}) {
  const candidate = normalizeKey(options.rhApiKey ?? options.apiKey ?? options.runninghubApiKey ?? "")
  if (candidate && credentialKind(candidate) === "apiKey") return candidate
  return ""
}

function chatKeyFor({ webToken, options, localApiKey }) {
  const fromOptions = optionApiKey(options)
  if (fromOptions) return { key: fromOptions, source: "options" }
  // 优先用户自己的（环境变量/options 里的）key：计费与限额都算在他自己账号上；
  // webToken 是兜底。注意 localApiKey 一定已过 isFullKey（scanLocalApiKey 1.3.2 起校验形状），
  // 不存在「形状不对的 RH_API_KEY 顶掉有效兜底」那条路了。
  if (localApiKey?.key) return { key: localApiKey.key, source: localApiKey.source }
  if (webToken) return { key: webToken, source: "web-token" }
  return { key: "", source: "none" }
}

// 登录成功后顺手把对话 key 备好：只做非破坏的 create（已存在返回 needsReset，不动现有 key）。
// 成功时完整 key 只写进插件自有会话缓存（vibex-session.json），不碰 magpie 的 plugin-auth.json。
// 1.3.5（P1）：必须带 fp 写进**分账号**会话。旧版写全局文件，而 successOf 写分账号文件；
// loader 只读分账号文件，一旦命中非空分会话就不再收养全局文件 → 自动铸的 key 永远读不到，
// 第二次登录 createConsumer 命中 301 needsReset → 401 vibex_web_token_is_not_api_key。
async function autoChatKey(webToken, { fetchImpl, signal, timeoutMs, directory, fp } = {}) {
  if (!webToken) return { chat: null, needsReset: false }
  const attempt = async (tok) => {
    const resolved = await resolveChatKey(tok, { fetchImpl, signal, timeoutMs })
    if (resolved.ok) {
      const saved = writeSession(directory, { apiKey: resolved.key, chatKeySource: resolved.source }, fp || undefined)
      // 1.3.6：完整 key 上游只回一次，写盘失败绝不能静默丢（下次 create 命中 301，只能破坏性 reset）。
      // 标 needsReset 让 successOf 的 extra.apiKeyNeedsReset surfaced，提示用户去 RunningHub 用户中心重置。
      if (!saved.ok) return { chat: null, needsReset: true, warning: `API Key 已创建但写盘失败：${saved?.error ?? "未知错误"}；请到 https://www.runninghub.cn/user-center/api-key 重置后重新登录。` }
      return { chat: { key: resolved.key, source: resolved.source }, needsReset: false }
    }
    return { chat: null, needsReset: resolved.needsReset === true, resolved }
  }
  try {
    let out = await attempt(webToken)
    // 1.3.7：后台备 key 与 successOf 的 seedRefreshToken 并发时读盘可能早于轮换写盘，
    // createConsumer 拿旧 token 吃 412。鉴权拒绝可证明未执行 + create 幂等 → 重读会话取新令牌重试一次。
    if (!out.chat && !out.needsReset && out.resolved?.reason === "auth" && out.resolved?.authRejected === true) {
      const newer = str(readSession(directory, fp || undefined).webToken ?? "").trim()
      if (newer && newer !== webToken) out = await attempt(newer)
    }
    return { chat: out.chat, needsReset: out.needsReset, ...(out.warning ? { warning: out.warning } : {}) }
  } catch {
    return { chat: null, needsReset: false }
  }
}

// 没有现成 API Key（chat.source=web-token）时才去自动创建；created 后 chat 换成真 key。
// 1.3.7：successOf 的 seed 轮换任务登记表（fp → promise），粘贴登录后台备 key 先等它落盘。
const seedingTasks = new Map()
async function upgradeChat(chat, webToken, { fetchImpl, signal, timeoutMs, directory, fp } = {}) {
  if (chat.source !== "web-token") return { chat, needsReset: false }
  // 1.3.6：successOf 的 seedRefreshToken 可能已把 epoch 轮换掉，传入的 webToken 是轮换前的旧值——
  // 拿旧值去 createConsumer 必 412、被 .catch 吞掉，「登录即备 key」白做。优先用分会话里已落盘的新令牌。
  const effective = newerWebToken(str(readSession(directory, fp || undefined).webToken ?? "").trim(), webToken)
  const auto = await autoChatKey(effective || webToken, { fetchImpl, signal, timeoutMs, directory, fp })
  return { chat: auto.chat ?? chat, needsReset: auto.needsReset, warning: auto.warning }
}

async function successOf({
  webToken,
  userId,
  name,
  plan,
  chatKey,
  source,
  expiresAt,
  extra = {},
  directory,
  fetchImpl,
  signal,
  fp: presetFp
}) {
  // 1.3.1：登录/导入成功即铸一枚 refresh_token 落盘（一次请求），账号从第一天起就有 48h 自维持窗口，
  // 不再依赖「等到剩 30min 才首次续期」。铸造失败（网络/上游拒绝）不阻塞登录，回落浏览器原令牌。
  const fp0 = str(presetFp) || credentialFingerprint({ webToken, userId })
  let token = str(webToken)
  let refreshToken = ""
  // 1.3.7：把 seed 轮换任务登记进共享表——粘贴登录的后台备 key 微任务读盘必然早于 seed 写盘，
  // 让它先 await 本任务再 createConsumer，不再拿轮换前的旧 token 吃 412。
  const seedPromise = (async () => {
    try {
      const seeded = await seedRefreshToken(directory, {
        webToken: token,
        userId: str(userId),
        fp: fp0,
        fetchImpl,
        signal,
        // 1.3.2：seedRefreshToken 会把 timeoutMs **原样传给每域请求**，而它内部串行试两个域
        // （UC + web /uc）——原来写 8_000 最坏就是 16s，叠加前面的验真 8s = 24s，违反 authorize
        // 秒回铁律。这里给每域 2s（总 ≤4s），够本机/正常网络；超时就回落浏览器原令牌，稍后保活再续。
        timeoutMs: 2_000
      })
      if (seeded && seeded !== token) {
        token = seeded
        refreshToken = str(readSession(directory, fp0 || undefined).refreshToken ?? "")
      }
    } catch {
      // 铸 refresh_token 失败不影响登录：保活/请求路径稍后仍会续
    }
  })()
  seedingTasks.set(fp0, seedPromise)
  // 1.3.8：只删自己登记的那条——并发同 fp 登录（双击/一键导入+粘贴同账号）第二次 set 覆盖第一次，
  // 第一次完成时无条件 delete 会删掉第二次仍 pending 的登记，后台备 key 落空不等 seed 落盘吃 412。
  seedPromise.then(() => {
    if (seedingTasks.get(fp0) === seedPromise) seedingTasks.delete(fp0)
  })
  await seedPromise
  const record = {
    access: chatKey || token,
    accountId: accountLabel({ name, userId }),
    // 1.3.2（P0）：宿主 renewAt 只认「type==="oauth" && expires>0」的账号，而 save() 的判定是
    // `"refresh" in result` —— 返回里带 refresh 才落成 oauth 形状。原来只给 key，落成 type:"api"，
    // 于是宿主的调度续期与 keepSignedIn 对 vibex 从未生效过（只剩插件自己的保活）。
    // refresh 用 /uc/token/refresh 认的长期凭据：有真 refresh_token 用它，否则用 webToken 本身
    // （实测 Bearer <access> 也能续 24h）。expires 是**毫秒绝对时间**，宿主拿它算下次续期点。
    // 只有网页令牌账号才声明续期：静态 API Key 没有续期端点，声明了宿主会每 24h 调一次 refresh
    // 并在失败后退避标号——比不续期更糟。缺 expires 时 renewAt 返回 0，宿主不续（安全回退）。
    ...(credentialKind(token) === "web" && jwtExpiry(token)
      ? { refresh: refreshToken || token, expires: jwtExpiry(token) }
      : {}),
    metadata: {
      userId: str(userId),
      displayName: str(name),
      plan: plan || "",
      source,
      chatReady: Boolean(chatKey) && !/^eyJ/u.test(str(chatKey)),
      vibexToken: token,
      vibexExpiresAt: jwtExpiry(token) ?? expiresAt ?? null,
      ...extra
    },
    // key 放顶层；type 必须最后写（防 recordOf 用 type:"oauth" 覆盖）
    key: chatKey || token
  }
  // B1：登录成功即写完整自持备份（webToken+userId+apiKey，按账号指纹分文件）——
  // 宿主重启抹号后可据此恢复；只写 apiKey 的旧备份恢复不了站点登录态。
  // R1：apiKey 槽只写真 API Key——chatKey 是网页 JWT（web-token 源）时绝不写进 apiKey，
  // 否则 llm 把 JWT 当 API Key 出网必 401，且 ensureApiKey 自愈被 truthy 的假 key 堵死。
  try {
    // 1.3.6：优先用调用方一次算定的 presetFp。seedRefreshToken 可能把 token 轮换掉，
    // 若这里按轮换后的 token 重算指纹（userId 缺席时=哈希），备份会写进另一个文件，
    //与 autoChatKey/upgradeChat 落在 presetFp 的 apiKey 分家（靠 accountSession 认领才自愈，
    // 多一次写盘+孤儿文件）。钉住 presetFp 让 webToken 与 apiKey 始终同文件。
    const fp = str(presetFp) || credentialFingerprint({ webToken: token, apiKey: chatKey, userId })
    const backupApiKey = credentialKind(chatKey) === "apiKey" ? str(chatKey) : ""
    // 1.2.1：备份写到宿主给的插件目录（与 tools/usage 同一份会话文件），不再固定落 CONFIG_HOME。
    writeSession(
      directory,
      {
        webToken: token,
        // 1.3.2：空串不进 patch。writeSession 是浅合并，`apiKey: ""` 会把上次登录铸好并已存盘的
        // 有效 key 抹掉（第二次登录时 autoChatKey 因 key 已存在只返回 needsReset → chatKey 退化成
        // 网页 JWT → 这里写 ""），表现为 chatReady 变 false、网关对话转 401 直到手动 reset。
        ...(backupApiKey ? { apiKey: backupApiKey } : {}),
        userId: str(userId),
        name: str(name),
        ...(refreshToken ? { refreshToken } : {})
      },
      fp || undefined
    )
  } catch {
    // 备份失败不阻塞登录
  }
  return { ...record, type: "success" }
}

async function verifyCandidate(token, { fetchImpl, signal } = {}) {
  if (!token) return { ok: false, error: "空令牌" }
  if (isExpired(token)) return { ok: false, error: "本机这份登录态已过期（JWT exp 已过），请在浏览器里重新登录一次" }
  return verifyWebToken(token, { fetchImpl, signal })
}

/** 用一把 RH API Key 探一次模型目录，确认这把 key 至少能被网关接受（目录本身公开，但 401 会在 chat 时才暴露） */
async function probeApiKey(apiKey, { fetchImpl, signal } = {}) {
  const result = await request({
    url: `${API}/capabilities`,
    headers: { ...vibexHeaders(apiKey) },
    timeoutMs: 12_000,
    fetchImpl,
    signal
  })
  // 这里只是「顺手看看」：网页接口不接受 API Key，返回 401 才是正常的，不当成失败。
  return result.status > 0
}

// api 型 authorize 必须秒回（技能铁律 4）：验证只给 8 秒预算，超时视为「先收下，稍后懒验证」，
// 深度验真（钱包/资料/能力）挪到 usage 与工具调用时做。预算赢后 abort 输家，不让它继续打上游。
async function verifyFast(token, { fetchImpl, signal } = {}) {
  if (!token) return { ok: false, error: "空令牌" }
  if (isExpired(token)) return { ok: false, error: "这份令牌已过期（JWT exp 已过），请重新获取" }
  const controller = new AbortController()
  const onAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener?.("abort", onAbort, { once: true })
  let timer = null
  const budget = new Promise((resolve) => {
    timer = setTimeout(() => {
      controller.abort()
      resolve({ ok: true, unverified: true })
    }, 8_000)
    if (timer.unref) timer.unref()
  })
  try {
    return await Promise.race([verifyCandidate(token, { fetchImpl, signal: controller.signal }), budget])
  } finally {
    // 1.3.5：胜出的那一路不许留下 8s 定时器与宿主 signal 上的监听器（长会话里按粘贴次数累积）。
    if (timer) clearTimeout(timer)
    signal?.removeEventListener?.("abort", onAbort)
  }
}

export function methodsHook({ options = {}, fetchImpl } = {}) {
  const doFetch = pickFetch(fetchImpl)
  const directory = str(options.directory) || undefined

  return [
    {
      // 最快的一条：本机浏览器里已经登录过 VibeX，直接读 LevelDB 里的 Rh-Accesstoken，用户零操作。
      type: "oauth",
      label: "一键导入本机登录态（最快）",
      authorize: async () => ({
        url: VIBEX_HOME,
        method: "auto",
        instructions:
          "正在扫描本机浏览器里的 VibeX 登录态（Chrome / Edge / Brave / Chromium…）。若没找到，请先用浏览器打开 vibex.runninghub.cn 登录一次，再回到这里重试。",
        async callback(_value, { signal } = {}) {
          const candidates = scanLocalTokens().filter((item) => item.token)
          if (candidates.length === 0) return { type: "failed", error: LOCAL_IMPORT_HINT }
          let lastError = ""
          let sawAuth = false
          const succeed = async (candidate, verified, source) => {
            const base = chatKeyFor({ webToken: candidate.token, options, localApiKey: scanLocalApiKey() })
            const userId = str(verified.userId) || str(candidate.userId)
            // 1.3.5：fp 一次算定，upgradeChat 与 successOf 共用；seedRefreshToken 轮换令牌后也不会
            // 把自动铸好的 key 写进另一个分会话文件。
            const fp = credentialFingerprint({ webToken: candidate.token, userId }) || undefined
            const { chat, needsReset, warning } = await upgradeChat(base, candidate.token, { fetchImpl: doFetch, signal, directory, fp })
            return successOf({
              webToken: candidate.token,
              userId,
              fp,
              name: verified.name,
              plan: verified.wallet?.billing_version,
              chatKey: chat.key,
              source,
              expiresAt: verified.expiresAt,
              directory,
              fetchImpl: doFetch,
              signal,
              extra: {
                chatKeySource: chat.source,
                capabilities: verified.capabilities,
                ...(needsReset ? { apiKeyNeedsReset: true } : {}),
                ...(warning ? { apiKeyWarning: warning } : {})
              }
            })
          }
          for (const candidate of candidates) {
            if (signal?.aborted) return { type: "failed", error: "已取消" }
            const verified = await verifyCandidate(candidate.token, { fetchImpl: doFetch, signal })
            if (!verified.ok) {
              lastError = verified.error || lastError
              if (verified.reason === "auth") sawAuth = true
              continue
            }
            return succeed(candidate, verified, `local:${candidate.browser}/${candidate.profile}`)
          }
          // 验真失败（auth 类）时兜底：pickBrowserToken 再取一次最新令牌（www 域优先、跳过过期）重试
          if (sawAuth) {
            const retry = pickBrowserToken()
            if (retry?.token) {
              const verified = await verifyWebToken(retry.token, { fetchImpl: doFetch, signal })
              if (verified.ok) return succeed(retry, verified, `local-refresh:${retry.browser}/${retry.profile}`)
            }
          }
          return {
            type: "failed",
            error: `读到 ${candidates.length} 份本机登录态但都验不过（${lastError || "已过期"}）。请重新登录一次 VibeX 后再试。`
          }
        }
      })
    },
    {
      // 浏览器里没登录过时：打开 RunningHub SSO，用户在网页里登录，插件轮询本机 LevelDB 拿新令牌。
      type: "oauth",
      label: "打开 RunningHub 登录页（登录后自动完成）",
      authorize: async () => {
        // 秒回：浏览器 leveldb 扫描（重 IO）挪进 callback，authorize 只给 URL 与说明。
        const url = `${SSO_LOGIN}?returnUrl=${encodeURIComponent(`${VIBEX_HOME}/`)}`
        return {
          url,
          method: "auto",
          instructions:
            "已打开 RunningHub 登录页：用手机号/微信登录后会自动跳回 VibeX。登录成功后本窗口会自动完成，无需复制任何东西。",
          async callback(_value, { signal } = {}) {
            const baseline = new Set(scanLocalTokens().map((item) => item.token))
            const startedAt = Date.now()
            const deadline = startedAt + POLL_BUDGET_MS
            let lastError = ""
            // 1.3.12：候选验真+登录成功项构造抽成闭包——循环内与退出前补扫共用同一条成功路径。
            const attempt = async (fresh) => {
              for (const candidate of fresh) {
                const verified = await verifyCandidate(candidate.token, { fetchImpl: doFetch, signal })
                if (!verified.ok) {
                  lastError = verified.error || lastError
                  continue
                }
                const base = chatKeyFor({ webToken: candidate.token, options, localApiKey: scanLocalApiKey() })
                const userId = str(verified.userId) || str(candidate.userId)
                const fp = credentialFingerprint({ webToken: candidate.token, userId }) || undefined
                const { chat, needsReset, warning } = await upgradeChat(base, candidate.token, { fetchImpl: doFetch, signal, directory, fp })
                return successOf({
                  webToken: candidate.token,
                  userId,
                  fp,
                  name: verified.name,
                  plan: verified.wallet?.billing_version,
                  chatKey: chat.key,
                  source: `sso:${candidate.browser}`,
                  expiresAt: verified.expiresAt,
                  directory,
                  fetchImpl: doFetch,
                  signal,
                  extra: { chatKeySource: chat.source, ...(needsReset ? { apiKeyNeedsReset: true } : {}), ...(warning ? { apiKeyWarning: warning } : {}) }
                })
              }
              return null
            }
            while (Date.now() < deadline) {
              if (signal?.aborted) return { type: "failed", error: "已取消" }
              const hit = await attempt(scanLocalTokens().filter((item) => !baseline.has(item.token)))
              if (hit) return hit
              // 1.3.11（效率）：登录通常 10-30s 内完成——前 30s 保持 2s 轮询，之后退避 4s→8s。
              // 配合 local-import 的 mtime 复用缓存，90 轮全量同步重扫降为「只读真正变过的文件」。
              const elapsed = Date.now() - startedAt
              const interval = elapsed < 30_000 ? POLL_INTERVAL_MS : elapsed < 60_000 ? POLL_INTERVAL_MS * 2 : POLL_INTERVAL_MS * 4
              // 1.3.12：sleep 夹到剩余预算——旧版最后一轮可在 deadline-ε 开始再睡 8s，
              // 实际 ~188s 才返回（文案称 3 分钟），且末段 sleep 期间写入的令牌永不被扫到。
              await sleep(Math.min(interval, Math.max(0, deadline - Date.now())), signal)
            }
            // 1.3.12：退出前补扫一次——最后一次 sleep 窗口内完成登录的用户不该被告知超时。
            if (!signal?.aborted) {
              const hit = await attempt(scanLocalTokens().filter((item) => !baseline.has(item.token)))
              if (hit) return hit
            }
            return {
              type: "failed",
              error: `等待登录超时（3 分钟）${lastError ? `：${lastError}` : ""}。登录完成后可改点「一键导入本机登录态」。`
            }
          }
        }
      }
    },
    {
      type: "api",
      label: "粘贴 VibeX 网页令牌（Rh-Accesstoken）",
      // 1.3.2（P1）：api 型方法必须自己声明 password prompt。宿主 keyAsked() 的判定是
      // `type==="api" && prompts 里有 password && 有 authorize`——不满足时宿主会**自己再弹一个 key 框**，
      // 用户输入被塞进 save() 的 apiKey 参数，而 authorize 只拿到（空的）prompt 答案，
      // 表现就是「明明粘了，永远提示请粘贴」。声明 prompt 后宿主不再弹自己的框。
      prompts: [
        {
          type: "password",
          key: "token",
          message: "粘贴浏览器 cookie 里 Rh-Accesstoken 的值（vibex.runninghub.cn）",
          placeholder: "eyJhbGciOi…"
        }
      ],
      placeholder: "eyJhbGciOi…（浏览器里 cookie Rh-Accesstoken 的值）",
      async authorize(inputs) {
        const raw = normalizeKey(typeof inputs === "string" ? inputs : inputs?.token ?? inputs?.key ?? "")
        if (!raw) return { type: "failed", error: "请粘贴 Rh-Accesstoken 的值" }
        if (credentialKind(raw) === "apiKey") {
          // 粘顺手粘成 API Key 了：按 API Key 收，站点工具再靠「一键导入」补
          const chat = chatKeyFor({ webToken: "", options, localApiKey: { key: raw, source: "pasted" } })
          return successOf({
            webToken: "",
            userId: "",
            name: "RunningHub API Key",
            plan: "RunningHub API Key",
            chatKey: chat.key,
            source: "paste:apiKey",
            expiresAt: null,
            directory
          })
        }
        const verified = await verifyFast(raw, { fetchImpl: doFetch })
        if (!verified.ok) return { type: "failed", error: verified.error || "令牌验证失败" }
        // 秒回：本机 API Key 扫描与自动创建 key 都放后台（结果写会话缓存，loader/usage 随后拾取）。
        // 1.3.5：verifyFast 超时回落没有 userId —— 必须本地解 JWT 的 sub（decodeJwt 从 auth 导入），
        // 原来这里直接调用未导入的 decodeJwt 会 ReferenceError，粘贴登录当场失败。
        // 1.3.16：sub 只认 string/number（jwtSubject）——str({})="[object Object]"、str(false)="false"
        // 都是 truthy，会让畸形 sub 冒充身份写进分会话（与 renew/auth 收养闸同族）。
        const userId = str(verified.userId) || jwtSubject(raw)
        const fp = credentialFingerprint({ webToken: raw, userId }) || undefined
        const base = chatKeyFor({ webToken: raw, options, localApiKey: null })
        Promise.resolve()
          .then(async () => {
            const localApiKey = scanLocalApiKey()
            const withLocal = localApiKey?.key ? { key: localApiKey.key, source: localApiKey.source } : base
            // 1.3.7：先等 successOf 的 seed 轮换落盘再备 key（旧版读盘早于写盘，createConsumer 拿旧 token 吃 412）。
            const seeding = seedingTasks.get(fp || "")
            if (seeding) await seeding.catch(() => {})
            const up = await upgradeChat(withLocal, raw, { fetchImpl: doFetch, timeoutMs: 8_000, directory, fp })
            // 1.3.7：写盘失败/needsReset 不再静默丢——写会话标记 + 限流告警，提示用户去用户中心重置。
            if (up?.needsReset || up?.warning) {
              writeSession(directory, { apiKeyNeedsReset: true }, fp)
              if (!process.env.NODE_TEST_CONTEXT) {
                process.emitWarning?.(
                  up.warning || "VibeX API Key 已存在但插件没存过完整值：到 https://www.runninghub.cn/user-center/api-key 重置后重新登录。",
                  { code: "VIBEX_KEY_NEEDS_RESET" }
                )
              }
            }
          })
          .catch(() => {})
        return successOf({
          webToken: raw,
          userId,
          fp,
          name: verified.name,
          plan: verified.wallet?.billing_version,
          chatKey: base.key,
          source: "paste:web-token",
          expiresAt: verified.expiresAt,
          directory,
          fetchImpl: doFetch,
          extra: {
            chatKeySource: base.source,
            verified: verified.unverified !== true
          }
        })
      }
    },
    {
      type: "api",
      label: "粘贴 RunningHub API Key（模型对话用）",
      // 1.3.2（P1）：与上一条同理——没有 password prompt 宿主会自己弹 key 框，authorize 永远收到空答案。
      prompts: [
        {
          type: "password",
          key: "token",
          message: `粘贴 RunningHub API Key（个人 key 即可，获取地址 ${API_KEY_PAGE}）`,
          placeholder: "0-9a-f 的 32 位串"
        }
      ],
      placeholder: "RunningHub 控制台 → API Key（个人 key 即可）",
      async authorize(inputs) {
        const raw = normalizeKey(typeof inputs === "string" ? inputs : inputs?.token ?? inputs?.key ?? "")
        if (!raw) return { type: "failed", error: `请粘贴 API Key（获取地址：${API_KEY_PAGE}）` }
        if (credentialKind(raw) === "web") {
          return { type: "failed", error: "这看起来是网页令牌（JWT）。模型对话要 RunningHub API Key；站点功能请用「一键导入本机登录态」。" }
        }
        // 探测放后台（authorize 秒回铁律），结果只在失败时由 usage/工具暴露。
        probeApiKey(raw, { fetchImpl: doFetch }).catch(() => {})
        // N4：绝不把本机第一份浏览器登录态的身份缝进这把 key——浏览器登录的可能是别的账号，
        // 缝进去会让 usage 显示 A 的额度、站点工具操作 A、对话烧 B。站点身份请另走「一键导入」。
        return successOf({
          webToken: "",
          userId: "",
          name: "RunningHub API Key",
          plan: "RunningHub API Key",
          chatKey: raw,
          source: "paste:api-key",
          expiresAt: null,
          directory,
          extra: { chatKeySource: "pasted" }
        })
      }
    }
  ]
}
