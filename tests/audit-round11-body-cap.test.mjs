// 1.3.20 回归：通用 HTTP 出口必须有响应体字节护栏。
//
// 旧版 src/http.mjs 的 reader 循环只有 `text += decode(...)`，没有累计字节上限：
//  - 上游/代理回 200 后狂灌 chunk，实测 15MB 在 1000ms 超时内仍返回 reason:"ok"；
//  - 1MB chunk / 1ms 会在超时前撞 V8 字符串上限，报 "Invalid string length"。
// 这里用注入 fetchImpl 把两条分支（流式 ReadableStream / 无 getReader 走 response.text()）
// 都钉住：超限必须 reason:"http"、status 413、oversized:true、text 为空，且底层 reader 被 cancel。
import test from "node:test"
import assert from "node:assert/strict"
import { request } from "../src/http.mjs"

const CHUNK = new Uint8Array(256 * 1024).fill(0x61)

function streamResponse({ chunks, status = 200, cancelTracker }) {
  let sent = 0
  const body = new ReadableStream({
    pull(controller) {
      if (sent >= chunks) {
        controller.close()
        return
      }
      sent += 1
      controller.enqueue(CHUNK)
    },
    cancel() {
      cancelTracker.canceled = true
    }
  })
  return new Response(body, { status, headers: { "content-type": "application/json" } })
}

test("R11-1 流式分支：超过 maxBytes 立即收口 413 并 cancel reader", async () => {
  const cancelTracker = { canceled: false }
  const fetchImpl = async () => streamResponse({ chunks: 200, cancelTracker })
  const result = await request({ url: "https://api.vibex.test/big", fetchImpl, timeoutMs: 5_000, maxBytes: 1024 * 1024 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "http")
  assert.equal(result.status, 413)
  assert.equal(result.oversized, true)
  assert.equal(result.text, "")
  assert.equal(result.json, null)
  assert.match(result.error, /1048576/)
  // 不给 reader 继续吃流量的机会
  assert.equal(cancelTracker.canceled, true)
})

test("R11-2 流式分支：未超限时行为不变（全量文本 + JSON 解析）", async () => {
  const payload = JSON.stringify({ code: 0, msg: "ok", data: { x: 1 } })
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload.slice(0, 5)))
      controller.enqueue(new TextEncoder().encode(payload.slice(5)))
      controller.close()
    }
  })
  const fetchImpl = async () => new Response(body, { status: 200 })
  const result = await request({ url: "https://api.vibex.test/small", fetchImpl, timeoutMs: 5_000 })
  assert.equal(result.ok, true)
  assert.equal(result.reason, "ok")
  assert.equal(result.text, payload)
  assert.deepEqual(result.json, { code: 0, msg: "ok", data: { x: 1 } })
})

test("R11-3 非流式分支（无 getReader）：response.text() 同样受上限保护", async () => {
  const huge = "a".repeat(3 * 1024 * 1024)
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    body: null,
    text: async () => huge
  })
  const result = await request({ url: "https://api.vibex.test/huge", fetchImpl, timeoutMs: 5_000 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "http")
  assert.equal(result.status, 413)
  assert.equal(result.oversized, true)
  assert.equal(result.text, "")
})

test("R11-4 默认上限 2MiB，且 0/负数/非数回落默认（不能变成「不限」）", async () => {
  const cancelTracker = { canceled: false }
  const fetchImpl = async () => streamResponse({ chunks: 20, cancelTracker }) // 5MiB
  for (const maxBytes of [undefined, 0, -1, "abc", null]) {
    const result = await request({ url: "https://api.vibex.test/default", fetchImpl, timeoutMs: 5_000, maxBytes })
    assert.equal(result.status, 413, `maxBytes=${String(maxBytes)} 应回落 2MiB 默认值并超限`)
    assert.equal(result.oversized, true)
  }
})

test("R11-5 静态锁：request() 里有字节累计判断与 reader.cancel", async () => {
  const { readFile } = await import("node:fs/promises")
  const src = await readFile(new URL("../src/http.mjs", import.meta.url), "utf8")
  assert.match(src, /maxBytes = 2 \* 1024 \* 1024/)
  assert.match(src, /received \+= part\.value\?\.byteLength \?\? 0/)
  assert.match(src, /if \(received > byteLimit\) \{/)
  assert.match(src, /oversized = true/)
  assert.match(src, /await reader\.cancel\(\)/)
  assert.match(src, /byteLength\(raw, "utf8"\) > byteLimit/)
})
