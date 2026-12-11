import { strict as assert } from "node:assert"
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { currentCredential, readStore } from "../src/store.mjs"
import { readSession, sessionPath, writeSession } from "../src/session.mjs"
import { createLoader } from "../src/llm.mjs"
import { codingChat, flattenMessages, poolInternals, runCodingPrompt } from "../src/ws-bridge.mjs"
import { TOOL_DEFINITIONS, buildTools } from "../src/tools.mjs"

// 本文件不碰真实凭据：所有 store/session 都在临时目录或 env 覆盖里。
delete process.env.VIBEX_AUTH_STORE
delete process.env.VIBEX_SESSION_FILE

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const SIG = "c2lnU2lnbmF0dXJl"
const fakeToken = (sub = "111", extra = {}) =>
  `${HEADER}.${payloadOf({ sub, epoch: 1, exp: Math.floor(Date.now() / 1000) + 3600, ...extra })}.${SIG}`
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const META = {
  app_id: "app-deep",
  name: "demo",
  app_type: "web",
  image: "img:1",
  host_ip: "10.1.2.3",
  host_ports: { "80": 8080 },
  created_at: "2026-12-01T00:00:00Z",
  pocketbase_url: "https://pb.example"
}

function tempDir(prefix = "vibex-deep-") {
  return mkdtempSync(join(tmpdir(), prefix))
}

function fakeWs(readyState = 1) {
  const entry = { readyState, closed: false, close() { this.closed = true; this.readyState = 3 } }
  return entry
}

// ---------------------------------------------------------------- C4：配额 / 两阶段流 / 空文本

function loaderWithBridge(bridge, dir) {
  return createLoader({ bridge, fetchImpl: async () => new Response("{}", { status: 500 }), directory: dir })
}

async function freeChatRequest(loader, payload, init = {}) {
  const auth = await loader(async () => ({ key: fakeToken("771") }))
  return await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], ...payload }),
    ...init
  })
}

test("配额失败：非流与流式（首字节前）都返回 429 + 额度文案 + Retry-After", async () => {
  const dir = tempDir()
  try {
    const quotaBridge = async () => ({
      ok: false,
      reason: "quota",
      error: "FREE_LLM_QUOTA_EXCEEDED: daily free quota used up · 今日免费额度已用完，明天 0 点重置或切 pro 档"
    })
    const loader = loaderWithBridge(quotaBridge, dir)

    const plain = await freeChatRequest(loader, {})
    assert.equal(plain.status, 429, "非流式额度失败必须 429")
    assert.equal(plain.headers.get("retry-after"), "60")
    const plainBody = await plain.json()
    assert.match(plainBody.error.message, /额度|QUOTA/u)

    const streamed = await freeChatRequest(loader, { stream: true })
    assert.equal(streamed.status, 429, "流式首字节前失败也必须真实 429（不能吞成 200 流）")
    assert.match((await streamed.json()).error.message, /额度|QUOTA/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("两阶段流：首字节前失败返回真实状态码（503+kept / 401 / 404），不是 200", async () => {
  const dir = tempDir()
  try {
    const cases = [
      { result: { ok: false, reason: "network", error: "连接已关闭（code 1006）" }, status: 503 },
      { result: { ok: false, reason: "auth", error: "412 TOKEN_INVALID" }, status: 401 },
      { result: { ok: false, reason: "server", error: "VibeX: MODEL_UNSUPPORTED" }, status: 404 }
    ]
    for (const item of cases) {
      const loader = loaderWithBridge(async () => item.result, dir)
      const response = await freeChatRequest(loader, { stream: true })
      assert.equal(response.status, item.status, `首个字节前的失败必须是 ${item.status}：${JSON.stringify(item.result)}`)
      if (item.status === 503) assert.equal(response.headers.get("x-magpie-sign-in"), "kept")
      assert.doesNotMatch(response.headers.get("content-type") ?? "", /event-stream/u)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("非流式空文本：502 empty_content（不吞成 200 空正文）", async () => {
  const dir = tempDir()
  try {
    const loader = loaderWithBridge(async () => ({ ok: true, text: "", usage: { input_tokens: 1, output_tokens: 0 } }), dir)
    const response = await freeChatRequest(loader, {})
    assert.equal(response.status, 502)
    const body = await response.json()
    assert.equal(body.error.code, "empty_content")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("流式成功仍在 200 内以 [DONE] 收尾（两阶段提交不破坏正常流）", async () => {
  const dir = tempDir()
  try {
    const loader = loaderWithBridge(async ({ onDelta }) => {
      onDelta("可")
      onDelta("用")
      return { ok: true, text: "可用", usage: { input_tokens: 3, output_tokens: 2 } }
    }, dir)
    const response = await freeChatRequest(loader, { stream: true })
    assert.equal(response.status, 200)
    const text = await response.text()
    assert.ok(text.includes("chat.completion.chunk"))
    assert.ok(text.trim().endsWith("data: [DONE]"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- C3：多账号隔离

test("多账号隔离：分会话文件按 userId 分，不同账号的 key/令牌绝不交叉", async () => {
  const dir = tempDir()
  try {
    const tokenA = fakeToken("111")
    const tokenB = fakeToken("222")
    const tokenC = fakeToken("333")
    writeFileSync(
      join(dir, "plugin-auth.json"),
      JSON.stringify({
        "vibex#a": { key: tokenA, metadata: { userId: "111", vibexToken: tokenA } },
        "vibex#b": { key: tokenB, metadata: { userId: "222", vibexToken: tokenB } }
      })
    )
    writeSession(dir, { apiKey: "rh-key-A" }, "111")
    writeSession(dir, { apiKey: "rh-key-B" }, "222")

    assert.notEqual(sessionPath(dir, "111"), sessionPath(dir, "222"))
    assert.equal(sessionPath(dir, "111").endsWith("vibex-session-111.json"), true)
    assert.equal(existsSync(join(dir, "vibex-session.json")), false, "按账号作用域写入时不能落全局文件")

    const loader = loaderWithBridge(async () => ({ ok: true, text: "x" }), dir)
    const authA = await loader(async () => ({ key: tokenA, metadata: { userId: "111", vibexToken: tokenA } }))
    const authB = await loader(async () => ({ key: tokenB, metadata: { userId: "222", vibexToken: tokenB } }))
    assert.equal(authA.apiKey, "rh-key-A")
    assert.equal(authB.apiKey, "rh-key-B")
    assert.notEqual(authA.apiKey, authB.apiKey)

    // 记录为请求方权威：没进过 store 的账号 333 不会拿到 A/B 的 key（只有 webToken 时 key 是占位符）
    const authC = await loader(async () => ({ key: tokenC, metadata: { userId: "333", vibexToken: tokenC } }))
    assert.equal(authC.apiKey, "vibex-web")
    assert.notEqual(authC.apiKey, "rh-key-A")
    assert.notEqual(authC.apiKey, "rh-key-B")

    // 工具路径按 accountKey 精确定位（不再 fixed accountKeys[0]）
    assert.equal(currentCredential(dir, "vibex#a").apiKey, "rh-key-A")
    assert.equal(currentCredential(dir, "vibex#b").apiKey, "rh-key-B")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- usage 窗口契约

test("usage：name/resetsAt 字段 + used 无 limit 时原样报 used（不丢厂商数据）", async () => {
  const { usageHook } = await import("../src/usage.mjs")
  const token = fakeToken("555")
  const fetchImpl = async (url) => {
    if (String(url).includes("/me/lite-usage")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: { tokens_weighted: 50, daily_token_limit_weighted: 100, reset_at: "2026-12-11T00:00:00+08:00" }
        }),
        { status: 200 }
      )
    }
    return new Response(JSON.stringify({ code: 0, data: { balancePoint: 100, balanceUnit: "point" } }), { status: 200 })
  }
  const value = await usageHook({ fetchImpl })(async () => ({ key: token, metadata: { vibexToken: token } }))
  const lite = value.windows.find((item) => item.id === "vibex-lite-daily")
  assert.equal(lite.name, "VibeX 每日 Lite 额度")
  assert.equal(lite.resetsAt, "2026-12-11T00:00:00+08:00")
  assert.equal(lite.used, 50)
  assert.equal(lite.limit, 100)
  // 1.3.3：窗口自己的计数单位是 tokens（used 的 50 是百分比，不是 50 tokens）
  assert.equal(lite.unit, "tokens")
  assert.equal(lite.amount, 50)
  assert.ok(lite.display)

  // used 有、limit 没有：used 原样报（raw tokens），不填 0、不丢
  const token2 = fakeToken("556")
  const fetchImpl2 = async (url) => {
    if (String(url).includes("/me/lite-usage")) {
      return new Response(JSON.stringify({ code: 0, data: { tokens_weighted: 12345 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 1 }), { status: 200 })
  }
  const value2 = await usageHook({ fetchImpl: fetchImpl2 })(async () => ({ key: token2, metadata: { vibexToken: token2 } }))
  const lite2 = value2.windows.find((item) => item.id === "vibex-lite-daily")
  // 1.3.3：宿主契约里 used 是**百分比**（0–100）。没有总量时把 12345 tokens 塞进 used 会让宿主的
  // 份额/进度条爆表，所以 raw tokens 走窗口自己的计数 amount/limit/unit —— 数据一点没丢，只是放对字段。
  assert.equal(lite2.used, undefined)
  assert.equal(lite2.amount, 12345)
  assert.equal(lite2.limit, undefined)
  assert.equal(lite2.unit, "tokens")
})

// ---------------------------------------------------------------- M6：flatten 注入消息 + 截断

test("flattenMessages：跳过 harness 注入消息，本轮问题取真正的用户消息", () => {
  const messages = [
    { role: "system", content: "你是编码助手" },
    { role: "user", content: "旧问题" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "写个贪吃蛇" },
    { role: "user", content: "Time sampled while preparing turn 1, step 1: 2026-12-10T19:41:58+08:00[Asia/Singapore]" },
    { role: "user", content: "<system-reminder>secret harness note</system-reminder>" },
    { role: "user", content: "Elapsed since the preceding model-visible message: unavailable." }
  ]
  const prompt = flattenMessages(messages)
  assert.match(prompt, /用户：写个贪吃蛇$/u)
  assert.doesNotMatch(prompt, /Time sampled|system-reminder|Elapsed since/u)
  assert.match(prompt, /对话历史：\n用户：旧问题\n助手：好的/u)
})

test("flattenMessages：总长超限时截断（system 与本轮问题保留，历史从旧截）", () => {
  const huge = "x".repeat(70_000)
  const messages = [
    { role: "system", content: "规则" },
    { role: "user", content: huge },
    { role: "assistant", content: "旧回答" },
    { role: "user", content: "本轮问题" }
  ]
  const prompt = flattenMessages(messages)
  assert.ok(prompt.length <= 60_000, `prompt 必须限长，实际 ${prompt.length}`)
  assert.match(prompt, /本轮问题$/u)
  assert.match(prompt, /系统要求：\n规则/u)
})

// ---------------------------------------------------------------- M2：连接池驱逐 + 共享

test("连接池：定时驱逐空闲连接，容量封顶，且挂 globalThis 共享", async () => {
  const pool = poolInternals.connectionPool
  assert.equal(globalThis.__magpieVibexPool, pool, "池必须挂 globalThis（网关/GUI 双份加载共享）")
  for (const key of [...pool.keys()]) {
    const entry = pool.get(key)
    pool.delete(key)
    poolInternals.evictPoolEntry(entry)
  }
  try {
    const ws = fakeWs(1)
    const pingTimer = setInterval(() => {}, 1000)
    pingTimer.unref?.()
    poolInternals.putPooled("evict-me", { ws, pingTimer, bornAt: Date.now() }, 30)
    assert.equal(pool.has("evict-me"), true)
    await sleep(70)
    assert.equal(pool.has("evict-me"), false, "TTL 到点必须自动驱逐")
    assert.equal(ws.closed, true, "被驱逐的连接必须 close")
    assert.equal(pingTimer._destroyed ?? false, true) // clearInterval 后 timer 已销毁

    for (let index = 0; index < poolInternals.POOL_MAX + 2; index += 1) {
      const entryWs = fakeWs(1)
      const timer = setInterval(() => {}, 1000)
      timer.unref?.()
      poolInternals.putPooled(`cap-${index}`, { ws: entryWs, pingTimer: timer, bornAt: Date.now() }, 60_000)
    }
    assert.equal(pool.size, poolInternals.POOL_MAX, "池容量必须封顶")
    assert.equal(pool.has("cap-0"), false, "最久未用的先被驱逐")
  } finally {
    for (const key of [...pool.keys()]) {
      const entry = pool.get(key)
      pool.delete(key)
      poolInternals.evictPoolEntry(entry)
    }
  }
})

// ---------------------------------------------------------------- M5：会话原子写 + 分文件

test("session：tmp+rename 原子写（不留 .tmp 残片），按指纹分文件", () => {
  const dir = tempDir()
  try {
    const written = writeSession(dir, { webToken: "wt", apiKey: "rh-abcdefgh" })
    assert.equal(written.ok, true)
    const names = readdirSync(dir)
    assert.deepEqual(names.filter((name) => name.includes(".tmp-")), [], "不能留下临时文件")
    assert.deepEqual(names, ["vibex-session.json"])
    assert.equal(JSON.parse(readFileSync(join(dir, "vibex-session.json"), "utf8")).webToken, "wt")

    writeSession(dir, { webToken: "wt-2" }, "fp-1")
    assert.ok(readdirSync(dir).includes("vibex-session-fp-1.json"))
    assert.equal(readSession(dir, "fp-1").webToken, "wt-2")
    // 分会话与全局会话互不覆盖
    assert.equal(readSession(dir).webToken, "wt")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- M12：凭据库缓存 + mtime 失效

test("store 读取缓存：未命中不缓存空、写入后 mtime/size 变化立刻可见", () => {
  const dir = tempDir()
  try {
    assert.deepEqual(readStore(dir), {}, "不存在的库按空对象")
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: "k1" } }))
    assert.equal(readStore(dir).vibex.key, "k1", "文件出现后立刻可读（miss 缓存不挡新文件）")
    assert.equal(readStore(dir).vibex.key, "k1")
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: "k2-更长的内容" } }))
    assert.equal(readStore(dir).vibex.key, "k2-更长的内容", "mtime/size 变化必须失效缓存")
    writeSession(dir, { webToken: "wt-cache" })
    assert.equal(readSession(dir).webToken, "wt-cache", "writeSession 必须立刻失效读缓存")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- M7：写工具重试守卫

test("buildTools：写工具只有 authRejected（可证明未执行）才刷新重跑；读工具照旧", async () => {
  const original = TOOL_DEFINITIONS.app_action.execute
  let calls = 0
  let refreshCalls = 0
  const counter = () => {
    calls += 1
    return calls
  }
  try {
    // 1) 无 authRejected 的 auth 失败：写工具不重跑（可能已执行）
    TOOL_DEFINITIONS.app_action.execute = async () => {
      counter()
      return { ok: false, reason: "auth", error: "412 TOKEN_INVALID" }
    }
    let tools = buildTools({ refreshWebToken: async () => { refreshCalls += 1; return { ok: true, token: "fresh" } } })
    const first = await tools.app_action.execute({ appId: "app-1", action: "delete", confirm: true }, {})
    assert.equal(first.ok, false)
    assert.equal(calls, 1, "写工具无 authRejected 时不能重跑")
    assert.equal(refreshCalls, 0)

    // 2) authRejected=true：鉴权层拒绝、未执行 → 允许一次刷新重跑
    calls = 0
    TOOL_DEFINITIONS.app_action.execute = async () => {
      const round = counter()
      return round === 1 ? { ok: false, reason: "auth", authRejected: true, error: "412 TOKEN_INVALID" } : { ok: true, retried: true }
    }
    tools = buildTools({ refreshWebToken: async () => { refreshCalls += 1; return { ok: true, token: "fresh" } } })
    const second = await tools.app_action.execute({ appId: "app-1", action: "start" }, {})
    assert.equal(second.ok, true)
    assert.equal(second.retried, true)
    assert.equal(calls, 2)
    assert.equal(refreshCalls, 1)

    // 3) 读工具：auth 失败照旧刷新重跑；但「已过期」这类泛化文案不再触发（正则收窄）
    const accountOriginal = TOOL_DEFINITIONS.account.execute
    calls = 0
    try {
      TOOL_DEFINITIONS.account.execute = async () => {
        const round = counter()
        return round === 1 ? { ok: false, reason: "auth", error: "TOKEN_MISSION" } : { ok: true }
      }
      tools = buildTools({ refreshWebToken: async () => { refreshCalls += 1; return { ok: true, token: "fresh" } } })
      const read = await tools.account.execute({}, {})
      assert.equal(read.ok, true)
      assert.equal(calls, 2, "读工具 auth 失败仍可刷新重跑")

      calls = 0
      refreshCalls = 0
      TOOL_DEFINITIONS.account.execute = async () => {
        counter()
        return { ok: false, error: "model requires premium token expired" }
      }
      tools = buildTools({ refreshWebToken: async () => { refreshCalls += 1; return { ok: true } } })
      await tools.account.execute({}, {})
      assert.equal(calls, 1, "泛化「expired」文案不再当鉴权失败")
      assert.equal(refreshCalls, 0)
    } finally {
      TOOL_DEFINITIONS.account.execute = accountOriginal
    }
  } finally {
    TOOL_DEFINITIONS.app_action.execute = original
  }
})

// ---------------------------------------------------------------- H4：看门狗（首字节 / 空闲）

class ScriptWS {
  static script = "hang"
  static instances = []
  static reset(script) {
    ScriptWS.script = script
    ScriptWS.instances = []
  }
  constructor() {
    this.sent = []
    this.readyState = 1
    this.closed = false
    ScriptWS.instances.push(this)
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
      if (ScriptWS.script === "one-delta") {
        this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
        this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
        this.emit({
          type: "claude_event",
          event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "可" } } }
        })
      }
      // hang：什么都不回
    }
  }
  close() {
    this.readyState = 3
    this.closed = true
    setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
  }
}

test("首字节看门狗：模型迟迟不吐第一个字节就收口（非流默认 20s，可注入更小值）", async () => {
  ScriptWS.reset("hang")
  const result = await runCodingPrompt({
    token: "t1",
    meta: META,
    text: "hi",
    timeoutMs: 5000,
    firstByteMs: 80,
    WebSocketImpl: ScriptWS
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /首字节/u)
  assert.equal(ScriptWS.instances[0].closed, true)
})

test("空闲看门狗：吐过 delta 后长时间无新 delta 就收口（真实 delta 才续期）", async () => {
  ScriptWS.reset("one-delta")
  const deltas = []
  const result = await runCodingPrompt({
    token: "t2",
    meta: META,
    text: "hi",
    timeoutMs: 5000,
    firstByteMs: 3000,
    idleTimeoutMs: 80,
    onDelta: (chunk) => deltas.push(chunk),
    WebSocketImpl: ScriptWS
  })
  assert.equal(result.ok, false)
  assert.match(result.error, /空闲/u)
  assert.deepEqual(deltas, ["可"])
})

test("onPromptSent 回调真正触发（此前 options 未绑定被 try/catch 吞掉）", async () => {
  ScriptWS.reset("hang")
  let prompted = 0
  const result = await runCodingPrompt({
    token: "t3",
    meta: META,
    text: "hi",
    timeoutMs: 150,
    firstByteMs: 10_000,
    onPromptSent: () => {
      prompted += 1
    },
    WebSocketImpl: ScriptWS
  })
  assert.equal(result.ok, false)
  assert.equal(prompted, 1, "prompt 发出后必须回调 onPromptSent")
})

test("M8：app 回合锁 busy 等待有独立上限，到点如实 reason=busy", async () => {
  class BusyWS extends ScriptWS {
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      if (frame.type === "init_root") this.emit({ type: "ready" })
      if (frame.type === "new_session") this.emit({ type: "session_info" })
      if (frame.type === "prompt") this.emit({ type: "error", code: "SOURCE_TURN_RUNNING", message: "上一轮对话仍在进行中" })
    }
  }
  const result = await runCodingPrompt({
    token: "t4",
    meta: META,
    text: "hi",
    timeoutMs: 8000,
    busyWaitMs: 100,
    WebSocketImpl: BusyWS
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "busy")
  assert.match(result.error, /进行中/u)
})

// ---------------------------------------------------------------- H5：prompt 已发出不重跑

test("H5：prompt 已发出后连接断开 → 如实失败，不整条重跑（防双扣费）", async () => {
  class DropAfterPromptWS {
    static instances = []
    constructor(url, options) {
      this.url = url
      this.options = options
      this.sent = []
      this.readyState = 1
      DropAfterPromptWS.instances.push(this)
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
      if (frame.type === "prompt") setTimeout(() => this.onclose && this.onclose({ code: 1006 }), 0)
    }
    close() {
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
    }
  }
  const saved = globalThis.WebSocket
  globalThis.WebSocket = DropAfterPromptWS
  try {
    const result = await runCodingPrompt({ token: "t5", meta: META, text: "hi", reuse: true, timeoutMs: 2000 })
    assert.equal(result.ok, false)
    assert.equal(result.promptSent, true)
    assert.equal(DropAfterPromptWS.instances.length, 1, "prompt 已发出后断线不得新开连接重跑")
  } finally {
    globalThis.WebSocket = saved
  }
})

test("H5：prompt 尚未发出就断线 → 允许回退全新连接（部署期重连）", async () => {
  class DropBeforePromptWS {
    static instances = []
    constructor(url, options) {
      this.url = url
      this.options = options
      this.sent = []
      this.readyState = 1
      DropBeforePromptWS.instances.push(this)
      setTimeout(() => this.onopen && this.onopen(), 0)
    }
    emit(frame) {
      setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(frame) }), 0)
    }
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      if (frame.type === "init_root") {
        if (DropBeforePromptWS.instances.length === 1) setTimeout(() => this.onclose && this.onclose({ code: 1002 }), 0)
        else this.emit({ type: "ready" })
      }
      if (frame.type === "new_session") this.emit({ type: "session_info" })
      if (frame.type === "prompt") {
        this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
        this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
        this.emit({
          type: "claude_event",
          event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "好" } } }
        })
        this.emit({
          type: "claude_event",
          event: { type: "result", is_error: false, result: "好", session_id: "s", usage: { input_tokens: 1, output_tokens: 1 } }
        })
      }
    }
    close() {
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
    }
  }
  const saved = globalThis.WebSocket
  globalThis.WebSocket = DropBeforePromptWS
  try {
    const result = await runCodingPrompt({ token: "t6", meta: META, text: "hi", reuse: true, timeoutMs: 3000, deployBackoffMs: 10 })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(result.text, "好")
    assert.equal(DropBeforePromptWS.instances.length, 2, "prompt 未发出时必须回退新连接")
  } finally {
    globalThis.WebSocket = saved
  }
})

// ---------------------------------------------------------------- M8：免费通道串行闸门

test("M8：同账号同 app 免费通道串行，排队超时返回 busy（429 语义）", async () => {
  class HangWS {
    static instances = []
    constructor() {
      this.sent = []
      this.readyState = 1
      HangWS.instances.push(this)
      setTimeout(() => this.onopen && this.onopen(), 0)
    }
    send(raw) {
      const frame = JSON.parse(raw)
      this.sent.push(frame)
      if (frame.type === "init_root") setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify({ type: "ready" }) }), 0)
      // new_session 之后不回，占住闸门直到 timeoutMs
    }
    close() {
      this.readyState = 3
      setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
    }
  }
  const token = "gate.jwt.token"
  const gateKey = `${META.app_id}:${token.slice(-24)}`
  // app 池走注入 fetch，避免真实网络；池里只有 META 一个 app（MAX 未满时建站会 404，回落到 META 排队）
  const fetchImpl = async () => new Response(JSON.stringify({ apps: [META] }), { status: 200 })
  const first = codingChat({
    token,
    meta: META,
    messages: [{ role: "user", content: "hi" }],
    timeoutMs: 300,
    firstByteMs: 10_000,
    fetchImpl,
    WebSocketImpl: HangWS
  })
  await sleep(150) // 让第一个调用拿到闸门
  const second = await codingChat({
    token,
    meta: META,
    messages: [{ role: "user", content: "hi" }],
    timeoutMs: 300,
    firstByteMs: 10_000,
    gateWaitMs: 80,
    fetchImpl,
    WebSocketImpl: HangWS
  })
  assert.equal(second.ok, false)
  assert.equal(second.reason, "busy")
  assert.match(second.error, /排队/u)
  const firstResult = await first
  assert.equal(firstResult.ok, false)
  assert.equal(poolInternals.freeGates.has(gateKey), false, "结束后必须释放闸门")
})
