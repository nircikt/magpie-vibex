import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLoader, fetchCatalog, clearCatalogCache } from "../src/llm.mjs"
import { usageHook } from "../src/usage.mjs"
import { createVibexPlugin } from "../src/plugin.mjs"
import { readCredential, currentCredential, accountSession } from "../src/store.mjs"
import { writeSession } from "../src/session.mjs"
import { poolInternals } from "../src/ws-bridge.mjs"
import { modelEntries } from "../src/models.mjs"

// 合成 JWT（非真实令牌）：sub 可控，供账号隔离/归属校验测试。
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const fakeJwt = (sub, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub, exp })}.c2lnbmF0dXJl`

const TOKEN_A = fakeJwt("user-a")
const TOKEN_B = fakeJwt("user-b")

const freeBody = (model = "free-deepseek-v4.1-flash") =>
  JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] })
const URL_CHAT = "https://llm.runninghub.cn/v1/chat/completions"

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vibex-core-"))
  const prevStore = process.env.VIBEX_AUTH_STORE
  const prevSession = process.env.VIBEX_SESSION_FILE
  process.env.VIBEX_AUTH_STORE = join(dir, "plugin-auth.json")
  process.env.VIBEX_SESSION_FILE = join(dir, "vibex-session.json")
  writeFileSync(process.env.VIBEX_AUTH_STORE, "{}")
  writeFileSync(process.env.VIBEX_SESSION_FILE, JSON.stringify({ webToken: TOKEN_A, userId: "user-a" }))
  return {
    dir,
    restore() {
      if (prevStore === undefined) delete process.env.VIBEX_AUTH_STORE
      else process.env.VIBEX_AUTH_STORE = prevStore
      if (prevSession === undefined) delete process.env.VIBEX_SESSION_FILE
      else process.env.VIBEX_SESSION_FILE = prevSession
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// ---------------------------------------------------------------- store 凭据读取

test("readCredential：key 优先于 access（续期写回顶层 key 后旧 access 不得压掉新值）", () => {
  const got = readCredential({ key: "new-key", access: "old-access", metadata: {} })
  assert.equal(got.apiKey, "new-key")
  const accessOnly = readCredential({ access: "only-access", metadata: {} })
  assert.equal(accessOnly.apiKey, "only-access")
  // 顶层是 JWT 时落 webToken 侧；metadata.vibexToken 始终优先
  const jwtTop = readCredential({ key: TOKEN_A, access: "old", metadata: {} })
  assert.equal(jwtTop.webToken, TOKEN_A)
  assert.equal(jwtTop.apiKey, "")
})

test("currentCredential：幽灵 accountKey（无此账号）返回 null，绝不回落第一个账号", () => {
  const env = tempEnv()
  try {
    writeFileSync(process.env.VIBEX_AUTH_STORE, JSON.stringify({
      "vibex#real-account": { key: "k", metadata: { userId: "u1" } }
    }))
    assert.equal(currentCredential(env.dir, "vibex#ghost-account"), null)
    assert.ok(currentCredential(env.dir, "vibex#real-account"))
  } finally {
    env.restore()
  }
})

// ---------------------------------------------------------------- ws-bridge 账号键

test("accountKeyOf：JWT sub 优先——同尾 24 字符不同 sub 的令牌必须分到不同账号键", () => {
  const tail = "x".repeat(24)
  const t1 = `${fakeJwt("acct-1").split(".").slice(0, 2).join(".")}.${tail}`
  const t2 = `${fakeJwt("acct-2").split(".").slice(0, 2).join(".")}.${tail}`
  assert.equal(t1.slice(-24), t2.slice(-24))
  assert.notEqual(poolInternals.accountKeyOf(t1), poolInternals.accountKeyOf(t2))
  assert.equal(poolInternals.accountKeyOf(TOKEN_A), "user-a")
  // 非 JWT 回落尾 24
  assert.equal(poolInternals.accountKeyOf("plain-" + tail), tail)
})

// ---------------------------------------------------------------- llm 免费通道错误归一

test("freeErrorResult：busy→503+kept（不标账号坏）；aborted→499；quota 文案补「余额不足」", async () => {
  const env = tempEnv()
  try {
    const mk = (result) => createLoader({ bridge: async () => result })
    const busy = await (await mk({ ok: false, reason: "busy", error: "排队超时" }))()
    const busyRes = await busy.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    assert.equal(busyRes.status, 503)
    assert.equal(busyRes.headers.get("x-magpie-sign-in"), "kept")

    const aborted = await (await mk({ ok: false, reason: "aborted", error: "用户取消" }))()
    const abortedRes = await aborted.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    assert.equal(abortedRes.status, 499)

    const quota = await (await mk({ ok: false, reason: "quota", error: "FREE_LLM_QUOTA_EXCEEDED" }))()
    const quotaRes = await quota.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    assert.equal(quotaRes.status, 429)
    assert.equal(quotaRes.headers.get("retry-after"), "60")
    const quotaJson = await quotaRes.json()
    assert.match(quotaJson.error.message, /余额不足/u)
    assert.match(quotaJson.error.message, /充值/u)
  } finally {
    env.restore()
  }
})

test("openAiUsage：上游没报 usage 就省略（绝不写死 0）；报了才换算", async () => {
  const env = tempEnv()
  try {
    const noUsage = await (await createLoader({ bridge: async () => ({ ok: true, text: "好" }) }))()
    const res = await noUsage.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    const payload = await res.json()
    assert.equal(payload.usage, undefined)

    const withUsage = await (await createLoader({ bridge: async () => ({ ok: true, text: "好", usage: { input_tokens: 3, output_tokens: 4 } }) }))()
    const res2 = await withUsage.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    const payload2 = await res2.json()
    assert.deepEqual(payload2.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
  } finally {
    env.restore()
  }
})

test("credentials：access-only 老记录也认（key??access??apiKey），免费通道可用", async () => {
  const env = tempEnv()
  try {
    const loader = createLoader({ bridge: async (opts) => ({ ok: true, text: opts.token === TOKEN_A ? "可用" : "串号" }) })
    const auth = await loader(async () => ({ access: TOKEN_A, metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: freeBody() })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).choices[0].message.content, "可用")
  } finally {
    env.restore()
  }
})

// ---------------------------------------------------------------- llm 网关通道归一

test("网关 200+业务错误信封：解 body 归一真实状态码（quota→429+余额文案+Retry-After）", async () => {
  const env = tempEnv()
  try {
    const loader = createLoader({
      fetchImpl: async () => new Response(JSON.stringify({ code: 429, msg: "insufficient_quota" }), { status: 200, headers: { "content-type": "application/json" } })
    })
    const auth = await loader(async () => ({ key: "rh-key-1", metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "60")
    assert.match((await res.json()).error.message, /余额不足/u)
  } finally {
    env.restore()
  }
})

test("网关 stream:true 收到合法 JSON 完成体：折成 SSE（[DONE] 收尾，保留正文）", async () => {
  const env = tempEnv()
  try {
    const completion = { id: "c1", created: 1, model: "glm-5.2", choices: [{ index: 0, message: { role: "assistant", content: "正文" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }
    const loader = createLoader({
      fetchImpl: async () => new Response(JSON.stringify(completion), { status: 200, headers: { "content-type": "application/json" } })
    })
    const auth = await loader(async () => ({ key: "rh-key-1", metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [] }) })
    assert.match(res.headers.get("content-type"), /text\/event-stream/u)
    const text = await res.text()
    assert.ok(text.includes("正文"))
    assert.ok(text.trim().endsWith("data: [DONE]"))
  } finally {
    env.restore()
  }
})

test("网关 TTFB 护栏：上游挂死（fetchImpl 永不返回）按 timeoutMs 收口 504+kept", async () => {
  const env = tempEnv()
  try {
    const loader = createLoader({ fetchImpl: () => new Promise(() => {}), timeoutMs: 300 })
    const auth = await loader(async () => ({ key: "rh-key-1", metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 504)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  } finally {
    env.restore()
  }
})

test("网关 SSE 空闲看门狗：只认真实 data 帧续期，到点注入 error 帧并收尾", async () => {
  const env = tempEnv()
  try {
    const sse = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'))
        // 之后只发 keepalive 注释（不续期），不再发 data 帧
        const keep = setInterval(() => {
          try { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")) } catch { clearInterval(keep) }
        }, 50)
        setTimeout(() => { clearInterval(keep); try { controller.close() } catch {} }, 2000)
      }
    })
    const loader = createLoader({
      fetchImpl: async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
      idleTimeoutMs: 300
    })
    const auth = await loader(async () => ({ key: "rh-key-1", metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [] }) })
    const text = await res.text()
    assert.match(text, /vibex_gateway_idle_timeout/u)
  } finally {
    env.restore()
  }
})

test("mapGatewayError：加额度文案时保留上游 Retry-After", async () => {
  const env = tempEnv()
  try {
    const loader = createLoader({
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429, headers: { "content-type": "application/json", "retry-after": "17" } })
    })
    const auth = await loader(async () => ({ key: "rh-key-1", metadata: {} }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("retry-after"), "17")
  } finally {
    env.restore()
  }
})

// ---------------------------------------------------------------- 目录 fellBack / rate

test("fetchCatalog：失败回退打 fellBack 标记；成功目录透传 discountRate→rate", async () => {
  clearCatalogCache()
  const fell = await fetchCatalog({ fetchImpl: async () => new Response("{}", { status: 500 }), force: true })
  assert.equal(fell[Symbol.for("magpie.fellBack")], true)
  clearCatalogCache()
  const ok = await fetchCatalog({
    fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "glm-5.2", context_length: 200000, discountRate: 0.5, capabilities: {} }] }), { status: 200 }),
    force: true
  })
  assert.equal(ok[Symbol.for("magpie.fellBack")], undefined)
  assert.equal(ok[0].rate, 0.5)
  const entries = modelEntries({ models: ok, region: "cn" })
  assert.equal(entries["glm-5.2"].rate, 0.5)
})

// ---------------------------------------------------------------- usage 归一

test("usage：403→kept（不标 expired）；200+412 信封→kept+提示；积分缺余额不画 0", async () => {
  const env = tempEnv()
  try {
    const getAuth = (tok, uid) => async () => ({ metadata: { vibexToken: tok, userId: uid } })
    const hook403 = usageHook({ fetchImpl: async (url) => String(url).includes("lite-usage") ? new Response("{}", { status: 403 }) : new Response(JSON.stringify({ code: 0, data: { balancePoint: 5, balanceUnit: "point" } }), { status: 200 }) })
    const v403 = await hook403(getAuth(TOKEN_A, "user-a"))
    assert.equal(v403.signIn, "kept")

    const hook412 = usageHook({ fetchImpl: async (url) => String(url).includes("lite-usage") ? new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 }) : new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 }) })
    const v412 = await hook412(getAuth(TOKEN_B, "user-b"))
    assert.equal(v412.signIn, "kept")

    const hookNoBalance = usageHook({ fetchImpl: async (url) => String(url).includes("lite-usage") ? new Response(JSON.stringify({ tokens_weighted: 5, daily_token_limit_weighted: 100 }), { status: 200 }) : new Response(JSON.stringify({ code: 0, data: { billingVersion: "v2" } }), { status: 200 }) })
    const vNb = await hookNoBalance(getAuth(fakeJwt("user-c"), "user-c"))
    const pointsWin = vNb.windows.find((w) => w.id === "vibex-points")
    assert.ok(pointsWin)
    assert.equal(pointsWin.display, undefined)
  } finally {
    env.restore()
  }
})

// ---------------------------------------------------------------- plugin refresh 钩子

test("auth.refresh：网页令牌轮换自愈（合并语义无 type:success）；归属不符/静态 key→undefined", async () => {
  const env = tempEnv()
  try {
    const fetchMock = async (url) => {
      const u = String(url)
      if (u.includes("/capabilities")) return new Response(JSON.stringify({ code: 0 }), { status: 200 })
      if (u.includes("wallet-balance")) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      if (u.includes("getUserInfo")) return new Response(JSON.stringify({ code: 0, data: { nickName: "A" } }), { status: 200 })
      return new Response("{}", { status: 404 })
    }
    const plugin = createVibexPlugin({ directory: env.dir, fetch: fetchMock })
    // 分会话里放一份更新的同账号令牌
    const { fingerprint } = accountSession(env.dir, { webToken: TOKEN_A, userId: "user-a" })
    writeSession(env.dir, { webToken: fakeJwt("user-a", Math.floor(Date.now() / 1000) + 7200), userId: "user-a" }, fingerprint)
    const renewed = await plugin.auth.refresh(async () => ({ metadata: { vibexToken: TOKEN_A, userId: "user-a" } }))
    assert.ok(renewed)
    assert.equal(renewed.type, undefined)
    assert.equal(renewed.metadata.vibexToken !== TOKEN_A, true)
    assert.equal(renewed.key, renewed.metadata.vibexToken)

    // 静态 API Key：无续期端点，不伪造
    const staticKey = await plugin.auth.refresh(async () => ({ key: "rh-key-1", metadata: {} }))
    assert.equal(staticKey, undefined)
  } finally {
    env.restore()
  }
})