import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { clearCatalogCache, createLoader, fetchCatalog, regionBase } from "../src/llm.mjs"
import { FALLBACK_MODELS } from "../src/context.mjs"

// 形状与 Rh-Accesstoken 一致的合成 JWT（非真实令牌）
const FAKE_WEB_TOKEN = "eyJGYWtlSGVhZGVyMQ.eyJmYWtlIjoxfQ.c2lnFakeSignature1"

test("区域网关地址", () => {
  assert.equal(regionBase("cn"), "https://llm.runninghub.cn/v1")
  assert.equal(regionBase("hk"), "https://llm.runninghub.ai/v1")
  assert.equal(regionBase("whatever"), "https://llm.runninghub.cn/v1")
})

test("模型目录回落：坏域名也能拿到静态模型（短缓存 30 秒）", async () => {
  clearCatalogCache()
  const models = await fetchCatalog({
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED")
    }
  })
  assert.equal(models.length, FALLBACK_MODELS.length)
  for (const model of models) {
    assert.ok(model.id)
    assert.ok(model.name)
    assert.ok(model.context > 0)
  }
  const again = await fetchCatalog({ fetchImpl: async () => { throw new Error("ECONNREFUSED") } })
  assert.equal(again.length, FALLBACK_MODELS.length)
})

test("目录映射：能力位与定价透传，不推断 free", async () => {
  clearCatalogCache()
  const body = {
    data: [
      {
        id: "qwen/test-model",
        context_length: 65536,
        capabilities: { chat: true, tools: true, vision: true, reasoning: true, streaming: true, audioInput: false },
        pricing: { input: { amount: 0, unit: "CNY/1K" }, output: { amount: 2, unit: "CNY/1K" } }
      }
    ]
  }
  const models = await fetchCatalog({ fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }) })
  assert.equal(models[0].id, "qwen/test-model")
  assert.equal(models[0].context, 65536)
  assert.equal(models[0].tools, true)
  assert.equal(models[0].vision, true)
  assert.equal(models[0].reasoning, true)
  assert.equal(models[0].free, undefined, "价格 0 不等于 free（技能铁律）")
})

test("loader 三分支", async () => {
  // 隔离真实凭据库：loader 现在会读 store/session，测试必须指向空临时文件
  const dir = mkdtempSync(join(tmpdir(), "vibex-llm-"))
  const storeFile = join(dir, "plugin-auth.json")
  const sessionFile = join(dir, "vibex-session.json")
  writeFileSync(storeFile, "{}")
  writeFileSync(sessionFile, "{}")
  const prevStore = process.env.VIBEX_AUTH_STORE
  const prevSession = process.env.VIBEX_SESSION_FILE
  process.env.VIBEX_AUTH_STORE = storeFile
  process.env.VIBEX_SESSION_FILE = sessionFile
  try {
    const loader = createLoader({ fetchImpl: async () => new Response("{}", { status: 401 }) })

    // 1. 未登录：401 + 明确文案
    const noAuth = await loader(async () => ({}))
    assert.equal(noAuth.baseURL, "https://llm.runninghub.cn/v1")
    const noAuthRes = await noAuth.fetch("https://llm.runninghub.cn/v1/models")
    assert.equal(noAuthRes.status, 401)
    const noAuthBody = await noAuthRes.json()
    assert.equal(noAuthBody.error.code, "vibex_not_logged_in")

    // 2. 网页令牌 + 自动换 key 失败：401 + X-Magpie-Sign-In: kept（不把账号打死）
    const web = await loader(async () => ({ key: FAKE_WEB_TOKEN }))
    const webRes = await web.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(webRes.status, 401)
    assert.equal(webRes.headers.get("x-magpie-sign-in"), "kept")

    // 3. API Key：透传 + 自动补 authorization / content-type
    let captured = null
    const capLoader = createLoader({
      fetchImpl: async (url, init) => {
        captured = init
        return new Response("{}", { status: 200 })
      }
    })
    const api = await capLoader(async () => ({ key: "rh-key-123" }))
    assert.equal(api.apiKey, "rh-key-123")
    await api.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: "{}" })
    assert.equal(captured.headers.get("authorization"), "Bearer rh-key-123")
    assert.equal(captured.headers.get("content-type"), "application/json")
  } finally {
    if (prevStore === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = prevStore
    if (prevSession === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = prevSession
    rmSync(dir, { recursive: true, force: true })
  }
})

test("loader 免费编码通道：free-* 走 app-ws 桥，合成 OpenAI 响应（含流式）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-free-"))
  const storeFile = join(dir, "plugin-auth.json")
  const sessionFile = join(dir, "vibex-session.json")
  writeFileSync(storeFile, "{}")
  writeFileSync(sessionFile, JSON.stringify({ webToken: FAKE_WEB_TOKEN }))
  const prevStore = process.env.VIBEX_AUTH_STORE
  const prevSession = process.env.VIBEX_SESSION_FILE
  process.env.VIBEX_AUTH_STORE = storeFile
  process.env.VIBEX_SESSION_FILE = sessionFile
  try {
    let seen = null
    const bridge = async (opts) => {
      seen = opts
      return { ok: true, text: "可用", usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 5 }, sessionId: "s-1" }
    }
    const loader = createLoader({ bridge, fetchImpl: async () => new Response("{}", { status: 500 }) })
    // N4：宿主给了 getAuth（请求方账号权威）却无凭据 → 如实未登录，绝不回落第一个账号的会话。
    const isolated = await loader(async () => ({}))
    const isolatedRes = await isolated.fetch("https://llm.runninghub.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] })
    })
    assert.equal(isolatedRes.status, 401)
    assert.equal((await isolatedRes.json()).error.code, "vibex_not_logged_in")
    // 工具路径（无 getAuth）才允许无账号作用域的会话兜底。
    const auth = await loader()
    const res = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "只回复两个字：可用" }] })
    })
    assert.equal(res.status, 200)
    const payload = await res.json()
    assert.equal(payload.choices[0].message.content, "可用")
    assert.equal(payload.usage.total_tokens, 17)
    assert.equal(seen.providerId, "free-deepseek-v4.1-flash")
    assert.equal(seen.token, FAKE_WEB_TOKEN)

    // 流式：SSE 以 [DONE] 收尾
    const streamRes = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free-qwen-3.8-flash-next", stream: true, messages: [{ role: "user", content: "hi" }] })
    })
    assert.equal(streamRes.headers.get("content-type"), "text/event-stream; charset=utf-8")
    const text = await streamRes.text()
    assert.ok(text.includes("chat.completion.chunk"))
    assert.ok(text.trim().endsWith("data: [DONE]"))

    // 桥失败：502 + 原始错误文案
    const badLoader = createLoader({ bridge: async () => ({ ok: false, error: "meta.host_ip required" }) })
    const badAuth = await badLoader()
    const badRes = await badAuth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free-glm-5.2", messages: [] })
    })
    assert.equal(badRes.status, 502)
    assert.match((await badRes.json()).error.message, /host_ip/u)
  } finally {
    if (prevStore === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = prevStore
    if (prevSession === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = prevSession
    rmSync(dir, { recursive: true, force: true })
  }
})
