// tools 层审计修复回归（2026-12-11）：全部离线，stub fetch，不发任何真实上游请求。
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { TOOL_DEFINITIONS, buildTools, clearGalleryCache } from "../src/tools.mjs"
import { clearCatalogCache } from "../src/llm.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`

function mkStore(entries) {
  const dir = mkdtempSync(join(tmpdir(), "vibex-fixes-"))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries))
  return dir
}
const webStore = (sub = "7") => {
  const token = jwt(sub)
  return mkStore({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } })
}
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

test("favorites add：必须 PUT /gallery/favorites/{id} + body {source:'gallery'}（上游 Kg 实证）", async () => {
  const dir = webStore()
  const seen = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url, init = {}) => {
        seen.push({ url: String(url), method: init.method, body: init.body })
        return json({ code: 0 })
      }
    })
    const added = await tools.favorites.execute({ appId: "app-x", action: "add" })
    assert.equal(added.ok, true)
    assert.equal(seen.length, 1)
    assert.equal(seen[0].method, "PUT")
    assert.deepEqual(JSON.parse(seen[0].body), { source: "gallery" })
    assert.match(seen[0].url, /\/vc\/api\/gallery\/favorites\/app-x$/u)
    const removed = await tools.favorites.execute({ appId: "app-x", action: "remove" })
    assert.equal(removed.ok, true)
    assert.equal(seen[1].method, "DELETE")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("account：厂商未报的数字字段一律省略，绝不填 0（wallet 只回 billing_version 也不出 points:0）", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/me/wallet-balance")) return json({ billing_version: "NEW" })
        if (u.includes("/me/lite-usage")) return json({})
        if (u.includes("/me/coding-llm-usage")) return json({ summary: { calls: 3 } })
        if (u.includes("/capabilities")) return json({ mini_program: false })
        return json({})
      }
    })
    const out = await tools.account.execute({})
    assert.equal(out.ok, true)
    assert.equal(out.site.wallet.billingVersion, "NEW")
    assert.equal(out.site.wallet.points, undefined)
    assert.equal(out.site.wallet.cash, undefined)
    assert.equal(out.site.dailyQuota.tokensWeighted, undefined)
    assert.equal(out.site.dailyQuota.limitWeighted, undefined)
    assert.equal(out.site.dailyQuota.usedPercent, undefined)
    assert.equal(out.site.dailyQuota.costYuan, undefined)
    const serialized = JSON.stringify(out)
    assert.ok(!serialized.includes('"points":0'), "不许出现 points:0")
    assert.ok(!serialized.includes('"tokensWeighted":0'), "不许出现 tokensWeighted:0")
    assert.ok(!serialized.includes('"costYuan":0'), "不许出现 costYuan:0")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("account：厂商报了的数字照常输出；wallet_balance:null 保留 null（显式无现金钱包）", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/me/wallet-balance")) return json({ billing_version: "OLD", point_balance: 120, wallet_balance: null })
        if (u.includes("/me/lite-usage")) return json({ tokens_weighted: 50, daily_token_limit_weighted: 200, cost_yuan: 0.5 })
        return json({})
      }
    })
    const out = await tools.account.execute({})
    assert.equal(out.site.wallet.points, 120)
    assert.equal(out.site.wallet.cash, null)
    assert.equal(out.site.dailyQuota.tokensWeighted, 50)
    assert.equal(out.site.dailyQuota.usedPercent, 25)
    assert.equal(out.site.dailyQuota.costYuan, 0.5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("models：透传取消 signal（fetchCatalog 支持 signal 后已 abort 零网络；未合流则断言传参形状）", async () => {
  clearCatalogCache()
  const controller = new AbortController()
  controller.abort()
  let networkCalls = 0
  const fetchImpl = async (url, init = {}) => {
    if (init.signal?.aborted) {
      const error = new Error("aborted")
      error.name = "AbortError"
      throw error
    }
    networkCalls += 1
    return json({ data: [{ id: "synthetic/model-a" }] })
  }
  const tools = buildTools({ fetchImpl })
  await tools.models.execute({}, { abort: controller.signal })
  const llmSrc = readFileSync(new URL("../src/llm.mjs", import.meta.url), "utf8")
  const catalogTakesSignal = /fetchCatalog\(\{[^}]*\bsignal\b/u.test(llmSrc)
  if (catalogTakesSignal) {
    assert.equal(networkCalls, 0, "已 abort 的 ctx 不应发出目录请求")
  } else {
    // lead 核心层尚未合流：先锁传参形状（fetchCatalog 收到 ctx.signal），合流后本测试自动升级为行为断言
    const toolsSrc = readFileSync(new URL("../src/tools.mjs", import.meta.url), "utf8")
    assert.match(toolsSrc, /fetchCatalog\(\{[^}]*signal:\s*ctx\.signal/u, "toolModels 必须把 ctx.signal 传给 fetchCatalog")
  }
  clearCatalogCache()
})

test("鉴权刷新重试有预算钳制：剩余预算不足就不重跑，返回首次结果+提示", async () => {
  const definition = TOOL_DEFINITIONS.apps
  const original = definition.execute
  let runs = 0
  let refreshSawAccountKey = null
  try {
    definition.execute = async () => {
      runs += 1
      return runs === 1 ? { ok: false, reason: "auth", error: "412 TOKEN_INVALID" } : { ok: true, apps: [] }
    }
    // 场景 1：预算 50ms，刷新耗 80ms → 剩余为负，不重跑
    const slowRefresh = buildTools({
      refreshWebToken: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80))
        return { ok: true }
      }
    })
    const first = await slowRefresh.apps.execute({}, { budgetMs: 50 })
    assert.equal(runs, 1, "预算不足时不许重跑 execute")
    assert.equal(first.ok, false)
    assert.equal(first.retrySkipped, "budget")
    assert.match(first.hint, /预算/)
    // 场景 2：预算充足 → 刷新后重跑一次；account_key 透传给刷新
    runs = 0
    const fastRefresh = buildTools({
      refreshWebToken: async (ctx) => {
        refreshSawAccountKey = ctx.accountKey
        return { ok: true }
      }
    })
    const second = await fastRefresh.apps.execute({ account_key: "vibex#2" }, {})
    assert.equal(runs, 2, "预算充足时应刷新后重跑一次")
    assert.equal(second.ok, true)
    assert.equal(refreshSawAccountKey, "vibex#2")
  } finally {
    definition.execute = original
  }
})

test("多账号：account_key 透传 currentCredential，指定账号用自己的令牌；不传默认第一个账号", async () => {
  const tokenA = jwt("11")
  const tokenB = jwt("22")
  const dir = mkStore({
    vibex: { key: tokenA, metadata: { vibexToken: tokenA, userId: "11" } },
    "vibex#2": { key: tokenB, metadata: { vibexToken: tokenB, userId: "22" } }
  })
  const authSeen = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url, init = {}) => {
        authSeen.push(init.headers?.Authorization)
        return json({ apps: [] })
      }
    })
    await tools.apps.execute({ account_key: "vibex#2" })
    assert.equal(authSeen.at(-1), `Bearer ${tokenB}`)
    await tools.apps.execute({})
    assert.equal(authSeen.at(-1), `Bearer ${tokenA}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("工具名全部短名（17 个，无 vibex_ 双前缀）；用凭据的工具都有 account_key 参数", () => {
  const names = Object.keys(TOOL_DEFINITIONS)
  assert.equal(names.length, 17)
  assert.deepEqual(
    [...names].sort(),
    ["account", "activities", "api_key", "app_action", "app_create", "app_detail", "app_source", "apps", "capabilities", "code_models", "comments", "favorites", "gallery", "generate", "models", "publish", "stats"].sort()
  )
  for (const name of names) {
    assert.ok(!name.startsWith("vibex_"), `${name} 不许自带 vibex_ 前缀`)
    if (name !== "models") {
      assert.ok(TOOL_DEFINITIONS[name].args.properties.account_key, `${name} 缺 account_key`)
    }
  }
})

test("gallery industry 枚举 13 类含 iot；iot 过滤可用", async () => {
  const enumValues = TOOL_DEFINITIONS.gallery.args.properties.industry.enum
  assert.equal(enumValues.length, 13)
  assert.ok(enumValues.includes("iot"))
  clearGalleryCache()
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () =>
        json({
          items: [
            { app_id: "a", title: "传感器面板", gallery_industry: "iot", gallery_category: "practical_tools" },
            { app_id: "b", title: "画作", gallery_industry: "design", gallery_category: "creative_design" }
          ]
        })
    })
    const out = await tools.gallery.execute({ industry: "iot" })
    assert.equal(out.ok, true)
    assert.equal(out.matched, 1)
    assert.equal(out.items[0].id, "a")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearGalleryCache()
  }
})

test("app_action：错误文案不再列不支持的 stop", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => json({}) })
    const out = await tools.app_action.execute({ appId: "app-x", action: "stop" })
    assert.equal(out.ok, false)
    // 回显被拒的 action 名没问题，但「支持的动作」列表里不许再出现 stop
    assert.ok(!/（[^）]*stop/u.test(out.error), "支持列表不许再列 stop")
    assert.match(out.error, /start \| delete \| llm-provider \| rollback \| remix/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("limit 下限钳制：apps/app_source/comments/activities 负值不再 slice 丢尾项", async () => {
  clearGalleryCache()
  const dir = webStore()
  const commentLimits = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/source/tree")) {
          return json({ entries: [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }], roots: [] })
        }
        if (u.includes("/comments")) {
          commentLimits.push(new URL(u).searchParams.get("limit"))
          return json({ items: [{ id: "c1", content: "x" }, { id: "c2", content: "y" }], total: 2 })
        }
        if (u.includes("/announcements/")) return json({})
        if (u.includes("/gallery")) {
          return json({ items: [{ app_id: "a", title: "创作大赛" }, { app_id: "b", title: "挑战赛" }] })
        }
        return json({ apps: [{ app_id: "a", name: "A" }, { app_id: "b", name: "B" }, { app_id: "c", name: "C" }] })
      }
    })
    const apps = await tools.apps.execute({ limit: -5 })
    assert.equal(apps.apps.length, 1, "负 limit 应钳到 1，而不是 slice(0,-5) 丢尾项")
    const tree = await tools.app_source.execute({ appId: "app-x", limit: -1 })
    assert.equal(tree.files.length, 1)
    const comments = await tools.comments.execute({ appId: "app-x", limit: -3 })
    assert.equal(comments.ok, true)
    assert.equal(commentLimits.at(-1), "1")
    const activities = await tools.activities.execute({ limit: -2 })
    assert.equal(activities.activityApps.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearGalleryCache()
  }
})

const TEST_API_KEY = "rh-" + "test-key-0001"

test("openApiBizError 豁免码统一 0/200；业务错误码照常失败", async () => {
  const dir = mkStore({ vibex: { key: TEST_API_KEY } })
  try {
    const make = (payload) => buildTools({ directory: dir, fetchImpl: async () => json(payload) })
    const ok200 = await make({ code: 200, taskId: "123" }).generate.execute({ endpoint: "vendor/model", input: {} })
    assert.equal(ok200.ok, true, "code:200 是成功信封，不许误判业务错误")
    assert.equal(ok200.taskId, "123")
    const ok0 = await make({ code: 0, taskId: "456" }).generate.execute({ endpoint: "vendor/model", input: {} })
    assert.equal(ok0.ok, true)
    const bad = await make({ code: 1007, msg: "parse failed" }).generate.execute({ endpoint: "vendor/model", input: {} })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, "1007")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate endpoint 校验：拒绝路径遍历/超三段/绝对 URL，合法 slug（含版本点号、三段）放行", async () => {
  const dir = mkStore({ vibex: { key: TEST_API_KEY } })
  let calls = 0
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => {
        calls += 1
        return json({ taskId: "789" })
      }
    })
    for (const endpoint of ["../../evil", "a/b/c/d", "https://evil.example/x", "/vendor/model", "vendor/..", "a/../b", "vendor\\model", "..%2fmodel"]) {
      const out = await tools.generate.execute({ endpoint, input: {} })
      assert.equal(out.ok, false, `${endpoint} 应被拒绝`)
      assert.match(out.error, /形状不合法/u)
    }
    assert.equal(calls, 0, "非法 endpoint 不许发请求")
    const good = await tools.generate.execute({ endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "p" } })
    assert.equal(good.ok, true)
    // 上游真实音频/3D 端点带版本号点号、最多三段：必须放行（注册表实测形状）
    const tts = await tools.generate.execute({ endpoint: "bytedance/doubao-seed-tts-2.0", input: { text: "你好" } })
    assert.equal(tts.ok, true)
    const threeSeg = await tools.generate.execute({ endpoint: "rhart-audio/suno-v4.5/custom", input: {} })
    assert.equal(threeSeg.ok, true)
    assert.equal(calls, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})