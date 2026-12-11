import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { request } from "../src/http.mjs"
import { createLoader } from "../src/llm.mjs"

const enc = new TextEncoder()
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const anchor = setInterval(() => {}, 1000)
const scratch = mkdtempSync(join(tmpdir(), "vibex-r18-stream-"))
test.after(() => {
  clearInterval(anchor)
  try { rmSync(scratch, { recursive: true, force: true }) } catch {}
})

const url = "https://fixture.invalid/v1/chat/completions"
const postInit = { method: "POST", body: JSON.stringify({ model: "fixture-model", stream: true, messages: [] }) }

// —— gateway loader（纯 API Key 账号，fetchImpl 桩，无网络）——
async function gateway(fetchImpl, signal, extra = {}) {
  const load = createLoader({ directory: scratch, fetchImpl, idleTimeoutMs: 5000, ...extra })
  const auth = await load(async () => ({ key: "fixture-api-key" }))
  return auth.fetch(url, { ...postInit, signal })
}
const sseResponse = (chunks) =>
  new Response(new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(enc.encode(ch)); c.close() } }),
    { headers: { "content-type": "text/event-stream" } })

// —— free-channel loader（web JWT 账号 + 注入 bridge 桩，无网络）——
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const webJwt = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub: "fixture-user", exp: Math.floor(Date.now() / 1000) + 86400 })}.fixturesig`
async function free(bridge, { stream = true, signal } = {}) {
  const load = createLoader({ directory: scratch, fetchImpl: async () => { throw new Error("no network expected") }, bridge })
  const auth = await load(async () => ({ key: webJwt }))
  const body = { model: "free-deepseek-v4.1-flash", stream, messages: [{ role: "user", content: "hi" }] }
  return auth.fetch(url, { method: "POST", body: JSON.stringify(body), signal })
}

// ============ 契约 3：SSE DONE 整行锚定 + 同块残帧截断（tail 坐标换算）============

test("R18 DONE split across chunks still cuts same-chunk residual (tail reassembly)", async () => {
  const r = await gateway(async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"before"}}]}\n\ndata: [DO',
    'NE]\n\ndata: {"choices":[{"delta":{"content":"AFTER-DONE"}}]}\n\n'
  ]))
  const text = await r.text()
  assert.match(text, /before/)
  assert.match(text, /\[DONE\]/)
  assert.doesNotMatch(text, /AFTER-DONE/)
  assert.doesNotMatch(text, /truncated/)
})

test("R18 CRLF DONE line cuts residual frames", async () => {
  const r = await gateway(async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"before"}}]}\r\n\r\ndata: [DONE]\r\ndata: {"choices":[{"delta":{"content":"AFTER-DONE"}}]}\r\n\r\n'
  ]))
  const text = await r.text()
  assert.match(text, /before/)
  assert.match(text, /\[DONE\]/)
  assert.doesNotMatch(text, /AFTER-DONE/)
  assert.doesNotMatch(text, /truncated/)
})

test("R18 compact data:[DONE] + tab terminator cuts residual", async () => {
  const r = await gateway(async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"before"}}]}\n\ndata:[DONE]\t\n\ndata: {"choices":[{"delta":{"content":"AFTER-DONE"}}]}\n\n'
  ]))
  const text = await r.text()
  assert.match(text, /before/)
  assert.doesNotMatch(text, /AFTER-DONE/)
  assert.doesNotMatch(text, /truncated/)
})

test("R18 literal data:[DONE] echoed inside content is NOT a terminator", async () => {
  const r = await gateway(async () => sseResponse([
    'data: {"choices":[{"delta":{"content":"echo data: [DONE] inside"}}]}\n\ndata: [DONE]\n\n'
  ]))
  const text = await r.text()
  assert.match(text, /echo data: \[DONE\] inside/)
  assert.doesNotMatch(text, /truncated/)
})

// ============ 契约 5：响应交回后客户端 abort 停上游 ============

test("R18 caller abort mid-stream cancels upstream and emits cancellation frame", async () => {
  let cancelled = false
  const controller = new AbortController()
  const r = await gateway(async () => new Response(new ReadableStream({
    start(c) { c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n')) },
    cancel() { cancelled = true }
  }), { headers: { "content-type": "text/event-stream" } }), controller.signal)
  const reading = r.text()
  await wait(10)
  controller.abort()
  const text = await reading
  assert.match(text, /vibex_gateway_cancelled/)
  assert.equal(cancelled, true)
})

test("R18 duck signal (add-only, no removeEventListener) does not hang or throw on normal DONE", async () => {
  const duck = { aborted: false, addEventListener(_t, fn) { this._fn = fn } }
  const r = await gateway(async () => sseResponse(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n']), duck)
  const text = await r.text()
  assert.match(text, /ok/)
  assert.match(text, /\[DONE\]/)
  assert.doesNotMatch(text, /truncated/)
})

// ============ 契约 6：思考型完成体 reasoning 视为真实产出 ============

test("R18 reasoning-only completion (reasoning field) is genuine output, not 502", async () => {
  const completion = { id: "fx", model: "fixture-model", choices: [{ message: { role: "assistant", content: "", reasoning: "thinking hard" }, finish_reason: "length" }] }
  const r = await gateway(async () => new Response(JSON.stringify(completion), { headers: { "content-type": "application/json" } }))
  assert.equal(r.status, 200)
  assert.match(await r.text(), /reasoning_content/)
})

// ============ 契约 1/2：request() race + POST 单发 ============

test("R18 POST body deadline returns timeout once, cancels reader, no retry", async () => {
  let calls = 0
  let cancelled = false
  const r = await request({ url, method: "POST", timeoutMs: 40, fetchImpl: async () => {
    calls += 1
    return new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("partial")) }, cancel() { cancelled = true } }))
  } })
  assert.equal(r.reason, "timeout")
  assert.equal(calls, 1)
  await wait(10)
  assert.equal(cancelled, true)
})

// ============ 契约 7：freeChatResponse 两阶段流 ============

test("R18 free stream: failure before any delta/grace returns real status (not 200)", async () => {
  const r = await free(async () => ({ ok: false, error: "连接已关闭（code 1002）", reason: "closed", deltasEmitted: false, promptSent: false }))
  assert.equal(r.status, 503)
  assert.equal(r.headers.get("content-type")?.includes("text/event-stream"), false)
})

test("R18 free stream: failure after first delta commits 200 then SSE error frame", async () => {
  const r = await free(async ({ onDelta }) => {
    onDelta("hello")
    return { ok: false, error: "上游错误", reason: "server", deltasEmitted: true, promptSent: true }
  })
  assert.equal(r.status, 200)
  const text = await r.text()
  assert.match(text, /hello/)
  assert.match(text, /vibex_free_channel_error/)
})

test("R18 free stream: upstream error beats role grace (real status, not fake 200)", async () => {
  const r = await free(async ({ onPromptSent, onUpstreamError }) => {
    onPromptSent()
    onUpstreamError("模型未激活")
    return { ok: false, error: "VIBEX_CODING_PROXY_MODEL_UNSUPPORTED", reason: "server", deltasEmitted: false, promptSent: true }
  })
  assert.notEqual(r.status, 200)
  assert.equal(r.headers.get("content-type")?.includes("text/event-stream"), false)
})

test("R18 free stream: empty content before commit is 502 empty_content", async () => {
  const r = await free(async () => ({ ok: true, text: "", usage: null }))
  assert.equal(r.status, 502)
  assert.match(await r.text(), /empty_content/)
})

test("R18 free stream: grace role frame commits 200 then late success streams answer", async () => {
  const r = await free(async ({ onPromptSent }) => {
    onPromptSent()
    await wait(3200)
    return { ok: true, text: "answer", usage: null }
  })
  assert.equal(r.status, 200)
  const text = await r.text()
  assert.match(text, /"role":"assistant"/)
  assert.match(text, /answer/)
  assert.match(text, /\[DONE\]/)
})

// ============ 契约 8：runWithRefresh 仅 auth 重试（非 auth 单发）============

test("R18 free stream: non-auth failure does NOT retry the bridge", async () => {
  let calls = 0
  const r = await free(async () => {
    calls += 1
    return { ok: false, error: "连接已关闭（code 1006）", reason: "network", deltasEmitted: false, promptSent: false }
  })
  assert.equal(calls, 1)
  assert.equal(r.status, 503)
})

test("R18 free stream: promptSent failure does NOT retry (no double billing)", async () => {
  let calls = 0
  const r = await free(async () => {
    calls += 1
    return { ok: false, error: "TOKEN_INVALID", reason: "auth", deltasEmitted: false, promptSent: true }
  })
  assert.equal(calls, 1)
  assert.equal(r.status, 401)
})

// ============ 契约 9：空闲看门狗只认 data: 行（keepalive/comment 不续期）============

test("R18 SSE idle watchdog fires despite comment keepalives (no data: renewal)", async () => {
  let t
  const r = await gateway(async () => new Response(new ReadableStream({
    start(c) { t = setInterval(() => { try { c.enqueue(enc.encode(": keepalive\n\n")) } catch {} }, 40) },
    cancel() { clearInterval(t) }
  }), { headers: { "content-type": "text/event-stream" } }), undefined, { idleTimeoutMs: 150 })
  const text = await r.text()
  assert.match(text, /vibex_gateway_idle_timeout/)
})

test("R18 SSE real data frames keep the idle watchdog alive until DONE", async () => {
  let t
  let n = 0
  const r = await gateway(async () => new Response(new ReadableStream({
    start(c) {
      t = setInterval(() => {
        n += 1
        try {
          if (n >= 6) { c.enqueue(enc.encode('data: [DONE]\n\n')); clearInterval(t) }
          else c.enqueue(enc.encode(`data: {"choices":[{"delta":{"content":"tick${n}"}}]}\n\n`))
        } catch {}
      }, 40)
    },
    cancel() { clearInterval(t) }
  }), { headers: { "content-type": "text/event-stream" } }), undefined, { idleTimeoutMs: 150 })
  const text = await r.text()
  assert.match(text, /tick5/)
  assert.match(text, /\[DONE\]/)
  assert.doesNotMatch(text, /vibex_gateway_idle_timeout/)
  assert.doesNotMatch(text, /truncated/)
})

test("R18 free stream duck signal (add-only) does not hang or throw", async () => {
  const duck = { aborted: false, addEventListener(_t, fn) { this._fn = fn } }
  const r = await free(async ({ onDelta }) => { onDelta("ok"); return { ok: true, text: "ok", usage: null } }, { signal: duck })
  assert.equal(r.status, 200)
  assert.match(await r.text(), /\[DONE\]/)
})

// ============ 契约 8：auth 重试只拿剩余预算（端到端，桩续期）============

test("R18 free stream: auth retry re-runs bridge with ONLY remaining budget", async () => {
  const newJwt = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub: "fixture-user", exp: Math.floor(Date.now() / 1000) + 172800 })}.fixturesig`
  const fetchImpl = async (input) => {
    const u = String(input)
    if (u.includes("/token/refresh")) {
      return new Response(JSON.stringify({ code: 0, data: { access_token: newJwt, refresh_token: "r-fixture", expire_in: 172800 } }), { headers: { "content-type": "application/json" } })
    }
    throw new Error(`unexpected network: ${u}`)
  }
  let calls = 0
  const budgets = []
  const bridge = async ({ timeoutMs }) => {
    calls += 1
    budgets.push(timeoutMs)
    if (calls === 1) {
      await wait(150)
      return { ok: false, error: "TOKEN_INVALID", reason: "auth", deltasEmitted: false, promptSent: false }
    }
    return { ok: true, text: "recovered", usage: null }
  }
  const load = createLoader({ directory: scratch, fetchImpl, bridge, timeoutMs: 60000 })
  const auth = await load(async () => ({ key: webJwt }))
  const body = { model: "free-deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }
  const r = await auth.fetch(url, { method: "POST", body: JSON.stringify(body) })
  assert.equal(calls, 2)
  assert.equal(r.status, 200)
  assert.match(await r.text(), /recovered/)
  assert.equal(budgets[0], 60000)
  assert.ok(budgets[1] < budgets[0], `retry budget ${budgets[1]} must be < first ${budgets[0]}`)
  assert.ok(budgets[1] >= 1000 && budgets[1] <= 60000 - 150)
})