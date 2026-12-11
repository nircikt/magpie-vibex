// 1.3.12 第十二轮全面自检回归（全离线合成夹具，零真实网络）。
import { strict as assert } from "node:assert"
import test, { beforeEach } from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLoader, toModelEntry, clearCatalogCache } from "../src/llm.mjs"
import { modelEntries, configureProvider } from "../src/models.mjs"
import { buildTools } from "../src/tools.mjs"
import { fetchAppMetas, invalidateAppsCache, flattenMessagesWithMeta, poolInternals } from "../src/ws-bridge.mjs"
import { scanLocalTokens, fileScanInternals } from "../src/local-import.mjs"
import { seedRefreshToken } from "../src/renew.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const WEB = fakeJwt({ sub: "1234567", username: "fakeuser", exp: Math.floor(Date.now() / 1000) + 86400 })
const API_KEY = "rh-fake-api-key-0123456789abcdef"
const DEAD = "rh-fake-dead-key-0123456789abcdef"
const NEW = "rh-fake-new-key-0123456789abcdef"
const URL_CHAT = "https://llm.runninghub.cn/v1/chat/completions"
const jr = (p, s = 200) => new Response(JSON.stringify(p), { status: s, headers: { "content-type": "application/json" } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r14-"))
const APPS_PAYLOAD = { apps: [{ app_id: "app-fake-1", name: "n", status_cached: "running", host_ip: "10.1.2.3", host_ports: "8080" }] }

beforeEach(() => {
  poolInternals.appsMemo.clear()
  poolInternals.appsInflight.clear()
  poolInternals.appPoolCache.clear()
  poolInternals.metaCache.clear()
  clearCatalogCache()
})

test("并发 401 重建守卫：晚到的 401 不得抹掉别人刚重建的新 key（修前 A=200 B=401 C=401 creates=3 卡死）", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    let creates = 0
    let chatDead = 0
    const fetchImpl = async (input, init = {}) => {
      const url = String(input?.url ?? input)
      if (url.includes("/apiKey/createConsumer")) {
        creates += 1
        await sleep(10)
        return creates === 1 ? jr({ code: 0, data: NEW }) : jr({ code: 301, msg: "PARAMS_INVALID" })
      }
      if (url.includes("/chat/completions")) {
        const auth = new Headers(init.headers).get("authorization") || ""
        if (auth.includes(NEW)) {
          return jr({ id: "c", created: 1, model: "glm-5.2", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] })
        }
        chatDead += 1
        if (chatDead === 2) await sleep(60) // 第二个 401 晚到：此时第一个请求已重建完
        return jr({ error: { message: "APIKEY_USER_NOT_FOUND" } }, 401)
      }
      return jr({})
    }
    const loader = createLoader({ directory: dir, fetchImpl })
    const getAuth = async () => ({ key: DEAD, metadata: { vibexToken: WEB, userId: "1234567" } })
    const auth = await loader(getAuth)
    const post = () => auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    const [a, b] = await Promise.all([post(), post()])
    const c = await post() // 第三发：会话/缓存里必须仍是新 key，账号不被卡死
    assert.equal(a.status, 200)
    assert.equal(b.status, 200, "晚到 401 必须复用/找回新 key，不得 401")
    assert.equal(c.status, 200, "后续请求必须仍拿新 key（修前被抹回死 key 永久 401）")
    assert.ok(creates <= 2, `create 至多 2 次（修前 3 次且全 301 卡死），实际 ${creates}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_action delete / app_create 成功后作废免费通道 apps memo + 池缓存（修前池 TTL 60s 内仍选已删 app）", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: WEB, metadata: { vibexToken: WEB, userId: "1234567" } } }))
    const key = poolInternals.accountKeyOf(WEB)
    const seed = () => {
      poolInternals.appsMemo.set(key, { value: { ok: true, metas: [{ app_id: "app-x", host_ip: "10.1.2.3" }] }, at: Date.now() })
      poolInternals.appPoolCache.set(key, { metas: [{ app_id: "app-x", host_ip: "10.1.2.3" }], at: Date.now() })
    }
    const okFetch = async () => jr({ code: 0, data: { app: { app_id: "app-new", name: "n" } } })
    const tools = buildTools({ directory: dir, fetchImpl: okFetch })
    seed()
    const del = await tools.app_action.execute({ action: "delete", appId: "app-x", confirm: true })
    assert.equal(del.ok, true, JSON.stringify(del))
    assert.equal(poolInternals.appsMemo.has(key), false, "delete 后 memo 必须作废")
    assert.equal(poolInternals.appPoolCache.has(key), false, "delete 后池缓存必须作废")
    seed()
    const cre = await tools.app_create.execute({ name: "n" })
    assert.equal(cre.ok, true, JSON.stringify(cre))
    assert.equal(poolInternals.appsMemo.has(key), false, "create 后 memo 必须作废")
    assert.equal(poolInternals.appPoolCache.has(key), false, "create 后池缓存必须作废")
  } finally {
    poolInternals.appsMemo.clear()
    poolInternals.appPoolCache.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- apps 单飞：不继承首调用方 signal/预算

test("fetchAppMetas 单飞：A 取消不连累未取消的 B（修前 B 也拿 aborted）", async () => {
  const ac = new AbortController()
  const fetchImpl = async () => { await sleep(100); return jr(APPS_PAYLOAD) }
  const a = fetchAppMetas({ token: WEB, fetchImpl, signal: ac.signal, timeoutMs: 5_000 })
  const b = fetchAppMetas({ token: WEB, fetchImpl, timeoutMs: 5_000 })
  setTimeout(() => ac.abort(), 20)
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ra.reason, "aborted")
  assert.equal(rb.ok, true, `未取消的 B 必须拿到列表：${JSON.stringify(rb)}`)
})

test("fetchAppMetas 单飞：A 预算 30ms 不连累 5s 预算的 B（修前 B 同样 30ms 超时）", async () => {
  const fetchImpl = async () => { await sleep(100); return jr(APPS_PAYLOAD) }
  const a = fetchAppMetas({ token: WEB, fetchImpl, timeoutMs: 30 })
  const b = fetchAppMetas({ token: WEB, fetchImpl, timeoutMs: 5_000 })
  const [ra, rb] = await Promise.all([a, b])
  assert.equal(ra.reason, "timeout")
  assert.equal(rb.ok, true, `B 必须按自己的预算等到结果：${JSON.stringify(rb)}`)
})

test("invalidateAppsCache 拦住在途 GET 回写：作废后旧快照不得复活 memo；metaCache 一并清", async () => {
  const key = poolInternals.accountKeyOf(WEB)
  poolInternals.metaCache.set(key, { meta: { app_id: "app-old" }, at: Date.now() })
  const fetchImpl = async () => { await sleep(80); return jr(APPS_PAYLOAD) }
  const pending = fetchAppMetas({ token: WEB, fetchImpl, timeoutMs: 5_000 })
  await sleep(20)
  invalidateAppsCache(WEB) // GET 在途时作废（删 app / 建新 app / APP_DELETING 同款窗口）
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(poolInternals.appsMemo.has(key), false, "作废后在途旧快照不得写回 memo")
  assert.equal(poolInternals.metaCache.has(key), false, "invalidate 必须连 metaCache 一起清")
})

// ---------------------------------------------------------------- 截断提示头原子性

test("flattenMessagesWithMeta：system 窄窗口（59894–59923）第二遍兜底不得把提示头腰斩", () => {
  for (let n = 59894; n <= 59923; n += 1) {
    const { prompt, truncatedChars } = flattenMessagesWithMeta([
      { role: "system", content: "系".repeat(n) },
      { role: "user", content: "字".repeat(80_000) },
      { role: "user", content: "本轮问题" }
    ])
    assert.ok(prompt.length <= 60_000, `n=${n} 超长`)
    assert.ok(prompt.includes("本轮问题"), `n=${n} 本轮问题必须保留`)
    assert.ok(truncatedChars > 0, `n=${n} 截断必须可观测`)
    const hasFull = prompt.includes("[提示：对话历史超出本通道上限，已丢弃最早的")
    const hasAny = prompt.includes("已丢弃最早的")
    assert.equal(hasAny, hasFull, `n=${n} 提示头必须原子：要么完整要么整个不在，绝不留残片`)
  }
})

// ---------------------------------------------------------------- 目录契约：rate 层级 + 权威模态三层一致

test("toModelEntry：rate 读 pricing.discountRate（真实目录形状），顶层兜底，null/空串不编造", () => {
  assert.equal(toModelEntry({ id: "a", pricing: { discountRate: 0.7 } }, "cn").rate, 0.7)
  assert.equal(toModelEntry({ id: "b", discountRate: 0.5 }, "cn").rate, 0.5)
  assert.equal(toModelEntry({ id: "c", pricing: { discountRate: null } }, "cn").rate, undefined)
  assert.equal(toModelEntry({ id: "d", pricing: { discountRate: "" } }, "cn").rate, undefined)
  assert.equal(toModelEntry({ id: "e", pricing: null }, "cn").rate, undefined)
})

test("权威 input_modalities 含 file：document 标志/provider.models/静态表三层同源（glm-5.4 形状）", () => {
  const item = { id: "glm/glm-5.4", context_length: 131_072, input_modalities: ["text", "image", "video", "file"], capabilities: { tools: true, streaming: true } }
  const entry = toModelEntry(item, "cn")
  assert.equal(entry.document, true, "file 模态必须派生 document 标志")
  assert.equal(entry.modalities.input.pdf, true)
  const dyn = modelEntries({ models: [entry], region: "cn" })["glm/glm-5.4"]
  assert.equal(dyn.capabilities.input.pdf, true, "provider.models 必须给 pdf=true")
  assert.equal(dyn.capabilities.attachment, true)
  const cfg = {}
  configureProvider(cfg, { models: [entry], region: "cn" })
  const stat = cfg.provider.vibex.models["glm/glm-5.4"]
  // 1.3.13：契约面模态数组归一宿主词表——file/document → pdf（布尔位仍 true）
  assert.ok(stat.modalities.input.includes("pdf"), "静态表必须按宿主词表表态 pdf")
  assert.ok(!stat.modalities.input.includes("file") && !stat.modalities.input.includes("document"), "上游词汇不得漏进契约面")
  assert.ok(dyn.modalities.input.includes("pdf"), "动态条目模态数组同归一")
  assert.equal(stat.attachment, true)
})

// ---------------------------------------------------------------- price-preview 形状守卫

function keyStore() {
  const dir = tempDir()
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: API_KEY, metadata: {} } }))
  return dir
}

test("price-preview：200 缺价如实 ok:false；业务错带 note/action/endpoint；未报字段不编造", async () => {
  const dir = keyStore()
  try {
    const empty = buildTools({ directory: dir, fetchImpl: async () => jr({ code: 0, data: {} }) })
    const out = await empty.generate.execute({ action: "price-preview", endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(out.ok, false, "缺任何价格信息必须如实失败")
    assert.match(String(out.note), /不影响 submit/u)
    const biz = buildTools({ directory: dir, fetchImpl: async () => jr({ code: 1007, errorMessage: "params invalid" }) })
    const bz = await biz.generate.execute({ action: "price-preview", endpoint: "rhart-image-n-pro/text-to-image", input: {} })
    assert.equal(bz.ok, false)
    assert.match(String(bz.note), /不影响 submit/u)
    assert.equal(bz.action, "price-preview")
    assert.equal(bz.endpoint, "rhart-image-n-pro/text-to-image")
    const partial = buildTools({ directory: dir, fetchImpl: async () => jr({ code: 0, data: { priceText: "0.12 元" } }) })
    const pt = await partial.generate.execute({ action: "price-preview", endpoint: "rhart-image-n-pro/text-to-image", input: {} })
    assert.equal(pt.ok, true)
    assert.equal(pt.priceText, "0.12 元")
    assert.equal(pt.currency, void 0, "未报 currency 不得写死 CNY")
    assert.equal(pt.freeLimit, void 0, "未报 freeLimit 不得写死 false")
    assert.equal(pt.estimatedPrice, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate query 超时：timed_out:true + 再查一次指引（任务可能仍在跑）", async () => {
  const dir = keyStore()
  try {
    const hangFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal
        const fire = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
        if (sig?.aborted) return fire()
        sig?.addEventListener("abort", fire, { once: true })
      })
    const hang = buildTools({ directory: dir, fetchImpl: hangFetch })
    const out = await hang.generate.execute({ action: "query", taskId: "123456" }, { budgetMs: 5_000 })
    assert.equal(out.ok, false)
    assert.equal(out.reason, "timeout")
    assert.equal(out.timed_out, true)
    assert.match(String(out.hint), /再 query/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 纯 key 账号 401 kept

test("纯 API Key 账号网关 401：必须带 X-Magpie-Sign-In: kept（修前裸 401 标死账号）", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    const loader = createLoader({ directory: dir, fetchImpl: async () => jr({ error: { message: "invalid api key" } }, 401) })
    const auth = await loader(async () => ({ key: API_KEY }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- degraded 空集标注

test("models 工具 degraded：warning 必须说明新能力位未知、空集不代表真实无支持", async () => {
  const dir = keyStore()
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => { throw new Error("network down") } })
    const out = await tools.models.execute({ webSearch: true })
    assert.equal(out.degraded, true)
    assert.equal(out.matched, 0)
    assert.match(String(out.warning), /未知/u)
    assert.match(String(out.warning), /空集不代表真实无支持/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- seedRefreshToken 单飞

test("seedRefreshToken 并发：同一账号只轮换一次（与请求/保活共用单飞锁）", async () => {
  const dir = tempDir()
  try {
    const current = fakeJwt({ sub: "1234567", username: "fakeuser", exp: Math.floor(Date.now() / 1000) + 600 })
    const renewed = fakeJwt({ sub: "1234567", username: "fakeuser", exp: Math.floor(Date.now() / 1000) + 86400 })
    let refreshCalls = 0
    const fetchImpl = async (input) => {
      const url = String(input?.url ?? input)
      if (url.includes("/token/refresh")) {
        refreshCalls += 1
        await sleep(50)
        return jr({ code: 0, data: { access_token: renewed, refresh_token: "r-fake-new", expire_in: 86400 } })
      }
      return jr({})
    }
    const opts = { webToken: current, userId: "1234567", fp: "fp-r14-seed", fetchImpl }
    const [a, b] = await Promise.all([seedRefreshToken(dir, opts), seedRefreshToken(dir, opts)])
    assert.equal(refreshCalls, 1, `一次性 refresh_token 只能消费一次，实际 ${refreshCalls}`)
    assert.equal(a, renewed)
    assert.equal(b, renewed)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- LevelDB memo 淘汰策略

test("FILE_SCAN_CACHE 满 512：淘汰最旧一条而非全清（多 profile 机器 memo 不再 thrashing）", () => {
  const root = tempDir()
  try {
    const leveldb = join(root, "Default", "Local Storage", "leveldb")
    mkdirSync(leveldb, { recursive: true })
    const file = join(leveldb, "000001.log")
    const token = fakeJwt({ sub: "2222222", username: "fakeuser", exp: Math.floor(Date.now() / 1000) + 86400 })
    writeFileSync(file, `https://www.runninghub.cn\x00\x00Rh-Accesstoken\x00\x00${token}`, "latin1")
    const cache = fileScanInternals.FILE_SCAN_CACHE
    cache.clear()
    for (let i = 0; i < 512; i += 1) cache.set(`dummy-${i}`, { mtimeMs: 0, size: 0, ctimeMs: 0, ino: i, hits: [] })
    const hits = scanLocalTokens({ roots: [["FakeBrowser", root]] })
    assert.ok(hits.some((h) => h.token === token))
    assert.equal(cache.size, 512, "满时淘汰一条，总数不变")
    assert.equal(cache.has("dummy-0"), false, "最旧一条被淘汰")
    assert.equal(cache.has("dummy-511"), true, "其余保留")
    assert.ok(cache.has(file), "新文件入缓存")
  } finally {
    fileScanInternals.FILE_SCAN_CACHE.clear()
    rmSync(root, { recursive: true, force: true })
  }
})