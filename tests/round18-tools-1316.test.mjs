// magpie-vibex 第16轮「站点客户端与工具面」审计回归（全离线合成夹具，零真实网络、零真实凭据）。
// 覆盖本轮修复的 3 处真实缺陷：
//   R16-1 galleryItems 共享腿 auth 失败丢 authRejected → activities 作品流腿 auth 无法透传 authRejected（契约4）
//   R16-2 galleryItems 自备令牌重发腿 auth 失败丢 authRejected（契约4，跨账号共享 auth 场景）
//   R16-3 app_detail checkpoints / app_source entries 非数组对象形状静默空表、漏标 degraded（契约7）
// 每条均遵循「修前红 / 修后绿」：夹具按源码真实形状构造，断言指向本轮修复的具体行为。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildTools, clearGalleryCache } from "../src/tools.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (sub = "r16u1") => `${b64u({ alg: "HS256" })}.${b64u({ sub, epoch: 1, exp: Math.floor(Date.now() / 1000) + 86400 })}.synthetic-signature`
const WEB = fakeJwt()
const jr = (p, s = 200, h) => new Response(JSON.stringify(p), { status: s, headers: h ?? { "content-type": "application/json" } })
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r18-"))

function seed(dir, token = WEB) {
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({
    vibex: { type: "api", key: token, metadata: { userId: "r16u1", chatReady: true } }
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

// ---------------------------------------------------------------- R16-1 activities 作品流腿 auth 透传 authRejected
// 修前：galleryItems 共享腿 line 105 重建对象丢 authRejected → activities fail(loaded) 无 authRejected
// （R15-E 只断言 reason:auth，契约4 要求 reason:auth + authRejected）。修后：authRejected:true。
test("R16-1 activities：gallery 共享腿 auth → ok:false reason:auth + authRejected", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/announcements\/active$/u, () => jr({ code: 0, announcement: { id: "a1", title: "t" } })],
      [/\/vc\/api\/announcements\/surface$/u, () => jr({ code: 0, feed: [], banner: null })],
      [/\/vc\/api\/gallery$/u, () => jr({ code: 412, msg: "TOKEN_INVALID" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).activities.execute({}, {})
    assert.equal(r.ok, false)
    assert.equal(r.reason, "auth")
    assert.equal(r.authRejected, true, `作品流腿 auth 必须带 authRejected：${JSON.stringify(r).slice(0, 200)}`)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R16-2 galleryItems 自备令牌重发腿 auth 透传 authRejected
// 修前：own 重发分支 line 134 重建对象丢 authRejected；跨账号共享 auth 场景仍缺标记（契约4）。
// 构造：预置 inflight 由别的令牌创建、返回 auth，加入方令牌不同 → 走 own 分支，自备令牌重发也 412。
test("R16-2 activities：跨账号共享 auth 时自备令牌重发腿也带 authRejected", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const cache = globalThis.__magpieVibexGalleryCache
    cache.inflightOwner = "OTHER_TOKEN"
    cache.inflight = Promise.resolve({ ok: false, reason: "auth", error: "other token rejected", status: 412 })
    const f = routes([
      [/\/vc\/api\/announcements\/active$/u, () => jr({ code: 0, announcement: { id: "a1", title: "t" } })],
      [/\/vc\/api\/announcements\/surface$/u, () => jr({ code: 0, feed: [], banner: null })],
      [/\/vc\/api\/gallery$/u, () => jr({ code: 412, msg: "TOKEN_INVALID" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).activities.execute({}, {})
    assert.equal(r.ok, false)
    assert.equal(r.reason, "auth")
    assert.equal(r.authRejected, true, `自备令牌重发腿 auth 也必须带 authRejected：${JSON.stringify(r).slice(0, 200)}`)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R16-3a app_detail checkpoints 非数组形状
// 修前：checkpoints.ok 但 data.checkpoints 是对象 → 静默 [], checkpointTotal:0，无 degraded/errors（R15-G 漏此读取器）。
test("R16-3a app_detail：checkpoints 对象形状 → degraded + errors，不得静默空表", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-1\/capabilities$/u, () => jr({ code: 0, required: [], optional: [] })],
      [/\/vc\/api\/apps\/app-1\/checkpoints$/u, () => jr({ code: 0, checkpoints: { bad: "shape" } })],
      [/\/vc\/api\/apps\/app-1$/u, () => jr({ code: 0, app_id: "app-1", name: "n" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_detail.execute({ appId: "app-1" }, {})
    assert.equal(r.ok, true)
    assert.equal(r.degraded, true, `checkpoints 非数组必须标 degraded：${JSON.stringify(r).slice(0, 200)}`)
    assert.ok(Array.isArray(r.errors) && r.errors.some((e) => String(e).includes("检查点")),
      `errors 必须含 checkpoints 形状说明：${JSON.stringify(r.errors)}`)
    assert.equal(r.checkpointTotal, 0)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// 真数组空集不得误标 degraded（契约7 反向保护）
test("R16-3b app_detail：checkpoints 真实空数组不误标 degraded", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-1\/capabilities$/u, () => jr({ code: 0, required: [], optional: [] })],
      [/\/vc\/api\/apps\/app-1\/checkpoints$/u, () => jr({ code: 0, checkpoints: [] })],
      [/\/vc\/api\/apps\/app-1$/u, () => jr({ code: 0, app_id: "app-1", name: "n" })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_detail.execute({ appId: "app-1" }, {})
    assert.equal(r.ok, true)
    assert.ok(!r.degraded, "真实空数组不得标 degraded")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- R16-3c app_source entries 非数组形状
// 修前：只判 ===undefined；entries:{} 被当空表且无 degraded（R15-G 漏此读取器）。
test("R16-3c app_source：entries 对象形状 → degraded，不得静默空表", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-1\/source\/tree$/u, () => jr({ code: 0, entries: { bad: "shape" }, roots: ["/"] })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_source.execute({ appId: "app-1" }, {})
    assert.equal(r.ok, true)
    assert.equal(r.degraded, true, `entries 非数组必须标 degraded：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.files.length, 0)
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})

test("R16-3d app_source：entries 真实空数组不误标 degraded", async () => {
  const dir = tempDir()
  try {
    resetShared(); seed(dir)
    const f = routes([
      [/\/vc\/api\/apps\/app-1\/source\/tree$/u, () => jr({ code: 0, entries: [], roots: ["/"] })],
    ])
    const r = await toolsFor(dir, f, { budgetMs: 45000 }).app_source.execute({ appId: "app-1" }, {})
    assert.equal(r.ok, true)
    assert.ok(!r.degraded, "entries 真实空数组不得标 degraded")
  } finally { resetShared(); rmSync(dir, { recursive: true, force: true }) }
})
