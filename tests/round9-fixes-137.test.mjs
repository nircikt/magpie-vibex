// 1.3.7 全面自检修复回归（全部离线 stub fetch / 合成令牌，零真实网络）。
// 覆盖：verifyWebToken 200+412 信封；裸 403 / JSON-WAF 403 不误判 auth；429 Retry-After 透传；
// rh-key reason 不再自相矛盾（ok:false reason:"ok"）；serverRefresh 一次性 seed 首域失败即返；
// ensureFreshWeb failInfo / 同秒等 exp 收养；store 纯 apiKey 不钉指纹；usage 部分源失败明示；
// tools apps offset/matched、app_detail checkpointTotal、generate 502 ambiguous；codingChat 预算耗尽不开连接。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { verifyWebToken } from "../src/auth.mjs"
import { createVibexClient } from "../src/vibex.mjs"
import { apiKeyStatus, createConsumerKey } from "../src/rh-key.mjs"
import { serverRefresh, ensureFreshWeb } from "../src/renew.mjs"
import { accountSession } from "../src/store.mjs"
import { writeSession, readSession, listSessionFingerprints } from "../src/session.mjs"
import { usageHook } from "../src/usage.mjs"
import { buildTools } from "../src/tools.mjs"
import { codingChat } from "../src/ws-bridge.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
// 合成夹具：签名刻意短，且行内含 synthetic 标记（check.mjs 的 HEX32/真令牌扫描放行）。
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const PAST = Math.floor(Date.now() / 1000) - 100000
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })
const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix))

// ---- verifyWebToken：HTTP 200 但业务信封 412（epoch 轮换）必须判 auth，不能假成功 ----
test("verifyWebToken：200+412 TOKEN_INVALID 信封判 auth（P1）", async () => {
  const jwt = fakeJwt({ sub: "1", exp: FUTURE })
  const result = await verifyWebToken(jwt, {
    fetchImpl: async () => jsonRes({ code: 412, msg: "TOKEN_INVALID" }, 200)
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
})

// ---- vibex 客户端：裸 403（WAF/限流，HTML）不是鉴权拒绝 ----
test("vibex.call：裸 403 HTML 不判 auth、不带 authRejected", async () => {
  const client = createVibexClient({
    token: "fake-token",
    fetchImpl: async () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } })
  })
  const result = await client.call("/me/wallet-balance")
  assert.equal(result.ok, false)
  assert.notEqual(result.reason, "auth")
  assert.notEqual(result.authRejected, true)
})

test("vibex.call：JSON 形 WAF 403（无鉴权信封）不判 auth", async () => {
  const client = createVibexClient({
    token: "fake-token",
    fetchImpl: async () => jsonRes({ error: "throttled" }, 403)
  })
  const result = await client.call("/me/wallet-balance")
  assert.equal(result.ok, false)
  assert.notEqual(result.reason, "auth")
  assert.notEqual(result.authRejected, true)
})

test("vibex.call：带鉴权信封的 403 仍判 auth + authRejected", async () => {
  const client = createVibexClient({
    token: "fake-token",
    fetchImpl: async () => jsonRes({ code: 403, msg: "TOKEN_MISSION" }, 403)
  })
  const result = await client.call("/me/wallet-balance")
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
  assert.equal(result.authRejected, true)
})

test("vibex.call：429 透传 Retry-After", async () => {
  const client = createVibexClient({
    token: "fake-token",
    fetchImpl: async () => jsonRes({ code: 429, msg: "rate limited" }, 429, { "retry-after": "30" })
  })
  const result = await client.call("/me/wallet-balance")
  assert.equal(result.ok, false)
  assert.equal(result.retryAfter, "30")
})

// ---- rh-key：裸 403 不判 auth；200 业务失败 reason 不再是矛盾的 "ok" ----
test("apiKeyStatus：裸 403 HTML 不判 auth", async () => {
  const result = await apiKeyStatus("fake-token", {
    fetchImpl: async () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } })
  })
  assert.equal(result.ok, false)
  assert.notEqual(result.reason, "auth")
})

test("createConsumerKey：HTTP 200 业务码 500 → reason:http（不是 ok:false reason:ok）", async () => {
  const result = await createConsumerKey("fake-token", {
    fetchImpl: async () => jsonRes({ code: 500, msg: "server error" }, 200)
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "http")
})

// ---- serverRefresh：一次性 refresh_token 首域非鉴权失败即返（不打第二域白烧 seed） ----
test("serverRefresh：oneTime 首域 500 即返，只打一次、reason 非 auth", async () => {
  let calls = 0
  const result = await serverRefresh("refresh-seed", {
    oneTime: true,
    fetchImpl: async () => { calls += 1; return jsonRes({ code: 500, msg: "boom" }, 500) }
  })
  assert.equal(result.ok, false)
  assert.equal(calls, 1)
  assert.notEqual(result.reason, "auth")
})

test("serverRefresh：oneTime 首域 code:0 缺 access_token → reason:shape，只打一次", async () => {
  let calls = 0
  const result = await serverRefresh("refresh-seed", {
    oneTime: true,
    fetchImpl: async () => { calls += 1; return jsonRes({ code: 0, data: {} }, 200) }
  })
  assert.equal(result.ok, false)
  assert.equal(calls, 1)
  assert.equal(result.reason, "shape")
})

test("serverRefresh：access seed（oneTime=false）500 仍走双域兜底", async () => {
  let calls = 0
  const result = await serverRefresh("access-seed", {
    oneTime: false,
    fetchImpl: async () => { calls += 1; return jsonRes({ code: 500, msg: "boom" }, 500) }
  })
  assert.equal(result.ok, false)
  assert.equal(calls, 2)
})

// ---- ensureFreshWeb：failInfo 区分终局；同秒等 exp 的新轮换仍收养 ----
test("ensureFreshWeb：access 已死且无 refresh → failInfo.reason=auth（终局）", async () => {
  const dir = tempDir("vibex-r9-failinfo-")
  try {
    const dead = fakeJwt({ sub: "1", exp: PAST })
    const failInfo = {}
    const out = await ensureFreshWeb(dir, { webToken: dead, fp: "1", userId: "1", force: true, failInfo, fetchImpl: async () => jsonRes({ code: 0 }) })
    assert.equal(out, dead)
    assert.equal(failInfo.reason, "auth")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ensureFreshWeb：同秒等 exp 的不同新令牌仍被收养（旧 <= 会拒收断链）", async () => {
  const dir = tempDir("vibex-r9-eqexp-")
  try {
    const current = fakeJwt({ sub: "7", exp: FUTURE })
    const rotated = fakeJwt({ sub: "7", exp: FUTURE, nonce: "rotated" })
    const out = await ensureFreshWeb(dir, {
      webToken: current,
      refreshToken: "refresh-seed",
      fp: "7",
      userId: "7",
      force: true,
      fetchImpl: async () => jsonRes({ code: 0, data: { access_token: rotated, refresh_token: "r2", expire_in: 86400 } })
    })
    assert.equal(out, rotated)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- store：纯 apiKey 认领（候选无 webToken）不钉指纹、不迁文件（防两步串号后门） ----
test("accountSession：纯 apiKey 共享会话只借用内容，不改指纹/不迁移", () => {
  const dir = tempDir("vibex-r9-store-")
  try {
    writeSession(dir, { apiKey: "shared-synthetic-key", userId: "B" }, "B")
    const result = accountSession(dir, { apiKey: "shared-synthetic-key", userId: "A" })
    assert.equal(result.fingerprint, "A")
    assert.equal(result.session.apiKey, "shared-synthetic-key")
    // B 的文件仍在原处，A 名下没有新建文件（未迁移）
    assert.ok(listSessionFingerprints(dir).includes("B"))
    assert.equal(readSession(dir, "A").apiKey, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- usage：部分源失败明示「没取到」而非静默缺窗 ----
test("usageHook：积分源失败、Lite 正常 → 明示积分没取到（不静默）", async () => {
  const dir = tempDir("vibex-r9-usage-")
  try {
    const token = fakeJwt({ sub: "u-partial", exp: FUTURE })
    const hook = usageHook({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("lite-usage")) return jsonRes({ code: 0, data: { tokens_weighted: 100, daily_token_limit_weighted: 1000 } })
        if (u.includes("point/summary")) return jsonRes({ code: 500, msg: "boom" }, 500)
        return jsonRes({ code: 0, data: {} })
      }
    })
    const value = await hook(async () => ({ metadata: { vibexToken: token, userId: "u-partial" } }))
    assert.ok(Array.isArray(value.windows) && value.windows.length >= 1)
    assert.match(value.error, /积分本次没取到/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- tools：apps offset/matched；app_detail checkpointTotal；generate 502 ambiguous ----
function webStore(sub, key) {
  const dir = tempDir("vibex-r9-tools-")
  const token = key || fakeJwt({ sub, exp: FUTURE })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}

test("apps：带 query 回 matched，offset 翻页 + hasMore", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => jsonRes({ apps: [
        { app_id: "app-1", name: "alpha", status_cached: "running" },
        { app_id: "app-2", name: "beta" }
      ] })
    })
    const filtered = await tools.apps.execute({ query: "alpha", limit: 1 })
    assert.equal(filtered.total, 2)
    assert.equal(filtered.matched, 1)
    assert.equal(filtered.apps.length, 1)
    const page2 = await tools.apps.execute({ limit: 1, offset: 1 })
    assert.equal(page2.apps[0].id, "app-2")
    assert.equal(page2.hasMore, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_detail：检查点只回前 20 条但带 checkpointTotal 总数", async () => {
  const dir = webStore("7")
  try {
    const checkpoints = Array.from({ length: 25 }, (_, i) => ({ commit: `c${i}`, turn: i, subject: `s${i}` }))
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("/checkpoints")) return jsonRes({ checkpoints })
        if (u.includes("/capabilities")) return jsonRes({ required: [], optional: [] })
        return jsonRes({ app_id: "app-1", name: "demo" })
      }
    })
    const out = await tools.app_detail.execute({ appId: "app-1" })
    assert.equal(out.ok, true)
    assert.equal(out.checkpoints.length, 20)
    assert.equal(out.checkpointTotal, 25)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate submit：502 经代理 → ambiguous（上游可能已建任务扣费）", async () => {
  const dir = webStore("7", "rh-synthetic-key")
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => jsonRes({ code: 502, msg: "bad gateway" }, 502)
    })
    const out = await tools.generate.execute({ action: "submit", endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(out.ok, false)
    assert.equal(out.ambiguous, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- codingChat：总预算耗尽不开连接（callTimeout 地板不再白开热池连接） ----
test("codingChat：budgetMs 耗尽 → 不开 WS 连接、如实失败", async () => {
  const instances = []
  class CountWS {
    constructor(url) { this.url = url; instances.push(this); this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0) }
    send() {}
    close() {}
  }
  const result = await codingChat({
    token: "fake.jwt.token",
    messages: [{ role: "user", content: "hi" }],
    meta: { app_id: "app-1", host_ip: "10.1.2.3", host_ports: { "80": 8080 } },
    timeoutMs: 1,
    WebSocketImpl: CountWS,
    fetchImpl: async () => jsonRes({ apps: [{ app_id: "app-1", host_ip: "10.1.2.3", host_ports: { "80": 8080 } }] })
  })
  assert.equal(result.ok, false)
  assert.equal(instances.length, 0)
})