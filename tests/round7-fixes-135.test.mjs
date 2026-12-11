import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { scanLocalTokens } from "../src/local-import.mjs"
import { methodsHook } from "../src/methods.mjs"
import { clearCatalogCache, createLoader, fetchCatalog } from "../src/llm.mjs"
import { readSession } from "../src/session.mjs"
import { credentialFingerprint } from "../src/store.mjs"
import { buildTools } from "../src/tools.mjs"
import { usageHook } from "../src/usage.mjs"

const FELL_BACK = Symbol.for("magpie.fellBack")

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
}
function fakeJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
}
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const FAR_FUTURE = Math.floor(Date.now() / 1000) + 86400 * 30

function tempDir() {
  return mkdtempSync(join(tmpdir(), "vibex-135-"))
}

// ---- 1.3.5：本机令牌扫描的 weak 降级必须真的生效（1.3.4 及以前漏传字段，排序恒退化） ----
test("scanLocalTokens：兜底 JWT（weak）不得凭更晚 exp 挤掉真令牌", () => {
  const root = tempDir()
  try {
    const real = fakeJwt({ sub: "1111111111", username: "real", exp: FUTURE })
    const weak = fakeJwt({ sub: "7777777777", username: "other", exp: FUTURE + 100000 })
    const strongDir = join(root, "Default", "Local Storage", "leveldb")
    const weakDir = join(root, "Profile 1", "Local Storage", "leveldb")
    mkdirSync(strongDir, { recursive: true })
    mkdirSync(weakDir, { recursive: true })
    writeFileSync(join(strongDir, "000001.log"), `prefix Rh-Accesstoken ${real} suffix`, "latin1")
    writeFileSync(join(weakDir, "000002.log"), `only ${weak} here`, "latin1")
    const found = scanLocalTokens({ roots: [["Chrome", root]] })
    assert.equal(found.length, 2)
    assert.equal(found[0].userId, "1111111111", "真令牌必须排第一（weak 降级生效）")
    assert.equal(found[0].weak, false)
    assert.equal(found[1].weak, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

// ---- 1.3.5：粘贴网页令牌时 verifyFast 超时回落不得 ReferenceError（decodeJwt 未导入） ----
test("粘贴网页令牌：JWT 无 sub 时本地解 JWT 不抛 ReferenceError", async () => {
  const dir = tempDir()
  const envBackup = {}
  for (const name of ["RH_API_KEY", "RUNNINGHUB_API_KEY", "VIBEX_RH_API_KEY"]) {
    envBackup[name] = process.env[name]
    delete process.env[name]
  }
  try {
    const token = fakeJwt({ username: "no-sub", exp: FAR_FUTURE })
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes("/vc/api/capabilities")) return new Response("{}", { status: 200 })
      if (u.includes("/vc/api/me/wallet-balance")) return new Response('{"code":0,"data":{}}', { status: 200 })
      if (u.includes("/uc/getUserInfo")) return new Response('{"code":0,"data":{}}', { status: 200 })
      if (u.includes("/uc/apiKey/createConsumer")) return new Response('{"code":0,"data":"rh-fake-key-0123456789abcdef"}', { status: 200 })
      if (u.includes("/uc/token/refresh")) return new Response('{"code":412,"msg":"TOKEN_INVALID"}', { status: 200 })
      return new Response("{}", { status: 200 })
    }
    const methods = methodsHook({ options: { directory: dir }, fetchImpl })
    const paste = methods.find((m) => m.type === "api" && m.label.includes("网页令牌"))
    const result = await paste.authorize({ token })
    assert.equal(result.type, "success", `登录不得因未导入 decodeJwt 而崩溃：${result.error ?? ""}`)
  } finally {
    for (const [name, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 1.3.5：自动铸的 API Key 必须写进分账号会话（旧版写全局文件，loader 读不到） ----
test("自动创建的 API Key 写进分账号会话文件，loader 能读到", async () => {
  const dir = tempDir()
  const envBackup = {}
  for (const name of ["RH_API_KEY", "RUNNINGHUB_API_KEY", "VIBEX_RH_API_KEY"]) {
    envBackup[name] = process.env[name]
    delete process.env[name]
  }
  try {
    const userId = "2222222222"
    const token = fakeJwt({ sub: userId, username: "auto", exp: FAR_FUTURE })
    const apiKey = "rh-fake-key-abcdef0123456789"
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes("/vc/api/capabilities")) return new Response("{}", { status: 200 })
      if (u.includes("/vc/api/me/wallet-balance")) return new Response('{"code":0,"data":{}}', { status: 200 })
      if (u.includes("/uc/getUserInfo")) return new Response('{"code":0,"data":{}}', { status: 200 })
      if (u.includes("/uc/apiKey/createConsumer")) return new Response(JSON.stringify({ code: 0, data: apiKey }), { status: 200 })
      if (u.includes("/uc/token/refresh")) return new Response('{"code":412,"msg":"TOKEN_INVALID"}', { status: 200 })
      return new Response("{}", { status: 200 })
    }
    const methods = methodsHook({ options: { directory: dir }, fetchImpl })
    const paste = methods.find((m) => m.type === "api" && m.label.includes("网页令牌"))
    const result = await paste.authorize({ token })
    assert.equal(result.type, "success")
    const fp = credentialFingerprint({ webToken: token, userId })
    assert.ok(fp)
    // 后台 upgradeChat 是异步的：等它落盘（最多 2s）
    let session = {}
    for (let i = 0; i < 40; i += 1) {
      session = readSession(dir, fp)
      if (session.apiKey) break
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(session.apiKey, apiKey, "分账号会话必须含自动铸的 apiKey")
    assert.equal(session.webToken, token)
    // 全局文件不得再被当作唯一落点
    const globalFile = join(dir, "vibex-session.json")
    if (existsSync(globalFile)) {
      const global = JSON.parse(readFileSync(globalFile, "utf8"))
      assert.notEqual(global.apiKey, apiKey, "apiKey 不应只写全局文件")
    }
  } finally {
    for (const [name, value] of Object.entries(envBackup)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 1.3.5：共享目录 inflight 不得让短预算调用方等满别人的长任务 ----
test("fetchCatalog：短预算调用方独立超时回兜底，不拖慢也不 abort 共享请求", async () => {
  clearCatalogCache()
  const body = { data: [{ id: "qwen/real", context_length: 4096, capabilities: { chat: true } }] }
  let resolveSlow
  const slow = new Promise((r) => { resolveSlow = r })
  const fetchImpl = async () => {
    await slow
    return new Response(JSON.stringify(body), { status: 200 })
  }
  const first = fetchCatalog({ fetchImpl }) // 默认 20s，模拟先发起的慢请求
  const started = Date.now()
  const second = await fetchCatalog({ fetchImpl, timeoutMs: 40 })
  const elapsed = Date.now() - started
  assert.ok(second[FELL_BACK], "短预算到点必须回带 fellBack 的兜底目录")
  assert.ok(elapsed < 1000, `不应等满慢请求（实测 ${elapsed}ms）`)
  resolveSlow()
  const real = await first
  assert.equal(real[0].id, "qwen/real", "共享请求本身不被取消，先发起者仍拿到真实目录")
  clearCatalogCache()
})

// ---- 1.3.5：401/429 错误信封的 body 读取必须有上限并取消底层流 ----
test("网关 429 挂死 body：到点收口且取消底层流", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start() {},
    cancel() { cancelled = true }
  })
  const fetchImpl = async () => new Response(stream, { status: 429, headers: { "content-type": "application/json" } })
  const loader = createLoader({ fetchImpl, idleTimeoutMs: 60 })
  const handle = await loader(async () => ({ key: "rh-fake-key-0123456789abcdef" }))
  const started = Date.now()
  const res = await handle.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen/x", messages: [] })
  })
  const elapsed = Date.now() - started
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(elapsed < 2000, `不得挂死（实测 ${elapsed}ms）`)
  assert.ok(cancelled, "超时后必须取消底层 body，避免连接/计费悬挂")
})

// ---- 1.3.5：200 JSON 完成体挂死同样要取消底层流 ----
test("网关 200 挂死 JSON body：504+kept 且取消底层流", async () => {
  let cancelled = false
  const stream = new ReadableStream({
    start() {},
    cancel() { cancelled = true }
  })
  const fetchImpl = async () => new Response(stream, { status: 200, headers: { "content-type": "application/json" } })
  const loader = createLoader({ fetchImpl, idleTimeoutMs: 60 })
  const handle = await loader(async () => ({ key: "rh-fake-key-0123456789abcdef" }))
  const res = await handle.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen/x", messages: [] })
  })
  assert.equal(res.status, 504)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.ok(cancelled)
})

// ---- 1.3.5：200 业务错误信封的额度判定要看 code，不只看 message ----
test("200 业务错误：insufficient_quota 在 code 里也判 429+余额提示", async () => {
  const fetchImpl = async () =>
    new Response(JSON.stringify({ error: { code: "insufficient_quota", message: "Payment required" } }), {
      status: 200,
      headers: { "content-type": "application/json" }
    })
  const loader = createLoader({ fetchImpl })
  const handle = await loader(async () => ({ key: "rh-fake-key-0123456789abcdef" }))
  const res = await handle.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "qwen/x", messages: [] })
  })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
  const json = await res.json()
  assert.match(json.error.message, /余额|充值/u)
})

// ---- 1.3.5：免费通道非常规服务端错误用 503+kept，不把模型判坏 ----
test("免费通道：reason=server 的非常规错误 → 503+kept", async () => {
  const token = fakeJwt({ sub: "3333333333", username: "free", exp: FAR_FUTURE })
  const bridge = async () => ({ ok: false, error: "服务端错误 (WHATEVER)", reason: "server" })
  const loader = createLoader({ fetchImpl: async () => new Response("{}", { status: 200 }), bridge })
  const handle = await loader(async () => ({ key: token, metadata: { vibexToken: token, userId: "3333333333" } }))
  const res = await handle.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] })
  })
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
})

// ---- 1.3.5：api_key create 鉴权失败必须保留 reason/authRejected（令牌轮换后可自愈） ----
test("api_key create：412 轮换保留 reason:auth + authRejected，不再剥标记", async () => {
  const dir = tempDir()
  try {
    const token = fakeJwt({ sub: "4444444444", username: "rot", exp: FAR_FUTURE })
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: "4444444444" } } }))
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        if (String(url).includes("/apiKey/createConsumer")) return new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200, headers: { "content-type": "application/json" } })
        return new Response("{}", { status: 200 })
      }
    })
    const out = await tools.api_key.execute({ action: "create" })
    assert.equal(out.ok, false)
    assert.equal(out.reason, "auth", "必须保留 reason:auth")
    assert.equal(out.authRejected, true, "create 幂等，鉴权拒绝可安全重跑")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 1.3.5：favorites schema 必须声明 limit/offset，翻页才在生产可达 ----
test("favorites：schema 声明 limit/offset（additionalProperties:false 下可传入）", () => {
  const tools = buildTools({ directory: tempDir(), fetchImpl: async () => new Response("{}", { status: 200 }) })
  const props = tools.favorites.args.properties
  assert.ok(props.limit, "schema 必须有 limit")
  assert.ok(props.offset, "schema 必须有 offset")
  assert.equal(props.limit.type, "integer")
  assert.equal(props.offset.type, "integer")
})

// ---- 1.3.5：超额用量 used 钳到 100，不再整个丢掉进度指示 ----
test("usage：tokens_weighted 超额时 used=100（amount/limit 保留原值）", async () => {
  const dir = tempDir()
  try {
    const token = fakeJwt({ sub: "5555555555", username: "over", exp: FAR_FUTURE })
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes("/me/lite-usage")) return new Response(JSON.stringify({ code: 0, data: { tokens_weighted: 210, daily_token_limit_weighted: 100 } }), { status: 200, headers: { "content-type": "application/json" } })
      if (u.includes("/point/summary")) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
      return new Response("{}", { status: 200 })
    }
    const hook = usageHook({ fetchImpl, directory: dir })
    const value = await hook(async () => ({ key: token, metadata: { vibexToken: token, userId: "5555555555" } }))
    const win = value.windows.find((w) => w.id === "vibex-lite-daily")
    assert.ok(win, "必须有每日 Lite 窗口")
    assert.equal(win.used, 100, "超额时 used 钳到 100，而不是被丢弃")
    assert.equal(win.amount, 210)
    assert.equal(win.limit, 100)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})