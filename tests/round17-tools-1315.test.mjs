// 1.3.15 第十五轮工具面审计回归（全离线合成夹具，零真实网络、零真实凭据）。
// 覆盖 R15-A..I 九处修复；每条附 HEAD(0430052) 修前探针实测（见注释），修复后断言。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildTools, clearGalleryCache } from "../src/tools.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (sub = "r15u1") => `${b64u({ alg: "HS256" })}.${b64u({ sub, epoch: 1, exp: Math.floor(Date.now() / 1000) + 86400 })}.synthetic-signature`
const WEB = fakeJwt()
const jr = (p, s = 200, h) => new Response(JSON.stringify(p), { status: s, headers: h ?? { "content-type": "application/json" } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r17-"))

function seed(dir, token = WEB) {
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({
    vibex: { type: "api", key: token, metadata: { userId: "r15u1", chatReady: true } }
  }))
}
function routes(map) {
  const calls = []
  return {
    calls,
    fetch: async (url, init) => {
      const u = String(url).replace(/^https?:\/\/[^/]+/u, "").split("?")[0]
      calls.push({ u, method: init?.method ?? "GET" })
      for (const [re, handler] of map) if (re.test(u)) return handler(u, init)
      return jr({ error: "unrouted " + u }, 404)
    }
  }
}
// 挂死但尊重 abort signal 的假 fetch（真 fetch 会被 request() 的超时护栏 abort）
const hangFetch = (ms = 60000) => (u, i) => new Promise((res, rej) => {
  const t = setTimeout(() => res(jr({ code: 0 })), ms)
  i?.signal?.addEventListener?.("abort", () => { clearTimeout(t); const e = new Error("The operation was aborted"); e.name = "AbortError"; rej(e) }, { once: true })
})
function resetShared() {
  clearGalleryCache()
  globalThis.__magpieVibexPublishStatics?.clear()
  globalThis["magpie.vibex.renewTasks"]?.clear?.()
  globalThis["magpie.vibex.renewRecent"]?.clear?.()
}
function toolsFor(dir, f, extra = {}) {
  return buildTools({ directory: dir, fetchImpl: f.fetch, signal: new AbortController().signal,
    refreshWebToken: async () => ({ ok: false, error: "no-refresh" }), ...extra })
}

// ---------------------------------------------------------------- R15-A publish slugCheck
// 修前 HEAD 探针：slug-check 200{code:412} → ok:true、slugCheck:{error}、refreshCalled:false；
// slug-check 500 → ok:true 无 degraded、errors[] 不含 slug。KNOWN_ISSUES 1.3.14 声称已修，HEAD 实未落地。
test("R15-A1 publish：slugCheck 鉴权失败走 fail() 触发包装层刷新重跑，不再吞成 ok:true", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    let refreshed = false, second = false
    const f = routes([
      [/\/vc\/api\/apps\/public-publish-policy$/u, () => jr({ code: 0, max_publish: 3 })],
      [/\/vc\/api\/apps\/publish-url-capabilities$/u, () => jr({ code: 0, modes: [] })],
      [/\/vc\/api\/apps\/app-1\/publish\/readiness$/u, () => jr({ code: 0, ready: true })],
      [/\/vc\/api\/apps\/app-1\/slug-suggest$/u, () => jr({ code: 0, slug: "x" })],
      [/\/vc\/api\/apps\/app-1\/slug-check$/u, () => { if (refreshed) { second = true; return jr({ code: 0, available: true }) } return jr({ code: 412, msg: "TOKEN_INVALID" }) }],
    ])
    const tools = toolsFor(dir, f, { budgetMs: 45000, refreshWebToken: async () => { refreshed = true; return { ok: true, token: fakeJwt() } } })
    const r = await tools.publish.execute({ appId: "app-1", slug: "my-slug" }, {})
    assert.equal(refreshed, true, "slugCheck auth 必须触发刷新")
    assert.equal(second, true, "刷新后必须重跑")
    assert.equal(r.ok, true, `重跑后应成功：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.slugCheck?.available, true)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-A2 publish：slugCheck 非鉴权失败计入 degraded/errors，不再静默 ok:true 无标注", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/public-publish-policy$/u, () => jr({ code: 0, max_publish: 3 })],
      [/\/vc\/api\/apps\/publish-url-capabilities$/u, () => jr({ code: 0, modes: [] })],
      [/\/vc\/api\/apps\/app-1\/publish\/readiness$/u, () => jr({ code: 0, ready: true })],
      [/\/vc\/api\/apps\/app-1\/slug-suggest$/u, () => jr({ code: 0, slug: "x" })],
      [/\/vc\/api\/apps\/app-1\/slug-check$/u, () => jr({ msg: "boom" }, 500)],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).publish.execute({ appId: "app-1", slug: "my-slug" }, {})
    assert.equal(r.ok, true)
    assert.equal(r.degraded, true, "slugCheck 失败必须标 degraded")
    assert.ok(r.errors?.some((e) => e.includes("slug")), `errors 必须含 slug 腿：${JSON.stringify(r.errors)}`)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-B create/remix fail-closed
// 修前 HEAD 探针：POST /apps 200{code:0,app:{}} → ok:true 且 app.id:""（假成功，模型拿空 id 继续/重提）。
test("R15-B1 app_create：成功信封缺 app_id → ok:false + ambiguous（不得假成功诱导重提）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([[/\/vc\/api\/apps$/u, (u, i) => i?.method === "POST" ? jr({ code: 0, app: {} }) : jr({ code: 0, apps: [] })]])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_create.execute({ name: "t" }, {})
    assert.equal(r.ok, false, `空 app_id 不得 ok:true：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.ambiguous, true, "POST 已执行，必须标结果未知防重复建项目")
    assert.ok(String(r.hint).includes("不要直接重提") || String(r.error).includes("形状"))
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-B2 remix：成功信封缺 app_id → ok:false + ambiguous", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([[/\/vc\/api\/apps\/app-1\/remix$/u, () => jr({ code: 0, data: {} })]])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_action.execute({ appId: "app-1", action: "remix", name: "n" }, {})
    assert.equal(r.ok, false)
    assert.equal(r.ambiguous, true)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-B3 app_create：嵌套 data.app / 顶层 app 有效 id 正常解包成功（解包回归）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    for (const payload of [{ code: 0, app: { app_id: "app-new1", name: "n" } }, { code: 0, data: { app: { app_id: "app-new1", name: "n" } } }]) {
      const f = routes([[/\/vc\/api\/apps$/u, (u, i) => i?.method === "POST" ? jr(payload) : jr({ code: 0, apps: [] })]])
      const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_create.execute({ name: "t" }, {})
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200))
      assert.equal(r.app?.appId, "app-new1")
    }
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-C 预算钳制
// 修前 HEAD 探针：budgetMs=2000 时 account 墙钟 4001ms、api_key status 4004ms（30s/15s 默认穿透预算）。
test("R15-C1 account：四腿超时按 ctx.budgetMs 钳制（budgetMs=2000 → 墙钟 ≈2s 而非 4s+）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([[/\/vc\/api\//u, hangFetch()]])
    const t0 = Date.now()
    const r = await toolsFor(dir, f, { budgetMs: 2000 }).account.execute({}, {})
    const wall = Date.now() - t0
    assert.ok(wall < 3200, `墙钟必须被钳到 ~2s：实测 ${wall}ms`)
    assert.ok(wall >= 1500, `不应提前短路：实测 ${wall}ms`)
    assert.equal(r.ok, true) // 四腿超时 → degraded，但非鉴权失败
    assert.equal(r.site?.degraded, true)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-C2 api_key status：超时按 ctx.budgetMs 钳制（budgetMs=2000 → 墙钟 ≈2s）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([[/\/uc\/apiKey\/get$/u, hangFetch()]])
    const t0 = Date.now()
    const r = await toolsFor(dir, f, { budgetMs: 2000 }).api_key.execute({ action: "status" }, {})
    const wall = Date.now() - t0
    assert.ok(wall < 3200, `墙钟必须被钳到 ~2s：实测 ${wall}ms`)
    assert.equal(r.ok, false)
    assert.equal(r.reason, "timeout")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-D/E 多腿 auth 口径
// 修前 HEAD 探针：stats profile 腿 412 → ok:true degraded、refreshCalled:false；
// activities 作品流腿 412 → ok:true degraded、refreshCalled:false（account 四腿任一 auth 即 fail 的口径未对齐）。
test("R15-D stats：creator-profile 腿 auth → ok:false reason:auth + authRejected（对齐 account 任一腿判据）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    let refreshed = false
    const f = routes([
      [/\/vc\/api\/stats\/revenue$/u, () => jr({ code: 0, revenue: 1 })],
      [/\/vc\/api\/me\/creator-profile$/u, () => jr({ code: 412, msg: "TOKEN_INVALID" })],
    ])
    const tools = toolsFor(dir, f, { budgetMs: 45000, refreshWebToken: async () => { refreshed = true; return { ok: false, error: "no" } } })
    const r = await tools.stats.execute({}, {})
    assert.equal(r.ok, false, `profile 腿 auth 不得 ok:true：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.reason, "auth")
    assert.equal(r.authRejected, true)
    assert.equal(refreshed, true, "包装层必须尝试刷新")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-E activities：作品流腿 auth → ok:false reason:auth（公告/横幅正常也不掩盖）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    let refreshed = false
    const f = routes([
      [/\/vc\/api\/announcements\/active$/u, () => jr({ code: 0, announcement: { id: "a1", title: "t" } })],
      [/\/vc\/api\/announcements\/surface$/u, () => jr({ code: 0, feed: [], banner: null })],
      [/\/vc\/api\/gallery$/u, () => jr({ code: 412, msg: "TOKEN_INVALID" })],
    ])
    const tools = toolsFor(dir, f, { budgetMs: 45000, refreshWebToken: async () => { refreshed = true; return { ok: false, error: "no" } } })
    const r = await tools.activities.execute({}, {})
    assert.equal(r.ok, false, `作品流 auth 不得 ok:true degraded：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.reason, "auth")
    assert.equal(refreshed, true)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-G 形状漂移静默空集
// 修前 HEAD 探针：providers:{} / apps:{}（对象非数组）→ ok:true total:0 无 degraded（只判 undefined）。
test("R15-G 读取器集合非数组（对象/键缺失）一律标 degraded，不得静默空表", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const cases = [
      ["code_models", /\/vc\/api\/llm-providers$/u, { code: 0, providers: { a: 1 } }, {}],
      ["code_models", /\/vc\/api\/llm-providers$/u, { code: 0 }, {}],
      ["apps", /\/vc\/api\/apps$/u, { code: 0, apps: { a: 1 } }, {}],
      ["apps", /\/vc\/api\/apps$/u, { code: 0 }, {}],
      ["favorites", /\/vc\/api\/gallery\/favorites$/u, { code: 0, items: { a: 1 } }, { action: "list" }],
      ["comments", /\/vc\/api\/gallery\/app-1\/comments$/u, { code: 0, items: { a: 1 } }, { appId: "app-1", action: "list" }],
    ]
    for (const [name, re, payload, args] of cases) {
      const f = routes([[re, (u, i) => (name === "apps" && i?.method !== "GET") ? jr({ code: 0 }) : jr(payload)]])
      const r = await toolsFor(dir, f, { budgetMs: 45000 })[name].execute(args, {})
      assert.equal(r.ok, true, `${name} 形状漂移仍应 ok:true（读到的是漂移不是失败）`)
      assert.equal(r.degraded, true, `${name} 非数组集合必须标 degraded：${JSON.stringify(r).slice(0, 160)}`)
    }
    // 真数组空集不得误标 degraded（0 就是 0）
    const f2 = routes([[/\/vc\/api\/apps$/u, (u, i) => i?.method === "GET" ? jr({ code: 0, apps: [] }) : jr({ code: 0 })]])
    const r2 = await toolsFor(dir, f2, { budgetMs: 45000 }).apps.execute({}, {})
    assert.equal(r2.ok, true)
    assert.ok(!r2.degraded, "真实空数组不得标 degraded")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-H delete 兜底探针预算
// 修前 HEAD：Math.max(1_000, …) 地板在剩余预算 <1s/为负时仍花 1s 打探针（穿透 ctx.budgetMs）。
test("R15-H delete：剩余预算 <1s 跳过 deletion-status 探针，保留 ambiguous 不穿透预算", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-1$/u, (u, i) => i?.method === "DELETE" ? jr({ msg: "gateway timeout" }, 504) : jr({ code: 0, apps: [] })],
      [/\/vc\/api\/apps\/app-1\/deletion-status$/u, () => jr({ code: 0, state: "deleted" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 900 }).app_action.execute({ appId: "app-1", action: "delete", confirm: true }, {})
    assert.equal(r.ok, false)
    assert.equal(r.ambiguous, true, "删除结果未知必须保留")
    assert.ok(typeof r.deletionProbeSkipped === "string", "必须明示探针被跳过")
    assert.ok(!f.calls.some((c) => c.u.includes("deletion-status")), "预算不足不得再打探针")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15-H 回归：预算充足时 delete 504 仍走 deletion-status 兜底（DONE 证实 / BUSY 不重提）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-2$/u, (u, i) => i?.method === "DELETE" ? jr({ msg: "gateway timeout" }, 504) : jr({ code: 0, apps: [] })],
      [/\/vc\/api\/apps\/app-2\/deletion-status$/u, () => jr({ code: 0, state: "deleted", job_id: "j2" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_action.execute({ appId: "app-2", action: "delete", confirm: true }, {})
    assert.equal(r.ok, true)
    assert.equal(r.verified, true)
    assert.equal(r.deletionState, "deleted")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R15-I needConfirm 机器可读标记
// 修前 HEAD 探针：comments post / delete 的 confirm 门缺 needConfirm:true（api_key reset /
// capabilities set / rollback 都有）——模型无法用统一字段识别「需确认」。
test("R15-I confirm 门统一带 needConfirm:true（comments post / app delete）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/gallery\/app-1\/comments$/u, () => jr({ code: 0, items: [] })],
      [/\/vc\/api\/apps\/app-1$/u, () => jr({ code: 0, apps: [] })],
    ])
    const tools = toolsFor(dir, f, { budgetMs: 45000 })
    const c = await tools.comments.execute({ appId: "app-1", action: "post", content: "hi" }, {})
    assert.equal(c.ok, false)
    assert.equal(c.needConfirm, true, "comments post confirm 门必须带 needConfirm")
    const d = await tools.app_action.execute({ appId: "app-1", action: "delete" }, {})
    assert.equal(d.ok, false)
    assert.equal(d.needConfirm, true, "delete confirm 门必须带 needConfirm")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- 既有语义回归（修复不得破坏）
test("R15 回归：favorites add 200{code:412}（authRejected）仍触发刷新重跑；500 无标记不重跑（M7）", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    let refreshed = false, second = false
    const f = routes([[/\/vc\/api\/gallery\/favorites\/app-1$/u, () => { if (refreshed) { second = true; return jr({ code: 0 }) } return jr({ code: 412, msg: "TOKEN_INVALID" }) }]])
    const tools = toolsFor(dir, f, { budgetMs: 45000, refreshWebToken: async () => { refreshed = true; return { ok: true, token: fakeJwt() } } })
    const r = await tools.favorites.execute({ appId: "app-1", action: "add" }, {})
    assert.equal(r.ok, true)
    assert.equal(refreshed, true)
    assert.equal(second, true)
    // 500 无 authRejected：写工具绝不刷新重跑
    resetShared(); seed(dir)
    let refreshed2 = false
    const f2 = routes([[/\/vc\/api\/gallery\/favorites\/app-9$/u, () => jr({ msg: "server error" }, 500)]])
    const r2 = await toolsFor(dir, f2, { budgetMs: 45000, refreshWebToken: async () => { refreshed2 = true; return { ok: true, token: fakeJwt() } } }).favorites.execute({ appId: "app-9", action: "add" }, {})
    assert.equal(r2.ok, false)
    assert.equal(refreshed2, false, "非 authRejected 的写失败不得重跑")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R15 回归：generate submit 超时仍标 ambiguous（防重复扣费），200 无 taskId 仍 fail-closed", async () => {
  const dir = tempDir()
  try {
    resetShared()
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { type: "api", key: "rhk_synthetic_probe_key_0000000000", metadata: { userId: "r15u1" } } }))
    const f = routes([[/\/openapi\/v2\/rhart\/m$/u, hangFetch()]])
    const r = await toolsFor(dir, f, { budgetMs: 6000 }).generate.execute({ endpoint: "rhart/m", input: { prompt: "x" } }, {})
    assert.equal(r.ok, false)
    assert.equal(r.ambiguous, true)
    const f2 = routes([[/\/openapi\/v2\/r\/m$/u, () => jr({ code: 200, msg: "ok" })]])
    const r2 = await toolsFor(dir, f2, { budgetMs: 45000 }).generate.execute({ endpoint: "r/m", input: { prompt: "x" } }, {})
    assert.equal(r2.ok, false)
    assert.equal(r2.ambiguous, true)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})
