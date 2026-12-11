// 缓存与并发回归：gallery inflight 跨调用方 signal 隔离；gallery/json-cache 挂 globalThis 跨模块实例共享。
// 全部离线 stub fetch。
import { strict as assert } from "node:assert"
import { mkdtempSync, statSync, writeFileSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildTools, clearGalleryCache } from "../src/tools.mjs"
import { readJsonCached, invalidateJsonCache } from "../src/json-cache.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function webStore(sub = "7") {
  const dir = mkdtempSync(join(tmpdir(), "vibex-cache-"))
  const token = jwt(sub)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}

test("gallery inflight：共享 fetch 只用内部超时 signal；A 取消不连带 B", async () => {
  clearGalleryCache()
  const dir = webStore()
  let calls = 0
  let sharedSignalAborted = null
  try {
    const fetchImpl = async (url, init = {}) => {
      calls += 1
      await new Promise((resolve) => setTimeout(resolve, 60))
      // 共享 fetch 携带的 signal 在完成时必须仍未 abort（A 的取消不许传染）
      sharedSignalAborted = init.signal?.aborted === true
      return json({ items: [{ app_id: "a", title: "作品", gallery_category: "games" }] })
    }
    const toolsA = buildTools({ directory: dir, fetchImpl })
    const toolsB = buildTools({ directory: dir, fetchImpl })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)
    const pendingA = toolsA.gallery.execute({}, { abort: controller.signal })
    const pendingB = toolsB.gallery.execute({})
    const [a, b] = await Promise.all([pendingA, pendingB])
    assert.equal(a.ok, false, "被取消的调用方如实返回失败")
    assert.equal(a.reason, "cancelled")
    assert.equal(b.ok, true, "另一个调用方不受 A 取消影响")
    assert.equal(b.items.length, 1)
    assert.equal(calls, 1, "共享 inflight 只发一次请求")
    assert.equal(sharedSignalAborted, false, "共享 fetch 不许携带调用方 signal")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearGalleryCache()
  }
})

test("gallery 缓存挂 globalThis：第二个模块实例直接命中缓存，不再拉 4.7MB", async () => {
  clearGalleryCache()
  const dir = webStore()
  let callsA = 0
  let callsB = 0
  try {
    const toolsA = buildTools({
      directory: dir,
      fetchImpl: async () => {
        callsA += 1
        return json({ items: [{ app_id: "a", title: "作品" }] })
      }
    })
    const first = await toolsA.gallery.execute({})
    assert.equal(first.ok, true)
    assert.equal(callsA, 1)
    assert.ok(globalThis.__magpieVibexGalleryCache, "gallery 缓存必须挂 globalThis")
    // 用查询串强制再加载一份模块实例（模拟网关+GUI 双份加载）
    const dup = await import("../src/tools.mjs?dup=gallery-cache-test")
    const toolsB = dup.buildTools({
      directory: dir,
      fetchImpl: async () => {
        callsB += 1
        return json({ items: [] })
      }
    })
    const second = await toolsB.gallery.execute({})
    assert.equal(second.ok, true)
    assert.equal(second.cached, true)
    assert.equal(callsB, 0, "第二份模块实例必须共享同一份缓存")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    clearGalleryCache()
  }
})

test("json-cache 挂 globalThis：两个模块实例共享同一份读缓存（invalidate 互通）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-jsoncache-"))
  const file = join(dir, "data.json")
  const fixedTime = 1_700_000_000
  try {
    writeFileSync(file, '{"v":1}')
    utimesSync(file, fixedTime, fixedTime)
    const a = readJsonCached(file)
    assert.deepEqual(a, { v: 1 })
    assert.ok(globalThis.__magpieVibexJsonCache instanceof Map, "json-cache 必须挂 globalThis")
    // 1.3.2 说明：命中判定已加 ctimeMs/ino 并把 TTL 收到 2s，但「同一毫秒内的等长覆盖」在
    // 任何 stat-only 方案下都发现不了（NTFS 的 mtime/ctime 粒度就是 1ms）。这里不再断言那个
    // 不可能保证的行为，只验证本条测试真正要验的东西：两个模块实例共用同一张表。
    const dup = await import("../src/json-cache.mjs?dup=json-cache-test")
    // 改内容但保持 size+mtime 不变（同毫秒等长覆盖），只为下面 invalidate 后能验证「确实重读了盘」
    writeFileSync(file, '{"v":2}')
    utimesSync(file, fixedTime, fixedTime)
    // 共享性用「手动塞一条与磁盘不符的缓存条目」直接验证：能读到它即证明两个实例用同一张表
    const stat = statSync(file)
    globalThis.__magpieVibexJsonCache.set(file, {
      data: { shared: true },
      found: true,
      at: Date.now(),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino
    })
    assert.deepEqual(dup.readJsonCached(file), { shared: true }, "第二实例应命中第一实例写入的共享缓存")
    dup.invalidateJsonCache(file)
    assert.deepEqual(readJsonCached(file), { v: 2 }, "第二实例 invalidate 后第一实例必须重读")
    invalidateJsonCache(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
