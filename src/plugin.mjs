import { DEFAULT_REGION, MAX_CONCURRENCY, PROVIDER, PROVIDER_ICON, PROVIDER_NAME, PROVIDER_WEBSITE } from "./context.mjs"
import { credentialKind, jwtExpiry, jwtSubject, newerWebToken, verifyWebToken } from "./auth.mjs"
import { str } from "./http.mjs"
import { createLoader, fetchCatalog } from "./llm.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { methodsHook, optionApiKey } from "./methods.mjs"
import { configureProvider, discoverFreeModels, freeCodingEntries, loadModels, modelEntries } from "./models.mjs"
import { ensureFreshWeb, startKeepalive } from "./renew.mjs"
import { accountSession, accountKeys, currentCredential, readCredential, readStore } from "./store.mjs"
import { usageHook } from "./usage.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")

// 宿主 renewAt(a, stored) = `stored.expires - lead`（毫秒绝对时间），refresh 返回体里不带 expires
// 就会被当成「已到期」，每个请求都触发一次续期——spent-once 的 refresh_token 会被烧穿。
// 所以每次续期都要回一个到期时间：优先令牌自己的 exp；拿不到就保守估一段（真实令牌一定带 exp）。
function withExpires(fields, token, hint) {
  const at =
    jwtExpiry(token) ?? (typeof hint === "number" && hint > 0 ? hint : null) ?? Date.now() + 6 * 3_600_000
  return { ...fields, expires: at }
}

/**
 * 一张卡片装下 VibeX：
 *   provider —— RunningHub LLM 网关（OpenAI 兼容）的对话模型
 *   auth     —— 四条快速登录路径（本机导入 / SSO / 网页令牌 / API Key）+ refresh（网页令牌轮换自愈）
 *   usage    —— 每日 Lite 额度 + RunningHub 积分
 *
 * options（plugins.json 里这条的 options）：
 *   region         cn | hk                  LLM 网关区域，默认 cn
 *   rhApiKey       常驻 RunningHub API Key   不想在登录里粘时用
 *   timeoutMs      免费通道硬总上限          默认 180000（0/空串回落默认）
 *   idleTimeoutMs  流空闲看门狗              默认 60000（只认真实 data 帧续期）
 *   firstByteMs    首字节看门狗              默认 120000（慢免费模型首包 15-85s，别调太小）
 *   fetch          宿主注入的 fetch（Bun 下别自己抓 globalThis.fetch）
 */
export function createVibexPlugin(options = {}, fetchImpl) {
  const region = String(options.region ?? "").toLowerCase() === "hk" ? "hk" : DEFAULT_REGION
  const doFetch = options.fetch ?? fetchImpl
  const presetKey = optionApiKey(options)

  // 保活（1.3.0）：进程内单例定时器，空闲时也把 access 续在过期前（48h refresh 窗口内自维持）。
  startKeepalive({ directory: options.directory, fetchImpl: doFetch })

  return {
    config: async (providerConfig) => {
      // 目录拉不到也不影响登录：静态表至少保证卡片里有模型可选。
      const models = await loadModels({ region, fetchImpl: doFetch, budgetMs: 4_000 })
      configureProvider(providerConfig, {
        models,
        region,
        name: PROVIDER_NAME,
        website: PROVIDER_WEBSITE,
        icon: PROVIDER_ICON
      })
    },

    auth: {
      provider: PROVIDER,
      icon: PROVIDER_ICON,
      maxConcurrency: MAX_CONCURRENCY,
      methods: methodsHook({ options: { ...options, rhApiKey: presetKey }, fetchImpl: doFetch }),
      loader: createLoader({
        region,
        fetchImpl: doFetch,
        directory: options.directory,
        timeoutMs: options.timeoutMs,
        idleTimeoutMs: options.idleTimeoutMs,
        firstByteMs: options.firstByteMs
      }),
      usage: usageHook({ fetchImpl: doFetch, directory: options.directory }),
      // 网页令牌按 epoch 轮换：宿主调度续期时从本账号分会话/浏览器取更新令牌（验归属）。
      // 合并语义：返回值不带 type；瞬态失败返 undefined 保留旧 token（A5/A6）。
      // 静态 API Key 无续期端点，不伪造（到期 401 即可）。
      //
      // 1.3.2（P0）：宿主 renewLocked 的实调是 `a.refresh(JSON.parse(JSON.stringify(was)), provider)`
      // ——入参是账号记录对象，不是 usage 那种 getAuth 回调。1.3.0 按 getAuth 写（`await getAuth?.()`），
      // 调用时抛 TypeError 又被下面 catch 吞掉，宿主续期对 vibex 从未生效且不留日志。两种形态都接受。
      async refresh(record) {
        // 1.3.8：整体 13s deadline（宿主 refresh 等待上限 15s）。ensureFreshWeb 双域 + access 回落
        // 与 verifyWebToken 两段串起来最坏可超 15s（探针 16s）——迟到结果被宿主丢弃（out.late）、
        // 一次性 refresh_token 已被服务端轮换作废却合并写回丢失，反复迟到续期空烧轮换。到点返 undefined 保留账号。
        const deadline = Date.now() + 13_000
        const work = (async () => {
        try {
          const stored = typeof record === "function" ? ((await record()) ?? {}) : record ?? {}
          const metadata = stored?.metadata && typeof stored.metadata === "object" ? stored.metadata : {}
          // metadata.vibexToken 优先；纯 web 型记录（metadata 缺该字段）时顶层 key/access 就是网页令牌。
          // 1.3.8：`??` 不跳空串——{key:"", access:<JWT>} 老记录会取到 ""，续期钩子静默空转退避。
          // 与 store/llm/usage 同序取首个非空。
          const topKey = str(stored?.key).trim() || str(stored?.access).trim() || str(stored?.apiKey).trim()
          // 1.3.14：两枚皆 web 时按 exp 择优（与 store/llm/usage 四读取器同源）。
          // 1.3.16：对齐 store/llm/usage 四读取器——vibexToken 未 trim 时空格令牌绕过空守卫，
          // newerWebToken 拿带空格的 JWT 解 exp 必失败，且 verifyWebToken 发出无效请求。
          const metaWeb = str(metadata.vibexToken).trim()
          const topWeb = credentialKind(topKey) === "web" ? topKey : ""
          const webToken = metaWeb && topWeb ? (newerWebToken(metaWeb, topWeb) || metaWeb) : (metaWeb || topWeb)
          if (!webToken) return undefined
          const userId = str(metadata.userId).trim() || jwtSubject(webToken)
          const { fingerprint: fp, session } = accountSession(options.directory, { webToken, userId })
          // 1.3.17：与 store/llm/usage 四读取器同口径 trim——旧版 str(session.webToken) 不 trim，
          // 分会话令牌带前后空白时 candidate 原样进 verifyWebToken（Bearer 头含空格被严格上游 401）
          // 且写回宿主记录污染、jwtExpiry 解不出 exp → withExpires 回落 6h 假到期（契约9 同源对齐）。
          const scoped = str(session.webToken).trim()
          // 自动续期（1.3.0/1.3.1）：宿主调度续期时走 ensureFreshWeb(force)——服务端 /uc/token/refresh
          // （refresh_token 优先），带归属闸 + 写盘校验 + 与保活/请求路径共享单飞与 60s 复用。
          // R2：不覆盖顶层真 API Key；refresh_token 只落插件自有分会话，绝不写回宿主账号记录。
          // 1.3.7：seed 用 newerWebToken 择优（会话旧令牌不得压过宿主记录里的新令牌，与 store/llm 同源）；
          // 超时夹到 7s（双域 ≤14s，宿主 refresh 等待上限 15s）；failInfo 收集失败真因判终局。
          const seedToken = newerWebToken(scoped, webToken)
          const failInfo = {}
          const renewed = await ensureFreshWeb(options.directory, {
            webToken: seedToken,
            // 只传真正的 refresh_token：拿旧 access 当 refresh_token 传会让 seed 指向旧令牌，
            // 续期结果反而比手上的更旧（seed 缺失时 ensureFreshWeb 内部本来就会回落 current）。
            refreshToken: str(session.refreshToken).trim(),
            fp: fp || undefined,
            userId,
            fetchImpl: doFetch,
            timeoutMs: 7_000,
            force: true,
            failInfo
          })
          // 只有「服务端真的铸了新令牌」（≠ 传进去的 seed）才算续期成功；
          // seed 只是分会话里已有的令牌时，下面仍要走验真 + 归属闸才敢收养。
          if (renewed && renewed !== seedToken) {
            const merged = {
              metadata: {
                ...metadata,
                vibexToken: renewed,
                vibexExpiresAt: jwtExpiry(renewed) ?? metadata.vibexExpiresAt ?? null
              }
            }
            if (credentialKind(topKey) !== "apiKey") {
              merged.key = renewed
              merged.access = renewed
            }
            return withExpires(merged, renewed)
          }
          // 1.3.9：对齐 llm.freshWebToken——只有「严格更新」的会话令牌才可作为候选；
          // 旧版 scoped !== webToken 会把更旧的会话残留令牌当候选：终局 auth 时验真 401 被掩盖成瞬态（无限退避、
          // 浏览器自愈永不尝试），或验真通过反而用 +1h 旧令牌覆盖宿主 +24h 新令牌（expires 倒退）。
          const candidate = scoped && newerWebToken(scoped, webToken) !== webToken ? scoped : str(pickBrowserToken()?.token)
          // 拿不到更新令牌 = 本次续期没成功：返回 undefined 让宿主走 failedRenewal 的指数退避
          // （返回一个「令牌没变但假装成功」的对象会把失败掩盖掉，还会让宿主不停重试）。
          // 「每请求都续」的防护只加在成功路径上（下面 withExpires）。
          if (!candidate || candidate === webToken) {
            // 1.3.7：服务端明确拒绝（终局 auth，refresh_token 与 access 均废）才标 expired 让宿主停止重试、
            // 提示重登；5xx/网络/超时（transient）仍返 undefined 保留旧 token 下次再续（契约 §3.2）。
            if (failInfo.reason === "auth") {
              throw Object.assign(new Error("VibeX 登录已失效，请重新登录"), { signIn: "expired" })
            }
            return undefined
          }
          const verified = await verifyWebToken(candidate, { fetchImpl: doFetch, timeoutMs: Math.max(1_000, deadline - Date.now()), light: true })
          if (!verified?.ok) return undefined
          // R2/N4：归属闸对齐 llm.freshWebToken——双方 userId 必须已知且相等，任一方未知即拒绝收养
          // （否则 userId 缺失时可把浏览器里 B 的令牌续进 A）。
          if (!userId || !verified.userId || userId !== verified.userId) return undefined
          // R2：混合账号（顶层是真 API Key + metadata.vibexToken 并存）只续 metadata 里的网页令牌，
          // 绝不用 JWT 覆盖顶层 API Key；只有 web 型记录才更新 key/access。
          const updated = {
            metadata: {
              ...metadata,
              vibexToken: candidate,
              vibexExpiresAt: verified.expiresAt ?? metadata.vibexExpiresAt ?? null
            }
          }
          if (credentialKind(topKey) !== "apiKey") {
            updated.key = candidate
            updated.access = candidate
          }
          return withExpires(updated, candidate, verified.expiresAt)
        } catch (error) {
          // 1.3.7：终局 expired 必须抛给宿主（标记账号停止重试）；其余瞬态错误吞成 undefined 保留旧 token。
          if (error?.signIn === "expired") throw error
          return undefined
        }
        })()
        let timer
        const timeout = new Promise((resolve) => {
          timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now()))
          if (timer.unref) timer.unref()
        })
        try {
          return await Promise.race([work, timeout])
        } finally {
          clearTimeout(timer)
        }
      }
    },

    provider: {
      id: PROVIDER,
      models: async (_provider, ctx = {}) => {
        // 1.3.2：这个钩子的预算只有几秒（宿主 listWait=20s，且前面的 fresh() 已扣过一部分），
        // 目录请求原来写死 20s，冷启动必超时 → out.late，宿主不采用这次结果。
        // 1.3.6：透传宿主取消信号（旧版丢弃全部入参，llm 的 abort 早退守卫对此调用方是死代码）。
        const catalog = await fetchCatalog({ region, fetchImpl: doFetch, timeoutMs: 6_000, signal: ctx?.signal ?? ctx?.abort })
        // 1.3.11（效率）：free-* 走网页令牌的 app-ws 通道，纯 API Key 账号探它们必 404
        // vibex_not_logged_in（且 free-deepseek 排在首位 → 连接测试首探必红、5 个条目被记坏模型）。
        // 账号库里「有账号但全是纯 API Key」时不展开 free-*；完全没账号（首装）保持现状给可选项。
        let includeFree = true
        try {
          const store = readStore(options.directory)
          const keys = accountKeys(store)
          // 1.5.0：provider.models 是全局目录，不按账号过滤。只能用 every：
          // 只要有一个纯 API Key 账号，全局展开 free-* 就会让那个账号选中后必 404。
          if (keys.length > 0) includeFree = keys.every((key) => Boolean(readCredential(store[key]).webToken))
        } catch {
          // 账号库读不到（权限/形状异常）按首装处理，宁可多列也不让卡片空掉。
        }
        let freeModels
        try {
          const credential = currentCredential(options.directory)
          if (includeFree && credential?.webToken) {
            freeModels = await discoverFreeModels({ token: credential.webToken, fetchImpl: doFetch, timeoutMs: 2_500 })
          }
        } catch {
          // 目录发现失败回退静态表，不阻断模型列表
        }
        const entries = {
          ...(includeFree ? freeCodingEntries(region, freeModels?.length ? freeModels : undefined) : {}),
          ...modelEntries({ models: catalog, region })
        }
        // 目录失败回退时打标：宿主不把兜底当权威目录（契约 §P4.1）。
        if (catalog?.[FELL_BACK]) entries[FELL_BACK] = true
        return entries
      }
    }
  }
}
