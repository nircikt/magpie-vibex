import { DEFAULT_REGION, MAX_CONCURRENCY, PROVIDER, PROVIDER_ICON, PROVIDER_NAME, PROVIDER_WEBSITE } from "./context.mjs"
import { credentialKind, decodeJwt, verifyWebToken } from "./auth.mjs"
import { str } from "./http.mjs"
import { createLoader, fetchCatalog } from "./llm.mjs"
import { pickBrowserToken } from "./local-import.mjs"
import { methodsHook, optionApiKey } from "./methods.mjs"
import { configureProvider, freeCodingEntries, loadModels, modelEntries } from "./models.mjs"
import { serverRefresh, startKeepalive } from "./renew.mjs"
import { writeSession } from "./session.mjs"
import { accountSession } from "./store.mjs"
import { buildTools } from "./tools.mjs"
import { usageHook } from "./usage.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")

/**
 * 一张卡片装下 VibeX：
 *   provider —— RunningHub LLM 网关（OpenAI 兼容）的对话模型
 *   auth     —— 四条快速登录路径（本机导入 / SSO / 网页令牌 / API Key）+ refresh（网页令牌轮换自愈）
 *   usage    —— 每日 Lite 额度 + RunningHub 积分
 *   tool     —— 站点全部功能：项目、源码、发布、广场、活动、收藏、评论、数据、OpenImage/Video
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
      // 合并语义：返回值不带 type:"success"；瞬态失败返 undefined 保留旧 token（A5/A6）。
      // 静态 API Key 无续期端点，不伪造（到期 401 即可）。
      async refresh(getAuth) {
        try {
          const record = (await getAuth?.()) ?? {}
          const metadata = record?.metadata && typeof record.metadata === "object" ? record.metadata : {}
          const webToken = str(metadata.vibexToken)
          if (!webToken) return undefined
          const userId = str(metadata.userId) || str(decodeJwt(webToken)?.sub ?? "")
          const { fingerprint: fp, session } = accountSession(options.directory, { webToken, userId })
          const scoped = str(session.webToken)
          // 自动续期（1.3.0）：宿主调度续期时先走服务端 /uc/token/refresh（refresh_token 优先），
          // 无需浏览器；成功写回分会话 + 合并 metadata（R2：不覆盖顶层真 API Key）。
          const seed = str(session.refreshToken) || scoped || webToken
          const renewed = await serverRefresh(seed, { fetchImpl: doFetch, timeoutMs: 12_000 })
          if (renewed.ok) {
            const got = str(decodeJwt(renewed.accessToken)?.sub ?? "")
            if (userId && got && userId !== got) return undefined
            writeSession(
              options.directory,
              {
                webToken: renewed.accessToken,
                refreshToken: renewed.refreshToken || str(session.refreshToken),
                userId: got || userId
              },
              fp || undefined
            )
            const topKey = str(record?.key ?? record?.access ?? "")
            const merged = {
              metadata: {
                ...metadata,
                vibexToken: renewed.accessToken,
                vibexExpiresAt: renewed.expiresAt ?? metadata.vibexExpiresAt ?? null,
                vibexRefreshToken: renewed.refreshToken || str(metadata.vibexRefreshToken)
              }
            }
            if (credentialKind(topKey) !== "apiKey") {
              merged.key = renewed.accessToken
              merged.access = renewed.accessToken
            }
            return merged
          }
          const candidate = scoped && scoped !== webToken ? scoped : str(pickBrowserToken()?.token)
          if (!candidate || candidate === webToken) return undefined
          const verified = await verifyWebToken(candidate, { fetchImpl: doFetch, timeoutMs: 12_000 })
          if (!verified?.ok) return undefined
          // R2/N4：归属闸对齐 llm.freshWebToken——双方 userId 必须已知且相等，任一方未知即拒绝收养
          // （否则 userId 缺失时可把浏览器里 B 的令牌续进 A）。
          if (!userId || !verified.userId || userId !== verified.userId) return undefined
          // R2：混合账号（顶层是真 API Key + metadata.vibexToken 并存）只续 metadata 里的网页令牌，
          // 绝不用 JWT 覆盖顶层 API Key；只有 web 型记录才更新 key/access。
          const top = str(record?.key ?? record?.access ?? "")
          const updated = {
            metadata: {
              ...metadata,
              vibexToken: candidate,
              vibexExpiresAt: verified.expiresAt ?? metadata.vibexExpiresAt ?? null
            }
          }
          if (credentialKind(top) !== "apiKey") {
            updated.key = candidate
            updated.access = candidate
          }
          return updated
        } catch {
          return undefined
        }
      }
    },

    provider: {
      id: PROVIDER,
      models: async () => {
        const catalog = await fetchCatalog({ region, fetchImpl: doFetch })
        const entries = {
          ...freeCodingEntries(),
          ...modelEntries({ models: catalog, region })
        }
        // 目录失败回退时打标：宿主不把兜底当权威目录（契约 §P4.1）。
        if (catalog?.[FELL_BACK]) entries[FELL_BACK] = true
        return entries
      }
    },

    tool: buildTools({ fetchImpl: doFetch })
  }
}