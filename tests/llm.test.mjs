import { strict as assert } from "node:assert"
import test from "node:test"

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
  const loader = createLoader({ fetchImpl: async () => new Response("{}", { status: 401 }) })

  // 1. 未登录：401 + 明确文案
  const noAuth = await loader(async () => ({}))
  assert.equal(noAuth.baseURL, "https://llm.runninghub.cn/v1")
  const noAuthRes = await noAuth.fetch("https://llm.runninghub.cn/v1/models")
  assert.equal(noAuthRes.status, 401)
  const noAuthBody = await noAuthRes.json()
  assert.equal(noAuthBody.error.code, "vibex_not_logged_in")

  // 2. 网页令牌：401 + X-Magpie-Sign-In: kept（不把账号打死）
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
})
