// 1.3.8 第八轮自检修复回归（全部离线 stub fetch / 合成令牌 / 假 WS，零真实网络）。
// 覆盖：flattenMessages 剥离注入保留真问题；renew JSON-WAF 403 不误判 + 单飞加入方 failInfo 回填 +
// 复用路径不抹 refresh；usage 择优/积分 authFail 文案；store chatKeySource 空串兜底；toModelEntry rate 缺数省略；
// codingChat 并发建 app 单飞 + busyWaitMs:0 立即 busy；tools create ambiguous / fail retryAfter / delete 未知码 /
// favorites appId 别名；loadModels 区域分键；vibex setAppLlmProvider llm_test；plugin.refresh 空串 key 兜底。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { flattenMessages, codingChat, createDefaultApp } from "../src/ws-bridge.mjs"
import { serverRefresh, ensureFreshWeb } from "../src/renew.mjs"
import { usageHook } from "../src/usage.mjs"
import { currentCredential } from "../src/store.mjs"
import { writeSession, readSession } from "../src/session.mjs"
import { toModelEntry } from "../src/llm.mjs"
import { loadModels } from "../src/models.mjs"
import { createVibexClient } from "../src/vibex.mjs"
import { buildTools } from "../src/tools.mjs"
import { createVibexPlugin } from "../src/plugin.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })
const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---- flattenMessages：真问题 + 追加 reminder 必须保留本轮问题（P1） ----
test("flattenMessages：真问题 + 追加 system-reminder 仍保留本轮问题", () => {
  const out = flattenMessages([
    { role: "user", content: "Q1 上一轮" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "Q2 本轮真问题\n<system-reminder>注入文本</system-reminder>" }
  ])
  assert.match(out, /用户：Q2 本轮真问题/u)
  assert.ok(!out.includes("注入文本"))
  assert.ok(!out.includes("system-reminder"))
})

test("flattenMessages：纯注入消息仍跳过（不当本轮问题）", () => {
  const out = flattenMessages([
    { role: "user", content: "Q1 上一轮" },
    { role: "assistant", content: "A1" },
    { role: "user", content: "<system-reminder>只有注入</system-reminder>" }
  ])
  assert.ok(!out.includes("只有注入"))
})

// ---- renew：JSON 形 WAF 403 不是鉴权拒绝（oneTime 首域即返、reason 非 auth） ----
test("serverRefresh：JSON-WAF 403（无鉴权信封）oneTime 首域即返、非 auth", async () => {
  let calls = 0
  const result = await serverRefresh("refresh-seed", {
    oneTime: true,
    fetchImpl: async () => { calls += 1; return jsonRes({ error: "throttled" }, 403) }
  })
  assert.equal(result.ok, false)
  assert.equal(calls, 1)
  assert.notEqual(result.reason, "auth")
})

test("ensureFreshWeb：单飞加入方终局失败也回填 failInfo.reason", async () => {
  const dir = tempDir("vibex-r10-join-")
  try {
    const dead = fakeJwt({ sub: "9", exp: FUTURE })
    const fa = {}
    const fb = {}
    const fetchImpl = async () => jsonRes({ code: 412, msg: "TOKEN_INVALID" }, 200)
    const [ra, rb] = await Promise.all([
      ensureFreshWeb(dir, { webToken: dead, fp: "9", userId: "9", force: true, failInfo: fa, fetchImpl }),
      ensureFreshWeb(dir, { webToken: dead, fp: "9", userId: "9", force: true, failInfo: fb, fetchImpl })
    ])
    assert.equal(ra, dead)
    assert.equal(rb, dead)
    assert.equal(fa.reason, "auth")
    assert.equal(fb.reason, "auth")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("ensureFreshWeb：复用路径不抹盘上已有的 refreshToken", async () => {
  const dir = tempDir("vibex-r10-reuse-")
  try {
    const current = fakeJwt({ sub: "8", exp: FUTURE })
    const rotated = fakeJwt({ sub: "8", exp: FUTURE, nonce: "r1" })
    // 首续：服务端不回 refresh_token（槽 refresh 空），但盘上已有 refresh
    writeSession(dir, { webToken: current, refreshToken: "disk-refresh-synthetic", userId: "8" }, "8")
    await ensureFreshWeb(dir, {
      webToken: current, fp: "8", userId: "8", force: true,
      fetchImpl: async () => jsonRes({ code: 0, data: { access_token: rotated, expire_in: 86400 } })
    })
    // 60s 内复用命中（槽 refresh 空 + 调用方 refresh 空）：不得把盘上 refresh 抹成 ""
    const again = fakeJwt({ sub: "8", exp: FUTURE, nonce: "r2" })
    await ensureFreshWeb(dir, { webToken: rotated, fp: "8", userId: "8", force: true, fetchImpl: async () => jsonRes({ code: 0, data: { access_token: again } }) })
    assert.equal(readSession(dir, "8").refreshToken, "disk-refresh-synthetic")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- usage：会话旧令牌不得压过记录新令牌；积分 authFail 文案 ----
test("usageHook：记录新令牌 / 会话旧令牌 → 用新令牌探针，不误标 expired", async () => {
  const dir = tempDir("vibex-r10-usage-")
  try {
    const oldTok = fakeJwt({ sub: "u-newer", exp: FUTURE - 3600 })
    const newTok = fakeJwt({ sub: "u-newer", exp: FUTURE })
    writeSession(dir, { webToken: oldTok, userId: "u-newer" }, "u-newer")
    const used = []
    const hook = usageHook({
      directory: dir,
      fetchImpl: async (url, opts) => {
        const auth = String(opts?.headers?.Authorization || opts?.headers?.authorization || "")
        used.push(auth.includes(newTok) ? "NEW" : auth.includes(oldTok) ? "OLD" : "?")
        if (auth.includes(oldTok)) return jsonRes({ code: 401, msg: "TOKEN_INVALID" }, 401)
        if (String(url).includes("lite-usage")) return jsonRes({ code: 0, data: { tokens_weighted: 1, daily_token_limit_weighted: 100 } })
        return jsonRes({ code: 0, data: { balancePoint: 5 } })
      }
    })
    const value = await hook(async () => ({ metadata: { vibexToken: newTok, userId: "u-newer" } }))
    assert.ok(used.includes("NEW"))
    assert.ok(!used.includes("OLD"))
    assert.notEqual(value.signIn, "expired")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("usageHook：积分源 412 → 明示不支持/已轮换，不宣称自动重试", async () => {
  const dir = tempDir("vibex-r10-pts-")
  try {
    const token = fakeJwt({ sub: "u-pts", exp: FUTURE })
    const hook = usageHook({
      directory: dir,
      fetchImpl: async (url) => {
        if (String(url).includes("lite-usage")) return jsonRes({ code: 0, data: { tokens_weighted: 1, daily_token_limit_weighted: 100 } })
        if (String(url).includes("point/summary")) return jsonRes({ code: 412, msg: "TOKEN_INVALID" }, 200)
        return jsonRes({ code: 0, data: {} })
      }
    })
    const value = await hook(async () => ({ metadata: { vibexToken: token, userId: "u-pts" } }))
    assert.match(value.error, /不支持积分查询或已轮换/u)
    assert.ok(!/稍后自动重试/u.test(value.error))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- store：chatKeySource 空串不抹记录真实来源 ----
test("currentCredential：会话 chatKeySource 空串 → 保留记录来源", () => {
  const dir = tempDir("vibex-r10-store-")
  try {
    const token = fakeJwt({ sub: "7", exp: FUTURE })
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: "rh-synthetic-key", metadata: { vibexToken: token, userId: "7", chatKeySource: "create" } } }))
    writeSession(dir, { apiKey: "rh-synthetic-key", chatKeySource: "", userId: "7" }, "7")
    const cred = currentCredential(dir, "vibex")
    assert.equal(cred.chatKeySource, "create")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- toModelEntry：discountRate null/空串省略，数值保留 ----
test("toModelEntry：discountRate null/空串 → 省略 rate（不填 0）", () => {
  assert.equal(toModelEntry({ id: "m", discountRate: null }, "cn").rate, undefined)
  assert.equal(toModelEntry({ id: "m", discountRate: "" }, "cn").rate, undefined)
  assert.equal(toModelEntry({ id: "m", discountRate: 0.5 }, "cn").rate, 0.5)
})

// ---- codingChat：并发首请求建 app 单飞（POST /apps 只一次） ----
test("codingChat：并发 no_apps 首请求共享建 app 单飞，POST /apps 仅一次", async () => {
  let creates = 0
  const fetchImpl = async (url, opts = {}) => {
    const u = String(url)
    const method = String(opts.method || "GET").toUpperCase()
    if (method === "POST" && /\/apps$/u.test(u)) {
      creates += 1
      return jsonRes({ app_id: "app-new", name: "x", host_ip: "10.1.2.3", host_ports: {}, status_cached: "running" })
    }
    if (method === "POST" && u.includes("/start")) return jsonRes({ code: 0 })
    return jsonRes({ apps: [] }) // GET /apps → no_apps
  }
  const token = fakeJwt({ sub: "concurrent", exp: FUTURE })
  const args = { token, messages: [{ role: "user", content: "hi" }], timeoutMs: 1, fetchImpl, WebSocketImpl: class { send() {} close() {} } }
  await Promise.all([codingChat(args), codingChat(args)])
  assert.equal(creates, 1)
})

// ---- codingChat：busyWaitMs:0 立即 busy（num 0 合法，不再回落 30s） ----
test("codingChat：busyWaitMs:0 → SOURCE_TURN_RUNNING 立即 busy", async () => {
  class BusyWS {
    constructor() { this.readyState = 1; setTimeout(() => this.onopen && this.onopen(), 0) }
    send(raw) {
      const f = JSON.parse(raw)
      if (f.type === "init_root") this.emit({ type: "ready" })
      if (f.type === "new_session") this.emit({ type: "session_info" })
      if (f.type === "prompt") this.emit({ type: "error", code: "SOURCE_TURN_RUNNING", message: "上一轮对话仍在进行中" })
    }
    emit(obj) { this.onmessage && this.onmessage({ data: JSON.stringify(obj) }) }
    close() { this.readyState = 3 }
  }
  const token = fakeJwt({ sub: "busy0", exp: FUTURE })
  const meta = { app_id: "app-busy", host_ip: "10.1.2.3", host_ports: { "80": 8080 } }
  const started = Date.now()
  const result = await codingChat({
    token, meta, messages: [{ role: "user", content: "hi" }], timeoutMs: 5000, busyWaitMs: 0,
    fetchImpl: async () => jsonRes({ apps: [meta] }), WebSocketImpl: BusyWS
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "busy")
  assert.ok(Date.now() - started < 2500, "busyWaitMs:0 应立即 busy，不等待")
})

// ---- tools：api_key create 结果未知标 ambiguous ----
function webStore(sub, key) {
  const dir = tempDir("vibex-r10-tools-")
  const token = key || fakeJwt({ sub, exp: FUTURE })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}

test("api_key create：502 经代理 → ambiguous（key 可能已建）", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: 502, msg: "bad gateway" }, 502) })
    const out = await tools.api_key.execute({ action: "create" })
    assert.equal(out.ok, false)
    assert.equal(out.ambiguous, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("apps：429 → fail() 透传 retryAfter", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: 429, msg: "rate" }, 429, { "retry-after": "30" }) })
    const out = await tools.apps.execute({})
    assert.equal(out.ok, false)
    assert.equal(out.retryAfter, "30")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_action delete：APP_DELETE_RESULT_UNKNOWN → ambiguous", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: "APP_DELETE_RESULT_UNKNOWN", msg: "deletion job state unknown" }, 200) })
    const out = await tools.app_action.execute({ action: "delete", appId: "app-1", confirm: true })
    assert.equal(out.ok, false)
    assert.equal(out.ambiguous, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("favorites list：条目带 appId 别名（trimmed）", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ items: [{ app_id: "app-9", title: "t" }] }) })
    const out = await tools.favorites.execute({ action: "list" })
    assert.equal(out.ok, true)
    assert.equal(out.items[0].appId, "app-9")
    assert.equal(out.items[0].id, "app-9")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- loadModels：区域分键，HK 预算超时不回 CN 目录 ----
test("loadModels：先 CN 成功，再 HK 预算超时 → 不回 CN 目录", async () => {
  const cnFetch = async () => jsonRes({ data: [{ id: "cn/model-a", context_length: 1000 }] })
  await loadModels({ region: "cn", fetchImpl: cnFetch, budgetMs: 2000, timeoutMs: 2000 })
  const hkHang = () => new Promise(() => {}) // 永不 settle
  const hk = await loadModels({ region: "hk", fetchImpl: hkHang, budgetMs: 50, timeoutMs: 5000 })
  assert.ok(!hk.some((m) => String(m.id).startsWith("cn/")), "HK 不得回 CN 缓存")
})

// ---- vibex：setAppLlmProvider body 含 llm_test（1.3.9 改 true 激活代理路由） ----
test("vibex.setAppLlmProvider：body 含 provider_id + llm_test:true", async () => {
  let body = null
  const client = createVibexClient({
    token: "fake-token",
    fetchImpl: async (url, opts) => { body = opts?.body; return jsonRes({ code: 0 }) }
  })
  await client.setAppLlmProvider("app-1", "free-x")
  const parsed = typeof body === "string" ? JSON.parse(body) : body
  assert.equal(parsed.provider_id, "free-x")
  assert.equal(parsed.llm_test, true)
})

// ---- plugin.refresh：{key:"", access:<JWT>} 老记录不再静默空转 ----
test("plugin.refresh：key 空串 + access JWT → 终局 auth 抛 signIn:expired（证明认得令牌）", async () => {
  const dir = tempDir("vibex-r10-refresh-")
  try {
    const token = fakeJwt({ sub: "5", exp: FUTURE })
    const plugin = createVibexPlugin({ directory: dir }, async () => jsonRes({ code: 412, msg: "TOKEN_INVALID" }, 200))
    await assert.rejects(
      () => plugin.auth.refresh({ key: "", access: token, metadata: { userId: "5" } }),
      (err) => err?.signIn === "expired"
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})