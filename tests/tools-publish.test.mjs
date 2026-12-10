// publish 工具回归：静态数据 TTL 缓存（globalThis 共享）、slugCheck 并行、预算降级、超时如实 timed_out。
// 全部离线 stub fetch。
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildTools } from "../src/tools.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function webStore(sub = "7") {
  const dir = mkdtempSync(join(tmpdir(), "vibex-publish-"))
  const token = jwt(sub)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}
function clearPublishStatics() {
  globalThis.__magpieVibexPublishStatics?.clear()
}
function route(u) {
  if (u.includes("public-publish-policy")) return json({ limit: 10 })
  if (u.includes("publish-url-capabilities")) return json({ modes: ["slug"] })
  if (u.includes("publish/readiness")) return json({ ready: true, blockers: [] })
  if (u.includes("slug-suggest")) return json({ slug: "my-app" })
  if (u.includes("slug-check")) return json({ available: true })
  return json({})
}

test("publish：policy/urlCapability TTL 缓存，重复调用不再重拉静态数据", async () => {
  clearPublishStatics()
  const dir = webStore()
  const staticCalls = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("public-publish-policy") || u.includes("publish-url-capabilities")) staticCalls.push(u)
        return route(u)
      }
    })
    const first = await tools.publish.execute({})
    const second = await tools.publish.execute({})
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    assert.deepEqual(first.policy, { limit: 10 })
    assert.deepEqual(second.policy, { limit: 10 })
    assert.equal(staticCalls.length, 2, "静态数据只拉一轮（policy+url 各一次）")
    assert.ok(globalThis.__magpieVibexPublishStatics instanceof Map, "静态缓存必须挂 globalThis")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})

test("publish：slugCheck 与 readiness/slugSuggest 并行（串行实现会卡死门禁而失败）", async () => {
  clearPublishStatics()
  const dir = webStore()
  const seen = new Set()
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        const kind = u.includes("publish/readiness") ? "readiness" : u.includes("slug-suggest") ? "suggest" : u.includes("slug-check") ? "check" : null
        if (kind) {
          seen.add(kind)
          if (seen.size === 3) release()
          // 三个请求都到齐才放行；串行实现等不到第三个，1.5s 后按失败返回
          await Promise.race([gate, new Promise((resolve) => setTimeout(resolve, 1500))])
          if (seen.size < 3) return json({ error: "serial deadlock" }, 500)
        }
        return route(u)
      }
    })
    const out = await tools.publish.execute({ appId: "app-x", slug: "my-slug" })
    assert.equal(seen.size, 3, "readiness/suggest/slugCheck 必须同轮并行发出")
    assert.equal(out.ok, true)
    assert.equal(out.readiness.ready, true)
    assert.equal(out.slugCheck.available, true)
    assert.equal(out.slugSuggestion.slug, "my-app")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})

test("publish：按剩余预算降级——静态轮耗光预算时不发第二轮，ok:false + timed_out", async () => {
  clearPublishStatics()
  const dir = webStore()
  const urls = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        urls.push(u)
        if (u.includes("public-publish-policy") || u.includes("publish-url-capabilities")) {
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
        return route(u)
      }
    })
    const out = await tools.publish.execute({ appId: "app-x", slug: "s" }, { budgetMs: 120 })
    assert.equal(out.ok, false)
    assert.equal(out.timed_out, true)
    assert.deepEqual(out.policy, { limit: 10 }, "已拿到的静态数据随失败一起返回")
    assert.ok(!urls.some((u) => u.includes("readiness") || u.includes("slug-")), "预算耗尽不许再发就绪度/slug 请求")
    assert.match(out.error, /预算/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})

test("publish：readiness 超时不再 ok:true 内嵌 error，改 ok:false + timed_out + 部分数据", async () => {
  clearPublishStatics()
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const u = String(url)
        if (u.includes("publish/readiness")) {
          const error = new Error("readiness timed out")
          error.name = "AbortError"
          throw error
        }
        return route(u)
      }
    })
    const out = await tools.publish.execute({ appId: "app-x" })
    assert.equal(out.ok, false)
    assert.equal(out.timed_out, true)
    assert.deepEqual(out.policy, { limit: 10 })
    assert.equal(out.slugSuggestion.slug, "my-app")
    assert.match(out.error, /超时/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearPublishStatics()
  }
})
