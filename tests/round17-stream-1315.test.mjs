import test from "node:test"
import assert from "node:assert/strict"
import { request } from "../src/http.mjs"
import { createLoader } from "../src/llm.mjs"

const enc = new TextEncoder()
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const anchor = setInterval(() => {}, 1000)
test.after(() => clearInterval(anchor))
const url = "https://fixture.invalid/v1/chat/completions"
const init = { method: "POST", body: JSON.stringify({ model: "fixture-model", stream: true, messages: [] }) }
async function loader(fetchImpl, signal) {
  const load = createLoader({ directory: ".", fetchImpl, idleTimeoutMs: 5000 })
  const auth = await load(async () => ({ key: "fixture-api-key" }))
  return auth.fetch(url, { ...init, signal })
}

test("R17 HTTP swallowed signal: POST header deadline returns once and aborts upstream", async () => {
  let calls = 0
  let upstream
  const start = Date.now()
  const r = await request({ url, method: "POST", timeoutMs: 40, fetchImpl: async (_, options) => {
    calls += 1
    upstream = options.signal
    return new Promise(() => {})
  } })
  assert.equal(r.reason, "timeout")
  assert.ok(Date.now() - start < 1000)
  assert.equal(upstream.aborted, true)
  assert.equal(calls, 1)
})

test("R17 HTTP body deadline cancels locked reader", async () => {
  let cancelled = false
  const r = await request({ url, timeoutMs: 40, fetchImpl: async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode("partial")) },
    cancel() { cancelled = true }
  })) })
  assert.equal(r.reason, "timeout")
  await wait(10)
  assert.equal(cancelled, true)
})

test("R17 HTTP timeout cancels a late response body", async () => {
  let cancelled = false
  const r = await request({ url, timeoutMs: 30, fetchImpl: async () => {
    await wait(80)
    return new Response(new ReadableStream({ cancel() { cancelled = true } }))
  } })
  assert.equal(r.reason, "timeout")
  await wait(100)
  assert.equal(cancelled, true)
})

test("R17 aborted early and late rejected fetch leave no unhandled rejection", async () => {
  const errors = []
  const capture = (error) => errors.push(error)
  process.on("unhandledRejection", capture)
  try {
    const controller = new AbortController()
    controller.abort()
    const early = await request({ url, signal: controller.signal, fetchImpl: async () => { throw new Error("should not run") } })
    assert.equal(early.reason, "aborted")
    const late = await request({ url, timeoutMs: 20, fetchImpl: async () => {
      await wait(60)
      throw Object.assign(new Error("late abort"), { name: "AbortError" })
    } })
    assert.equal(late.reason, "timeout")
    await wait(100)
    assert.deepEqual(errors, [])
  } finally { process.off("unhandledRejection", capture) }
})

test("R17 SSE cuts same-chunk residual frames after DONE", async () => {
  const r = await loader(async () => new Response(new ReadableStream({ start(c) {
    c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"before"}}]}\n\ndata: [DONE]\n\ndata: {"choices":[{"delta":{"content":"AFTER-DONE"}}]}\n\n'))
    c.close()
  } }), { headers: { "content-type": "text/event-stream" } }))
  const text = await r.text()
  assert.match(text, /before/)
  assert.match(text, /\[DONE\]/)
  assert.doesNotMatch(text, /AFTER-DONE/)
  assert.doesNotMatch(text, /truncated/)
})

test("R17 SSE caller abort after headers cancels upstream and emits cancellation", async () => {
  let cancelled = false
  const controller = new AbortController()
  const r = await loader(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')) },
    cancel() { cancelled = true }
  }), { headers: { "content-type": "text/event-stream" } }), controller.signal)
  const reading = r.text()
  controller.abort()
  const text = await reading
  assert.match(text, /vibex_gateway_cancelled/)
  assert.equal(cancelled, true)
})

test("R17 JSON reasoning-only completion is genuine output in both modes", async () => {
  const completion = { id: "fixture", model: "fixture-model", choices: [{ message: { role: "assistant", content: "", reasoning_content: "real reasoning" }, finish_reason: "length" }], usage: { prompt_tokens: 2, completion_tokens: 3 } }
  const fetchImpl = async () => new Response(JSON.stringify(completion), { headers: { "content-type": "application/json" } })
  const stream = await loader(fetchImpl)
  assert.equal(stream.status, 200)
  assert.match(await stream.text(), /reasoning_content/)
  const load = createLoader({ directory: ".", fetchImpl })
  const auth = await load(async () => ({ key: "fixture-api-key" }))
  const json = await auth.fetch(url, { method: "POST", body: JSON.stringify({ model: "fixture-model", stream: false }) })
  assert.equal(json.status, 200)
  assert.equal((await json.json()).choices[0].message.reasoning_content, "real reasoning")
})
