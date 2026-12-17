// 1.6.0：容器替换、动态免费目录、统一错误映射、代理对安全截断。
import { strict as assert } from "node:assert"
import test from "node:test"

import { freeFailurePlan } from "../src/errors.mjs"
import { clearFreeRegistry, discoverFreeModels, freeCodingEntries, freeModelEntry, isFreeCodingModel } from "../src/models.mjs"
import { fetchAppMetas, flattenMessagesWithMeta, invalidateAppsCache, poolInternals, resetAppWake } from "../src/ws-bridge.mjs"

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const jwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
const DAY = 24 * 3600 * 1000

test("freeFailurePlan：quota/busy/auth/timeout/unknown 单一映射", () => {
  assert.equal(freeFailurePlan({ reason: "quota", error: "FREE_LLM_QUOTA_EXCEEDED" }).status, 429)
  assert.equal(freeFailurePlan({ reason: "busy", error: "排队" }).headers["X-Magpie-Sign-In"], "kept")
  assert.equal(freeFailurePlan({ reason: "auth", error: "TOKEN_INVALID" }).status, 401)
  assert.equal(freeFailurePlan({ reason: "timeout", error: "超时" }).status, 503)
  assert.equal(freeFailurePlan({ reason: "blocked", error: "USER_PERMISSION_BLOCKED" }).status, 403)
  assert.equal(freeFailurePlan({ reason: "weird", error: "boom" }).status, 502)
})

test("账号被限制免费能力：返回 blocked，不再每 10 分钟尝试建项目", async () => {
  resetAppWake()
  const token = jwt({ sub: "r23-blocked", exp: 9_999_999_999 })
  invalidateAppsCache(token)
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    calls.push(`${init.method || "GET"} ${String(url).replace("https://vibex.runninghub.cn/vc/api", "")}`)
    return json({ apps: [{ app_id: "old", status_cached: "not_created", created_at: new Date(Date.now() - 2 * DAY).toISOString() }] })
  }
  poolInternals.staleWakeAt.set(`${poolInternals.accountKeyOf(token)}:blocked`, Date.now() + 3600_000)
  const result = await fetchAppMetas({ token, fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "blocked")
  assert.match(result.error, /USER_PERMISSION_BLOCKED/u)
  assert.equal(calls.filter((call) => call.startsWith("POST")).length, 0)
})

test("停机容器超过替换窗口：自动建新项目并返回新 meta", async () => {
  resetAppWake()
  const token = jwt({ sub: "r23-replace", exp: 9_999_999_999 })
  invalidateAppsCache(token)
  const oldApp = {
    app_id: "old-app",
    name: "magpie-vibex",
    status_cached: "not_created",
    created_at: new Date(Date.now() - 2 * DAY).toISOString(),
    host_ip: "old-host",
    host_ports: {}
  }
  const calls = []
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"
    calls.push(`${method} ${String(url).replace("https://vibex.runninghub.cn/vc/api", "")}`)
    if (/\/apps$/u.test(url) && method === "GET") return json({ apps: [oldApp] })
    if (/\/apps$/u.test(url) && method === "POST") {
      return json({ app_id: "new-app", name: "magpie-vibex", status_cached: "created", created_at: new Date().toISOString(), host_ip: "new-host", host_ports: {} })
    }
    if (/\/apps\/new-app\/start$/u.test(url) && method === "POST") return json({ ok: true })
    return json({})
  }
  // 模拟「上一次已经唤醒，但 10 分钟仍没恢复」
  poolInternals.staleWakeAt.set(`${poolInternals.accountKeyOf(token)}:old-app`, Date.now() - poolInternals.STALE_REPLACE_MS - 1)
  const result = await fetchAppMetas({ token, fetchImpl, timeoutMs: 20_000 })
  assert.equal(result.ok, true)
  assert.equal(result.replaced, true)
  assert.equal(result.metas[0].app_id, "new-app")
  assert.ok(calls.some((call) => call === "POST /apps"), "应尝试创建新项目")
})

test("动态发现 lite 模型：进入 registry、entries 与 isFreeCodingModel", async () => {
  clearFreeRegistry()
  const token = jwt({ sub: "r23-discover", exp: 9_999_999_999 })
  const fetchImpl = async (url) => {
    assert.match(String(url), /\/vc\/api\/llm-providers$/u)
    return json({
      data: {
        items: [
          { id: "free-new-model", name: "Free New", billing_tier: "lite", quota_token_multiplier: 0.2, provider_id: "upstream-new" },
          { id: "paid-model", name: "Paid", billing_tier: "pro" }
        ]
      }
    })
  }
  const models = await discoverFreeModels({ token, fetchImpl, force: true })
  assert.equal(models.length, 1)
  assert.equal(models[0].id, "free-new-model")
  assert.equal(models[0].upstreamProviderId, "upstream-new")
  assert.equal(freeModelEntry("free-new-model").name, "Free New")
  assert.equal(isFreeCodingModel("free-new-model"), true)
  const entries = freeCodingEntries("cn", models)
  assert.ok(entries["free-new-model"].limit.context > 0)
  assert.equal(entries["free-new-model"].capabilities.toolcall, false)
  clearFreeRegistry()
})

test("上下文截断不切断代理对（emoji 不产生半个 UTF-16 单元）", () => {
  const huge = "😀".repeat(40_000)
  const { prompt, truncatedChars } = flattenMessagesWithMeta([
    { role: "user", content: huge },
    { role: "assistant", content: "ok" },
    { role: "user", content: "本轮问题" }
  ])
  assert.ok(truncatedChars > 0)
  assert.ok(prompt.length <= 60_000)
  for (let index = 0; index < prompt.length; index += 1) {
    const code = prompt.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = prompt.charCodeAt(index + 1)
      assert.ok(next >= 0xdc00 && next <= 0xdfff, `高位代理在 ${index} 未配对`)
      index += 1
    } else {
      assert.ok(!(code >= 0xdc00 && code <= 0xdfff), `低位代理在 ${index} 无高位`)
    }
  }
})
