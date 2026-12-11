// 第四轮全面自检修复回归（2026-12-11）：全部离线 stub fetch，零真实上游。
// 覆盖 P0 凭据泄漏 / P1 写盘假成功 / P1 publish 吞鉴权 / P2 favorites 默认写 / P2 generate 大结果 / P3 412 误判。
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildTools } from "../src/tools.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`
const REAL_KEY = "rh-" + "0123456789abcdef".repeat(2)
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function mkStore(entries, prefix = "vibex-r4-") {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify(entries))
  return dir
}
const webStore = (sub = "7") => {
  const token = jwt(sub)
  return mkStore({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } })
}
// 只登录了 RunningHub API Key（无网页令牌）——P0 泄漏的常见形态。
const apiKeyStore = (sub = "9") => mkStore({ vibex: { key: REAL_KEY, metadata: { userId: sub } } })
const clearPublishStatics = () => globalThis.__magpieVibexPublishStatics?.clear()

test("P0：未登录分支绝不把完整 API Key/网页令牌塞进返回体（14 个 clientFor 工具）", async () => {
  const dir = apiKeyStore()
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => json({ code: 0 }) })
    for (const name of ["gallery", "apps", "capabilities", "publish", "favorites", "stats"]) {
      const out = await tools[name].execute({})
      const serialized = JSON.stringify(out)
      assert.ok(!serialized.includes(REAL_KEY), `${name} 返回体不许含完整 API Key`)
      assert.ok(!serialized.includes('"apiKey"'), `${name} 返回体不许含 apiKey 字段`)
      assert.ok(!serialized.includes('"webToken"'), `${name} 返回体不许含 webToken 字段`)
      if (out.account) {
        assert.equal(out.account.apiKey, undefined)
        assert.equal(out.account.webToken, undefined)
        assert.equal(out.account.userId, "9", "白名单身份字段保留")
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P1：api_key create 写盘失败必须 ok:false（完整 key 只回一次，假成功即永久丢失）", async () => {
  const dir = webStore("7")
  // 把会话文件路径占成目录 → writeSession 的 rename 必然失败。
  mkdirSync(join(dir, "vibex-session-7.json"), { recursive: true })
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        if (String(url).includes("/apiKey/createConsumer")) return json({ code: 0, data: REAL_KEY })
        return json({ code: 0 })
      }
    })
    const out = await tools.api_key.execute({ action: "create" })
    assert.equal(out.ok, false, "写盘失败绝不能报 ok:true")
    assert.match(out.error, /写盘失败/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P1：api_key create 写盘成功照常 ok:true（对照）", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        if (String(url).includes("/apiKey/createConsumer")) return json({ code: 0, data: REAL_KEY })
        return json({ code: 0 })
      }
    })
    const out = await tools.api_key.execute({ action: "create" })
    assert.equal(out.ok, true)
    assert.equal(out.created, true)
    assert.ok(!JSON.stringify(out).includes(REAL_KEY), "成功也只露掩码")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P1：publish 静态数据鉴权失败 → ok:false + reason:auth（不再吞成 ok:true 永不刷新）", async () => {
  clearPublishStatics()
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("public-publish-policy") || u.includes("publish-url-capabilities")) return json({ code: 401, msg: "TOKEN_INVALID" }, 401)
        return json({})
      }
    })
    const out = await tools.publish.execute({})
    assert.equal(out.ok, false)
    assert.equal(out.reason, "auth")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})

test("P1：publish 就绪度鉴权失败 → ok:false + reason:auth + 已拿到的部分数据", async () => {
  clearPublishStatics()
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("public-publish-policy")) return json({ limit: 10 })
        if (u.includes("publish-url-capabilities")) return json({ modes: ["slug"] })
        if (u.includes("publish/readiness")) return json({ code: 401, msg: "TOKEN_INVALID" }, 401)
        if (u.includes("slug-suggest")) return json({ slug: "my-app" })
        return json({})
      }
    })
    const out = await tools.publish.execute({ appId: "app-x" })
    assert.equal(out.ok, false)
    assert.equal(out.reason, "auth")
    assert.deepEqual(out.policy, { limit: 10 }, "部分数据随失败返回")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})

test("P2：favorites 传 appId 不传 action 默认 list（不再静默触发 add 写）", async () => {
  const dir = webStore()
  const seen = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url, init = {}) => {
        seen.push({ url: String(url), method: init.method })
        return json({ items: [] })
      }
    })
    const out = await tools.favorites.execute({ appId: "app-x" })
    assert.equal(out.ok, true)
    assert.ok(!seen.some((s) => s.method === "PUT" || s.method === "DELETE"), "默认 list 绝不发写请求")
    assert.ok(seen.every((s) => s.method === "GET" || s.method === undefined))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P2：favorites 未知 action 显式报错（不再静默回落 list）", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => json({ items: [] }) })
    const out = await tools.favorites.execute({ action: "bogus" })
    assert.equal(out.ok, false)
    assert.match(out.error, /不支持的 action/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P2：generate query 大结果截断（base64/大数组不整块进上下文）", async () => {
  const dir = apiKeyStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        if (String(url).includes("/query")) return json({ status: "SUCCESS", results: "x".repeat(20_000) })
        return json({})
      }
    })
    const out = await tools.generate.execute({ action: "query", taskId: "123" })
    assert.equal(out.ok, true)
    assert.equal(out.results.truncated, true)
    assert.ok(out.results.size > 8_000)
    assert.ok(out.results.preview.length <= 8_000)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("P3：isAuthFailure 的 412 只认码前缀——app-412 不误触发刷新，412: 才触发", async () => {
  const dir = webStore()
  try {
    let callsA = 0
    const toolsA = buildTools({
      directory: dir,
      fetchImpl: async () => json({ msg: "app-412 missing" }, 500),
      refreshWebToken: async () => { callsA += 1; return { ok: false } }
    })
    await toolsA.apps.execute({})
    assert.equal(callsA, 0, "app-412 不是鉴权码，不许触发浏览器刷新")

    let callsB = 0
    const toolsB = buildTools({
      directory: dir,
      fetchImpl: async () => json({ msg: "412: session expired" }, 500),
      refreshWebToken: async () => { callsB += 1; return { ok: false } }
    })
    await toolsB.apps.execute({})
    assert.equal(callsB, 1, "412: 码前缀是鉴权失败，应触发一次刷新")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})