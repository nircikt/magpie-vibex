// 1.5.0 硬化回归：工具桥移除、工具回灌保留、上下文预算、AG1/AG2/AG8、SSE 长行与空正文。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { FREE_CONTEXT_CHARS_PER_TOKEN, FREE_PROMPT_CHAR_BUDGET } from "../src/context.mjs"
import { createLoader } from "../src/llm.mjs"
import { freeCodingEntries } from "../src/models.mjs"
import { flattenMessages } from "../src/ws-bridge.mjs"

const enc = new TextEncoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

const scratch = mkdtempSync(join(tmpdir(), "vibex-r22-"))
const storeFile = join(scratch, "plugin-auth.json")
const sessionFile = join(scratch, "vibex-session.json")
const prevStore = process.env.VIBEX_AUTH_STORE
const prevSession = process.env.VIBEX_SESSION_FILE
const prevDebug = process.env.VIBEX_DEBUG
const prevDebugFile = process.env.VIBEX_DEBUG_FILE

const TOKEN = jwt({ sub: "u-r22", exp: Math.floor(Date.now() / 1000) + 86_400 })
writeFileSync(storeFile, "{}")
writeFileSync(sessionFile, JSON.stringify({ webToken: TOKEN }))
process.env.VIBEX_AUTH_STORE = storeFile
process.env.VIBEX_SESSION_FILE = sessionFile
delete process.env.VIBEX_DEBUG

test.after(() => {
  for (const [key, value] of [["VIBEX_AUTH_STORE", prevStore], ["VIBEX_SESSION_FILE", prevSession], ["VIBEX_DEBUG", prevDebug], ["VIBEX_DEBUG_FILE", prevDebugFile]]) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(scratch, { recursive: true, force: true })
})

async function gateway(chunks, { idleTimeoutMs = 5_000, gapMs = 0, model = "fixture" } = {}) {
  const loader = createLoader({
    directory: scratch,
    idleTimeoutMs,
    fetchImpl: async () =>
      new Response(new ReadableStream({
        async start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(enc.encode(chunk))
            if (gapMs) await sleep(gapMs)
          }
          controller.close()
        }
      }), { status: 200, headers: { "content-type": "text/event-stream" } })
  })
  const auth = await loader(async () => ({ key: "fixture-api-key" }))
  const response = await auth.fetch("https://fixture.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, stream: true })
  })
  return { response, text: await response.text() }
}

test("免费通道携带 tools/functions 明确 400，不再走文本工具桥", async () => {
  let bridgeCalls = 0
  const loader = createLoader({
    directory: scratch,
    bridge: async () => {
      bridgeCalls += 1
      return { ok: true, text: "不应到达" }
    }
  })
  const auth = await loader()
  for (const body of [
    { model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "read" } }] },
    { model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], functions: [{ name: "read" }] }
  ]) {
    const response = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: JSON.stringify(body) })
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, "vibex_free_tools_unsupported")
  }
  assert.equal(bridgeCalls, 0)
})

test("免费通道 response_format 明确 400，不假装成功", async () => {
  const loader = createLoader({ directory: scratch, bridge: async () => ({ ok: true, text: "ok" }) })
  const auth = await loader()
  const response = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], response_format: { type: "json_object" } })
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, "vibex_free_response_format_unsupported")
})

test("免费通道 n>1 明确 400", async () => {
  const loader = createLoader({ directory: scratch, bridge: async () => ({ ok: true, text: "ok" }) })
  const auth = await loader()
  const response = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", n: 2, messages: [{ role: "user", content: "hi" }] })
  })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error.code, "vibex_free_n_unsupported")
})

test("工具回灌轮保留 assistant tool_calls 与全部 tool 结果，不再只发原问题", () => {
  const prompt = flattenMessages([
    { role: "user", content: "read A and B" },
    { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: JSON.stringify({ path: "A" }) } }] },
    { role: "tool", tool_call_id: "c1", name: "read", content: "A content" },
    { role: "tool", tool_call_id: "c2", name: "read", content: "B content" }
  ])
  assert.match(prompt, /调用 read id=c1/u)
  assert.match(prompt, /工具结果 id=c1/u)
  assert.match(prompt, /A content/u)
  assert.match(prompt, /B content/u)
  assert.match(prompt, /继续回答/u)
})

test("AG1：残缺 tool_calls 不算回答，空正文返回 502", async () => {
  const loader = createLoader({
    directory: scratch,
    fetchImpl: async () => json({ choices: [{ message: { role: "assistant", content: "", tool_calls: [null, {}, { function: 5 }] } }] })
  })
  const auth = await loader(async () => ({ key: "fixture-api-key" }))
  const response = await auth.fetch("https://fixture.invalid/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(response.status, 502)
  assert.equal((await response.json()).error.type, "vibex_gateway_empty")
})

test("AG1/AG2：可用 tool_calls 保留并在 JSON→SSE 时把 finish_reason 改成 tool_calls", async () => {
  const loader = createLoader({
    directory: scratch,
    fetchImpl: async () => json({
      id: "x",
      choices: [{
        message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
        finish_reason: "stop"
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    })
  })
  const auth = await loader(async () => ({ key: "fixture-api-key" }))
  const response = await auth.fetch("https://fixture.invalid/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ stream: true })
  })
  assert.equal(response.status, 200)
  const text = await response.text()
  assert.match(text, /"tool_calls"/u)
  assert.match(text, /"finish_reason":"tool_calls"/u)
})

test("AG8：只有 reasoning_details 也算真实产出，不误报 empty_content", async () => {
  const loader = createLoader({
    directory: scratch,
    fetchImpl: async () => json({ choices: [{ message: { role: "assistant", content: "", reasoning_details: [{ type: "reasoning", text: "thinking" }] } }] })
  })
  const auth = await loader(async () => ({ key: "fixture-api-key" }))
  const response = await auth.fetch("https://fixture.invalid/v1/chat/completions", { method: "POST", body: "{}" })
  assert.equal(response.status, 200)
})

test("SSE 超长单条 data 行跨块慢速到达时，空闲看门狗持续续期", async () => {
  const content = "x".repeat(300)
  const sse = `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`
  const chunks = []
  for (let index = 0; index < sse.length; index += 40) chunks.push(sse.slice(index, index + 40))
  const { response, text } = await gateway(chunks, { idleTimeoutMs: 220, gapMs: 70 })
  assert.equal(response.status, 200)
  assert.doesNotMatch(text, /vibex_gateway_idle_timeout/u)
  assert.match(text, new RegExp(content.slice(0, 40), "u"))
})

test("SSE 只有 role/stop/[DONE] 时注入 vibex_gateway_empty，不伪装成功", async () => {
  const { text } = await gateway([
    `data: ${JSON.stringify({ choices: [{ delta: { role: "assistant", content: "" }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
    "data: [DONE]\n\n"
  ])
  assert.match(text, /vibex_gateway_empty/u)
})

test("free-* 的 limit.context 由 60k 字符预算反推，不再声明 1M", () => {
  const entries = freeCodingEntries("cn")
  for (const entry of Object.values(entries)) {
    assert.ok(entry.limit.context > 0)
    assert.ok(entry.limit.context * FREE_CONTEXT_CHARS_PER_TOKEN <= FREE_PROMPT_CHAR_BUDGET)
  }
})

test("VIBEX_DEBUG 只记录摘要，不落完整对话", async () => {
  const debugFile = join(scratch, "debug.log")
  process.env.VIBEX_DEBUG = "1"
  process.env.VIBEX_DEBUG_FILE = debugFile
  const secret = "USER_SECRET_SHOULD_NOT_BE_LOGGED"
  const loader = createLoader({ directory: scratch, bridge: async () => ({ ok: true, text: "ok" }) })
  const auth = await loader()
  const response = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: secret }] })
  })
  assert.equal(response.status, 200)
  const log = readFileSync(debugFile, "utf8")
  assert.doesNotMatch(log, new RegExp(secret, "u"))
  assert.match(log, /messageCount/u)
  assert.match(log, /"roles":\["user"\]/u)
})
