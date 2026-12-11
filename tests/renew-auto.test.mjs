import { strict as assert } from "node:assert"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { jwtExpiry } from "../src/auth.mjs"
import { ensureFreshWeb, serverRefresh, RENEW_AHEAD_MS } from "../src/renew.mjs"
import { readSession, writeSession } from "../src/session.mjs"

delete process.env.VIBEX_AUTH_STORE
delete process.env.VIBEX_SESSION_FILE

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const SIG = "c2lnU2lnbmF0dXJl"
const mkToken = (sub, ttlSec) =>
  `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + ttlSec })}.${SIG}`
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-renew-"))

const envelope = (a, r) =>
  JSON.stringify({ code: 0, msg: "success", data: { access_token: a, refresh_token: r, expire_in: 86400000, identify: "x" } })

// ---------------------------------------------------------------- serverRefresh

test("serverRefresh：Bearer 带 access → 解析 access_token/refresh_token/expiresAt", async () => {
  const access = mkToken("2130886569337647105", 86400)
  const refresh = mkToken("2130886569337647105", 172800)
  let called = 0
  const result = await serverRefresh("seed", {
    fetchImpl: async (url, init) => {
      called += 1
      assert.match(String(url), /\/uc\/token\/refresh$/u)
      assert.equal(init.headers.Authorization, "Bearer seed")
      return new Response(envelope(access, refresh), { status: 200 })
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.accessToken, access)
  assert.equal(result.refreshToken, refresh)
  assert.equal(result.expiresAt, jwtExpiry(access))
  assert.equal(called, 1)
})

test("serverRefresh：非鉴权失败（5xx）→ 自动换 vibex 域重试", async () => {
  const access = mkToken("42", 86400)
  const urls = []
  const result = await serverRefresh("seed", {
    fetchImpl: async (url) => {
      urls.push(String(url))
      return urls.length === 1
        ? new Response(JSON.stringify({ code: 500, msg: "MAINTENANCE" }), { status: 200 })
        : new Response(envelope(access, ""), { status: 200 })
    }
  })
  assert.equal(result.ok, true)
  assert.equal(result.accessToken, access)
  assert.equal(urls.length, 2)
  assert.match(urls[0], /^https:\/\/www\.runninghub\.cn\/uc\/token\/refresh$/u)
  assert.match(urls[1], /^https:\/\/vibex\.runninghub\.cn\/uc\/token\/refresh$/u)
})

// 两域共用同一鉴权层（实测：无 Authorization→403 TOKEN_MISSION，伪 Bearer→412 TOKEN_INVALID，换域结果一致），
// 明确鉴权拒绝再换域只是白打一次，必须立刻收口并保留首域证据。
test("serverRefresh：412 鉴权拒绝 → 不跨域重试，保留首域证据", async () => {
  const urls = []
  const result = await serverRefresh("seed", {
    fetchImpl: async (url) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
    }
  })
  assert.equal(result.ok, false)
  assert.equal(urls.length, 1, "鉴权拒绝不该跨域重试")
  assert.match(result.host, /^https:\/\/www\.runninghub\.cn\/uc$/u)
  assert.equal(result.json.msg, "TOKEN_INVALID")
})

test("serverRefresh：双域都失败 → ok:false 不抛", async () => {
  const result = await serverRefresh("seed", {
    fetchImpl: async () => new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
})

// ---------------------------------------------------------------- ensureFreshWeb

test("ensureFreshWeb：令牌新鲜（>30min）不打网络", async () => {
  let called = 0
  const token = mkToken("42", 3600)
  const out = await ensureFreshWeb(tempDir(), {
    webToken: token,
    fetchImpl: async () => {
      called += 1
      return new Response(envelope(mkToken("42", 86400), ""), { status: 200 })
    }
  })
  assert.equal(out, token)
  assert.equal(called, 0)
})

test("ensureFreshWeb：令牌将过期 → 服务端续期并写回分会话（保留 apiKey）", async () => {
  const dir = tempDir()
  const old = mkToken("42", 60)
  const fresh = mkToken("42", 86400)
  const refresh = mkToken("42", 172800)
  writeSession(dir, { webToken: old, apiKey: "fake-key-1234", refreshToken: mkToken("42", 100) }, "42")
  try {
    const out = await ensureFreshWeb(dir, {
      webToken: old,
      refreshToken: mkToken("42", 100),
      fp: "42",
      userId: "42",
      fetchImpl: async (_url, init) => {
        assert.match(init.headers.Authorization, /^Bearer /u)
        return new Response(envelope(fresh, refresh), { status: 200 })
      }
    })
    assert.equal(out, fresh)
    const saved = readSession(dir, "42")
    assert.equal(saved.webToken, fresh)
    assert.equal(saved.refreshToken, refresh)
    assert.equal(saved.apiKey, "fake-key-1234", "续期不能抹掉同会话里的 API Key")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ensureFreshWeb：sub 不符（B 的令牌）拒绝收养、不写盘", async () => {
  const dir = tempDir()
  const old = mkToken("42", 60)
  const other = mkToken("999", 86400)
  try {
    const out = await ensureFreshWeb(dir, {
      webToken: old,
      fp: "42",
      userId: "42",
      fetchImpl: async () => new Response(envelope(other, ""), { status: 200 })
    })
    assert.equal(out, old)
    assert.equal(readSession(dir, "42").webToken, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ensureFreshWeb：并发同账号只续一次（单飞）", async () => {
  const dir = tempDir()
  const old = mkToken("42", 60)
  const fresh = mkToken("42", 86400)
  let calls = 0
  let release
  const gate = new Promise((r) => (release = r))
  try {
    const fetchImpl = async () => {
      calls += 1
      await gate
      return new Response(envelope(fresh, ""), { status: 200 })
    }
    const a = ensureFreshWeb(dir, { webToken: old, fp: "42", userId: "42", fetchImpl })
    const b = ensureFreshWeb(dir, { webToken: old, fp: "42", userId: "42", fetchImpl })
    release()
    assert.equal(await a, fresh)
    assert.equal(await b, fresh)
    assert.equal(calls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("常量：续期提前量与保活间隔合理（<24h 令牌寿命，>0）", () => {
  assert.ok(RENEW_AHEAD_MS > 0 && RENEW_AHEAD_MS < 24 * 3600 * 1000)
})
