import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { credentialKind, newerWebToken, normalizeKey, verifyWebToken } from "../src/auth.mjs"
import { request } from "../src/http.mjs"
import { codingChat, createDefaultApp, fetchAppMetas, poolInternals, runCodingPrompt } from "../src/ws-bridge.mjs"
import { usageHook } from "../src/usage.mjs"
import { writeSession } from "../src/session.mjs"
import { accountSession } from "../src/store.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const META = {
  app_id: "app-1",
  name: "demo",
  app_type: "web",
  image: "img:1",
  host_ip: "10.1.2.3",
  host_ports: { "80": 8080 },
  created_at: "2026-12-01T00:00:00Z",
  pocketbase_url: "https://pb.example"
}

// ---- 1.3.6：normalizeKey 先剥引号再剥 Bearer（`"Bearer eyJ…"` 不再误判 API Key） ----
test("normalizeKey：带引号的 Bearer JWT 仍判为网页令牌", () => {
  const jwt = fakeJwt({ sub: "1", exp: FUTURE })
  assert.equal(credentialKind(normalizeKey(`"Bearer ${jwt}"`)), "web")
  assert.equal(credentialKind(normalizeKey(`'Bearer ${jwt}'`)), "web")
  assert.equal(normalizeKey(`Bearer ${jwt}`), jwt)
})

test("normalizeKey：内部换行/空格折断的 JWT 去空白后判形", () => {
  const jwt = fakeJwt({ sub: "2", exp: FUTURE })
  const broken = `${jwt.slice(0, 20)}\n ${jwt.slice(20)}`
  assert.equal(normalizeKey(broken), jwt)
  assert.equal(credentialKind(normalizeKey(broken)), "web")
})

test("normalizeKey：小写 cookie 名也认（Rh-Accesstoken 大小写不敏感）", () => {
  const jwt = fakeJwt({ sub: "3", exp: FUTURE })
  assert.equal(normalizeKey(`rh-accesstoken=${jwt}; other=x`), jwt)
})

// ---- 1.3.6：newerWebToken 取 exp 更大者（续期写盘失败后不再永久用旧 access） ----
test("newerWebToken：两枚都在取 exp 更大者；相等优先前者", () => {
  const older = fakeJwt({ sub: "9", exp: FUTURE })
  const newer = fakeJwt({ sub: "9", exp: FUTURE + 100000 })
  assert.equal(newerWebToken(older, newer), newer)
  assert.equal(newerWebToken(newer, older), newer)
  assert.equal(newerWebToken(older, older), older)
  assert.equal(newerWebToken("", newer), newer)
  assert.equal(newerWebToken(older, ""), older)
})

// ---- 1.3.6：verifyWebToken 裸 403+HTML 不算鉴权拒绝（对齐 isAuthReject） ----
test("verifyWebToken：403+HTML（WAF/限流）判 network 而非 auth", async () => {
  const jwt = fakeJwt({ sub: "4", exp: FUTURE })
  const result = await verifyWebToken(jwt, {
    fetchImpl: async () => new Response("<html>blocked</html>", { status: 403, headers: { "content-type": "text/html" } }),
    timeoutMs: 2000
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "network")
})

test("verifyWebToken：403+JSON 信封仍判 auth", async () => {
  const jwt = fakeJwt({ sub: "5", exp: FUTURE })
  const result = await verifyWebToken(jwt, {
    fetchImpl: async () => new Response(JSON.stringify({ code: 403, msg: "TOKEN_INVALID" }), { status: 403, headers: { "content-type": "application/json" } }),
    timeoutMs: 2000
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
})

// ---- 1.3.6：http.request 对象 body 自动补 content-type（调用方显式优先） ----
test("request：对象 body 自动补 application/json；显式 content-type 不被覆盖", async () => {
  let seen = null
  const fetchImpl = async (_url, init) => {
    seen = init
    return new Response("{}", { status: 200 })
  }
  await request({ url: "https://x.example/p", method: "POST", body: { a: 1 }, fetchImpl })
  assert.equal(new Headers(seen.headers).get("content-type"), "application/json")
  await request({ url: "https://x.example/p", method: "POST", body: { a: 1 }, headers: { "content-type": "text/plain" }, fetchImpl })
  assert.equal(new Headers(seen.headers).get("content-type"), "text/plain")
})

// ---- 1.3.6：免费通道自带 HTTP 调用归一 200+412 业务信封（epoch 轮换后自愈） ----
test("fetchAppMetas：200+412 信封归一 reason:auth（不再当空项目）", async () => {
  const result = await fetchAppMetas({
    token: "fake.jwt.token",
    fetchImpl: async () => new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
  assert.match(result.error, /412/u)
})

test("createDefaultApp：200+412 信封归一 reason:auth（不拿死令牌试写）", async () => {
  const result = await createDefaultApp({
    token: "fake.jwt.token",
    fetchImpl: async () => new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "auth")
})

// ---- 1.3.6：连接池种子化——全新成功连接也回池（旧版要求 reused 才入池 → 池永远空） ----
class OkWS {
  static instances = []
  constructor() {
    this.sent = []
    this.readyState = 1
    OkWS.instances.push(this)
    setTimeout(() => this.onopen && this.onopen(), 0)
  }
  emit(frame) {
    setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(frame) }), 0)
  }
  send(raw) {
    const frame = JSON.parse(raw)
    this.sent.push(frame)
    if (frame.type === "init_root") this.emit({ type: "ready" })
    if (frame.type === "new_session") this.emit({ type: "session_info" })
    if (frame.type === "prompt") {
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "好" } } } })
      this.emit({ type: "claude_event", event: { type: "result", is_error: false, result: "好", session_id: "s", usage: { input_tokens: 1, output_tokens: 1 } } })
    }
  }
  close() {
    this.readyState = 3
    setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
  }
}

test("连接池：全新连接成功一轮即入池（keepOpen 不再要求 reused）", async () => {
  const saved = globalThis.WebSocket
  globalThis.WebSocket = OkWS
  OkWS.instances = []
  const pool = poolInternals.connectionPool
  const before = pool.size
  try {
    const result = await runCodingPrompt({ token: "pool.seed.token", meta: META, text: "hi", reuse: true, timeoutMs: 5000 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(pool.size > before, "成功一轮后池里必须有连接（旧版恒 0）")
  } finally {
    for (const [key, entry] of [...pool.entries()]) {
      if (String(key).includes("app-1")) {
        pool.delete(key)
        poolInternals.evictPoolEntry(entry)
      }
    }
    globalThis.WebSocket = saved
  }
})

// ---- 1.3.6：runCodingPrompt 内部重试按剩余总预算重算（deadlineAt 耗尽不再重连） ----
class DropBeforePromptWS {
  static instances = []
  constructor() {
    this.sent = []
    this.readyState = 1
    DropBeforePromptWS.instances.push(this)
    setTimeout(() => this.onopen && this.onopen(), 0)
  }
  send(raw) {
    const frame = JSON.parse(raw)
    this.sent.push(frame)
    if (frame.type === "init_root") setTimeout(() => this.onclose && this.onclose({ code: 1002 }), 0)
  }
  close() {
    this.readyState = 3
    setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
  }
}

test("runCodingPrompt：deadlineAt 已耗尽 → 不开连接、不部署退避、不回退新连接", async () => {
  const saved = globalThis.WebSocket
  globalThis.WebSocket = DropBeforePromptWS
  DropBeforePromptWS.instances = []
  try {
    const result = await runCodingPrompt({
      token: "budget.token",
      meta: META,
      text: "hi",
      reuse: true,
      timeoutMs: 3000,
      deployBackoffMs: 10,
      deadlineAt: Date.now() - 1000
    })
    assert.equal(result.ok, false)
    assert.equal(result.reason, "timeout")
    // 1.3.7：预算耗尽连第一个连接都不开（旧行为开 1 个连接、热池下可能真发 prompt 白扣额度）
    assert.equal(DropBeforePromptWS.instances.length, 0, "预算耗尽不得开连接")
  } finally {
    globalThis.WebSocket = saved
  }
})

// ---- 1.3.6：store 跨账号认领闸——共享 apiKey + 缺 userId 不得认领别人的 webToken ----
test("accountSession：共享 apiKey 不得把 B 的 webToken 串进 A", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-136-"))
  const envBackup = process.env.VIBEX_SESSION_FILE
  process.env.VIBEX_SESSION_FILE = join(dir, "vibex-session.json")
  try {
    const sharedKey = "0123456789abcdef0123456789abcdef" // synthetic fixture，非真实凭据
    const tokenA = fakeJwt({ sub: "100", exp: FUTURE })
    const tokenB = fakeJwt({ sub: "200", exp: FUTURE })
    // B 的分会话：含 webToken_B + 共享 apiKey + userId B
    writeSession(dir, { webToken: tokenB, apiKey: sharedKey, userId: "200" }, "200")
    // A：userId 缺席，fp=哈希(tokenA)；自己的文件不存在
    const { session } = accountSession(dir, { webToken: tokenA, apiKey: sharedKey, userId: "" })
    assert.notEqual(String(session.webToken ?? ""), tokenB, "绝不能认领 B 的网页令牌")
    assert.notEqual(String(session.userId ?? ""), "200", "绝不能串进 B 的 userId")
  } finally {
    if (envBackup === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = envBackup
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 1.3.6：usage 认顶层 key/access 的网页令牌（纯 web 型记录不再空窗口） ----
test("usage：网页令牌只在顶层 key（metadata 缺 vibexToken）仍出窗口", async () => {
  const jwt = fakeJwt({ sub: "6", exp: FUTURE })
  const usage = usageHook({
    fetchImpl: async (url) => {
      if (String(url).includes("lite-usage")) {
        return new Response(JSON.stringify({ code: 0, data: { tokens_weighted: 50, daily_token_limit_weighted: 100 } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: { balancePoint: 10 } }), { status: 200 })
    }
  })
  const value = await usage(async () => ({ key: jwt, metadata: {} }))
  assert.ok(value.windows.length > 0, "纯 web 型记录必须出额度窗口")
  assert.ok(value.windows.some((w) => w.id === "vibex-lite-daily"))
})

// ---- 1.3.6：usage 厂商只报总量没报已用量时 limit/unit 仍要报给宿主 ----
test("usage：limit-only（tokens_weighted 缺失）仍报 limit/unit，used 不填 0", async () => {
  const jwt = fakeJwt({ sub: "7", exp: FUTURE })
  const usage = usageHook({
    fetchImpl: async (url) => {
      if (String(url).includes("lite-usage")) {
        return new Response(JSON.stringify({ code: 0, data: { daily_token_limit_weighted: 100 } }), { status: 200 })
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
  })
  const value = await usage(async () => ({ key: jwt, metadata: { vibexToken: jwt } }))
  const lite = value.windows.find((w) => w.id === "vibex-lite-daily")
  assert.ok(lite)
  assert.equal(lite.used, undefined)
  assert.equal(lite.limit, 100)
  assert.equal(lite.unit, "tokens")
})