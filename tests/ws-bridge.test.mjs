import { strict as assert } from "node:assert"
import test, { beforeEach } from "node:test"

import { codingChat, fetchAppMeta, flattenMessages, poolInternals, runCodingPrompt, switchCodingModel } from "../src/ws-bridge.mjs"

// 1.3.11：fetchAppMetas 有 2s memo + 单飞；各用例夹具不同，逐用例清掉避免跨用例串缓存。
beforeEach(() => {
  poolInternals.appsMemo.clear()
  poolInternals.appsInflight.clear()
})

const TOKEN = "fake.jwt.token"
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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const deltaEvent = (text) => ({
  type: "claude_event",
  event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }
})
const resultEvent = {
  type: "claude_event",
  event: {
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 1234,
    num_turns: 1,
    session_id: "sess-abc",
    total_cost_usd: 0,
    usage: { input_tokens: 10, output_tokens: 168, cache_read_input_tokens: 0 }
  }
}

// 假 WebSocket：构造即异步 onopen；send 记录帧并按脚本回 ready / session_info / 输出。
class FakeWS {
  static script = "ok"
  static instances = []
  static reset(script) {
    FakeWS.script = script
    FakeWS.instances = []
  }

  constructor(url, options) {
    this.url = url
    this.options = options
    this.sent = []
    this.readyState = 1
    this.closed = false
    FakeWS.instances.push(this)
    setTimeout(() => this.onopen && this.onopen(), 0)
  }

  emit(frame) {
    setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(frame) }), 0)
  }

  send(raw) {
    const frame = JSON.parse(raw)
    this.sent.push(frame)
    if (frame.type === "init_root") {
      // 历史回放阶段混进来的 claude_event：prompt 之前必须被忽略
      this.emit(deltaEvent("历史污染"))
      this.emit({ type: "ready", cwd: "/workspace/app" })
    } else if (frame.type === "new_session") {
      if (FakeWS.script !== "no-session") this.emit({ type: "session_info", session_id: "sess-abc" })
    } else if (frame.type === "prompt") {
      this.promptCount = (this.promptCount || 0) + 1
      if (FakeWS.script === "ok" || (FakeWS.script === "busy" && this.promptCount > 1)) {
        this.runOkScript()
      } else if (FakeWS.script === "assistant") {
        this.emit({
          type: "claude_event",
          event: { type: "assistant", message: { content: [{ type: "text", text: "兜底" }] } }
        })
        this.emit(resultEvent)
      } else if (FakeWS.script === "multimsg") {
        this.runMultiMsgScript()
      } else if (FakeWS.script === "quota") {
        this.emit({ type: "error", message: "FREE_LLM_QUOTA_EXCEEDED: daily free quota used up" })
      } else if (FakeWS.script === "error") {
        this.emit({ type: "error", message: "boom from server" })
      } else if (FakeWS.script === "busy" && this.promptCount === 1) {
        this.emit({ type: "error", code: "SOURCE_TURN_RUNNING", message: "上一轮对话仍在进行中，请等本轮完成后再发送" })
      } else if (FakeWS.script === "appdeleting") {
        if (FakeWS.instances.length === 1) this.emit({ type: "error", message: "APP_DELETING" })
        else this.runOkScript()
      } else if (FakeWS.script === "modelunsupported") {
        if (FakeWS.instances.length === 1) this.emit({ type: "error", message: "API Error: 400 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED" })
        else this.runOkScript()
      }
      // hang / no-session：prompt 后不回任何帧，供 abort / 超时场景
    }
  }

  runOkScript() {
    this.emit({ type: "history_start" })
    this.emit({ type: "history_user", text: "旧问题" })
    this.emit({ type: "history_end" })
    this.emit({ type: "done" }) // done 不是本轮结束标志
    // 实测：服务端会把上一回合整段回答作为游离 delta 重放（无块 framing），必须丢弃
    this.emit(deltaEvent("上一回合的旧答案"))
    this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
    this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } } })
    this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
    this.emit(deltaEvent("可"))
    this.emit(deltaEvent("用"))
    this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_stop" } } })
    this.emit(resultEvent)
  }

  close() {
    this.readyState = 3
    this.closed = true
    setTimeout(() => this.onclose && this.onclose({ code: 1000 }), 0)
  }

  // 一个回合里两条 assistant 文本消息（两次 message_start）：turnText 必须跨消息累计。
  runMultiMsgScript() {
    const msg = (text) => {
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
      this.emit(deltaEvent(text))
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_stop" } } })
    }
    msg("第一段")
    msg("第二段")
    this.emit(resultEvent)
  }
}

async function waitFor(check, tries = 200) {
  for (let index = 0; index < tries; index += 1) {
    if (check()) return
    await sleep(5)
  }
  throw new Error("waitFor 超时")
}

test("正常流：init_root 带 meta，new_session 先于 prompt，delta 拼接与 usage 透传", async () => {
  FakeWS.reset("ok")
  const deltas = []
  const result = await runCodingPrompt({
    token: TOKEN,
    meta: META,
    text: "只回复两个字：可用",
    timeoutMs: 5000,
    onDelta: (chunk) => deltas.push(chunk),
    WebSocketImpl: FakeWS
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "可用")
  assert.deepEqual(deltas, ["可", "用"])
  assert.equal(result.usage.output_tokens, 168)
  assert.equal(result.sessionId, "sess-abc")
  assert.equal(result.costUsd, 0)
  assert.equal(result.durationMs, 1234)

  const ws = FakeWS.instances[0]
  assert.equal(ws.url, "wss://vibex.runninghub.cn/app-ws/app-1/ws")
  assert.match(ws.options.headers.Cookie, /Rh-Accesstoken=fake\.jwt\.token/u)
  assert.equal(ws.options.headers.Origin, "https://vibex.runninghub.cn")

  const types = ws.sent.map((frame) => frame.type)
  const initRoot = ws.sent.find((frame) => frame.type === "init_root")
  assert.equal(initRoot.cwd, "/workspace/app")
  assert.equal(initRoot.meta.app_id, "app-1")
  assert.equal(initRoot.meta.host_ip, "10.1.2.3")
  assert.deepEqual(initRoot.meta.host_ports, META.host_ports)
  assert.ok(types.indexOf("new_session") < types.indexOf("prompt"), "new_session 必须在 prompt 之前")
  const prompt = ws.sent.find((frame) => frame.type === "prompt")
  assert.equal(prompt.text, "只回复两个字：可用")
  assert.equal(prompt.permission_mode, "dontAsk")
  assert.equal(ws.closed, true)
})

test("assistant 兜底：没有任何 delta 时用 assistant.message.content 文本", async () => {
  FakeWS.reset("assistant")
  const result = await runCodingPrompt({ token: TOKEN, meta: META, text: "hi", timeoutMs: 5000, WebSocketImpl: FakeWS })
  assert.equal(result.ok, true)
  assert.equal(result.text, "兜底")
})

test("多文本消息回合：turnText 跨 message_start 累计，不重置不重复（兜底补发只补尾巴）", async () => {
  FakeWS.reset("multimsg")
  const deltas = []
  const result = await runCodingPrompt({
    token: TOKEN,
    meta: META,
    text: "hi",
    timeoutMs: 5000,
    onDelta: (chunk) => deltas.push(chunk),
    WebSocketImpl: FakeWS
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "第一段第二段")
  assert.deepEqual(deltas, ["第一段", "第二段"])
})

test("error 帧：FREE_LLM_QUOTA_EXCEEDED 原样透传并带额度 hint", async () => {
  FakeWS.reset("quota")
  const result = await runCodingPrompt({ token: TOKEN, meta: META, text: "hi", timeoutMs: 5000, WebSocketImpl: FakeWS })
  assert.equal(result.ok, false)
  assert.match(result.error, /FREE_LLM_QUOTA_EXCEEDED/u)
  assert.match(result.hint, /今日免费额度已用完/u)
  assert.equal(FakeWS.instances[0].closed, true)
})

test("error 帧：普通服务端错误不带额度 hint", async () => {
  FakeWS.reset("error")
  const result = await runCodingPrompt({ token: TOKEN, meta: META, text: "hi", timeoutMs: 5000, WebSocketImpl: FakeWS })
  assert.equal(result.ok, false)
  assert.match(result.error, /boom from server/u)
  assert.equal(result.hint, undefined)
})

test("abort：发过 cancel 帧，ok:false，连接关闭", async () => {
  FakeWS.reset("hang")
  const controller = new AbortController()
  const pending = runCodingPrompt({
    token: TOKEN,
    meta: META,
    text: "hi",
    timeoutMs: 30_000,
    signal: controller.signal,
    WebSocketImpl: FakeWS
  })
  const ws = FakeWS.instances[0]
  await waitFor(() => ws.sent.some((frame) => frame.type === "prompt"))
  controller.abort()
  const result = await pending
  assert.equal(result.ok, false)
  assert.equal(result.error, "已取消")
  assert.ok(ws.sent.some((frame) => frame.type === "cancel"), "必须发过 cancel")
  assert.equal(ws.closed, true)
})

test("signal 已 aborted：直接失败，不建连接", async () => {
  FakeWS.reset("ok")
  const controller = new AbortController()
  controller.abort()
  const result = await runCodingPrompt({ token: TOKEN, meta: META, text: "hi", signal: controller.signal, WebSocketImpl: FakeWS })
  assert.equal(result.ok, false)
  assert.equal(result.error, "已取消")
  assert.equal(FakeWS.instances.length, 0)
})

test("超时：发 cancel 并返回 超时", async () => {
  FakeWS.reset("hang")
  const result = await runCodingPrompt({ token: TOKEN, meta: META, text: "hi", timeoutMs: 80, WebSocketImpl: FakeWS })
  assert.equal(result.ok, false)
  assert.equal(result.error, "超时")
  const ws = FakeWS.instances[0]
  assert.ok(ws.sent.some((frame) => frame.type === "cancel"))
  assert.equal(ws.closed, true)
})

test("meta 校验：缺 app_id / host_ip 按服务端同款文案报错", async () => {
  FakeWS.reset("ok")
  const noApp = await runCodingPrompt({ token: TOKEN, meta: { ...META, app_id: "" }, text: "hi", WebSocketImpl: FakeWS })
  assert.equal(noApp.ok, false)
  assert.match(noApp.error, /meta\.app_id is required/u)
  const noIp = await runCodingPrompt({ token: TOKEN, meta: { ...META, host_ip: "" }, text: "hi", WebSocketImpl: FakeWS })
  assert.equal(noIp.ok, false)
  assert.match(noIp.error, /meta\.host_ip required/u)
  assert.equal(FakeWS.instances.length, 0)
})

test("flattenMessages：system 最前 + 多轮交替 + 数组 content 拍平", () => {
  const messages = [
    { role: "system", content: "你是编码助手" },
    { role: "user", content: "你好" },
    { role: "assistant", content: [{ type: "text", text: "你好！" }] },
    { role: "user", content: [{ type: "text", text: "写个" }, { type: "image_url", image_url: { url: "x" } }, { type: "text", text: "贪吃蛇" }] }
  ]
  assert.equal(
    flattenMessages(messages),
    "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。\n\n系统要求：\n你是编码助手\n\n对话历史：\n用户：你好\n助手：你好！\n\n用户：写个贪吃蛇\n[以下消息原含 1 个非文本块（图片/音频等），免费编码通道只支持文本，已忽略]"
  )
  // 1.3.4：纯图片消息不再整条消失（旧写法 contentText 返回 ""，本轮问题被静默跳过）
  assert.match(flattenMessages([{ role: "user", content: [{ type: "image_url", image_url: { url: "x" } }] }]), /用户：\[以下消息原含 1 个非文本块/u)
  assert.equal(flattenMessages([{ role: "user", content: "hi" }]), "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。\n\n用户：hi")
  assert.equal(flattenMessages([]), "")
  assert.equal(flattenMessages([{ role: "assistant", content: "x" }]), "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。\n\n对话历史：\n助手：x")
})

test("fetchAppMeta：取第一个 app 组装 meta；空 apps 给建站指引", async () => {
  let seen = null
  const fetchImpl = async (url, init) => {
    seen = { url, init }
    return new Response(JSON.stringify({ apps: [META] }), { status: 200 })
  }
  const result = await fetchAppMeta({ token: TOKEN, fetchImpl })
  assert.equal(result.ok, true)
  assert.deepEqual(result.meta, { ...META, running: false })
  assert.equal(seen.url, "https://vibex.runninghub.cn/vc/api/apps")
  assert.equal(seen.init.headers.Authorization, `Bearer ${TOKEN}`)

  // 1.3.11：fetchAppMetas 有 2s memo——第二段用不同上游夹具前先作废（等价于 memo 过期）。
  const { poolInternals } = await import("../src/ws-bridge.mjs")
  poolInternals.appsMemo.clear()
  const empty = await fetchAppMeta({ token: TOKEN, fetchImpl: async () => new Response(JSON.stringify({ apps: [] }), { status: 200 }) })
  assert.equal(empty.ok, false)
  assert.match(empty.error, /vibex\.runninghub\.cn/u)
})

test("switchCodingModel：PATCH llm-provider，body 带 llm_test:false；200 信封业务码归一", async () => {
  let seen = null
  const ok = await switchCodingModel({
    token: TOKEN,
    appId: "app-1",
    providerId: "free-qwen-3.8-flash-next",
    fetchImpl: async (url, init) => {
      seen = { url, init }
      return new Response("{}", { status: 200 })
    }
  })
  assert.equal(ok.ok, true)
  assert.equal(seen.url, "https://vibex.runninghub.cn/vc/api/apps/app-1/llm-provider")
  assert.equal(seen.init.method, "PATCH")
  assert.deepEqual(JSON.parse(seen.init.body), { provider_id: "free-qwen-3.8-flash-next", llm_test: false })

  const biz = await switchCodingModel({
    token: TOKEN,
    appId: "app-1",
    providerId: "0",
    fetchImpl: async () => new Response(JSON.stringify({ code: 403, msg: "TOKEN_MISSION" }), { status: 200 })
  })
  assert.equal(biz.ok, false)
  assert.match(biz.error, /TOKEN_MISSION/u)
})

test("codingChat：meta 缺省自动 fetchAppMeta，messages 拍平后进 prompt", async () => {
  FakeWS.reset("ok")
  const result = await codingChat({
    token: TOKEN,
    messages: [{ role: "user", content: "只回复两个字：可用" }],
    timeoutMs: 5000,
    WebSocketImpl: FakeWS,
    fetchImpl: async () => new Response(JSON.stringify({ apps: [META] }), { status: 200 })
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "可用")
  const prompt = FakeWS.instances[0].sent.find((frame) => frame.type === "prompt")
  assert.equal(prompt.text, "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。\n\n用户：只回复两个字：可用")
})

test("app 回合锁被占用（SOURCE_TURN_RUNNING）：不报错，等空闲重发 prompt 后成功", async () => {
  FakeWS.reset("busy")
  const result = await codingChat({
    token: TOKEN,
    messages: [{ role: "user", content: "只回复两个字：可用" }],
    timeoutMs: 8000,
    WebSocketImpl: FakeWS,
    fetchImpl: async () => new Response(JSON.stringify({ apps: [META] }), { status: 200 })
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "可用")
  const prompts = FakeWS.instances[0].sent.filter((frame) => frame.type === "prompt")
  assert.ok(prompts.length >= 2, "被拒后必须重发 prompt")
})

test("APP_DELETING：丢 meta 缓存、重取新 app 并重试成功", async () => {
  FakeWS.reset("appdeleting")
  let gets = 0
  const fetchImpl = async (url, init = {}) => {
    if (String(url).endsWith("/apps") && (init.method || "GET") === "GET") {
      gets += 1
      const app = gets === 1 ? META : { ...META, app_id: "app-2" }
      return new Response(JSON.stringify({ apps: [app] }), { status: 200 })
    }
    return new Response(JSON.stringify({ app_id: "app-2" }), { status: 200 })
  }
  const result = await codingChat({
    token: `${TOKEN}.deleting`,
    messages: [{ role: "user", content: "只回复两个字：可用" }],
    timeoutMs: 8000,
    WebSocketImpl: FakeWS,
    fetchImpl
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "可用")
  assert.ok(FakeWS.instances.length >= 2, "必须用新 app 重连重试")
})

test("账号下没有 app：自动创建默认项目后再对话", async () => {
  FakeWS.reset("ok")
  let gets = 0
  let created = 0
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"
    if (String(url).endsWith("/apps") && method === "GET") {
      gets += 1
      return new Response(JSON.stringify({ apps: gets === 1 ? [] : [META] }), { status: 200 })
    }
    if (String(url).endsWith("/apps") && method === "POST") {
      created += 1
      return new Response(JSON.stringify({ app_id: "app-new" }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 })
  }
  const result = await codingChat({
    token: `${TOKEN}.autocreate`,
    messages: [{ role: "user", content: "只回复两个字：可用" }],
    timeoutMs: 8000,
    WebSocketImpl: FakeWS,
    fetchImpl
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(created, 1, "必须自动创建一次项目")
})

test("MODEL_UNSUPPORTED：llm_test:true 激活模型路由后重试成功", async () => {
  FakeWS.reset("modelunsupported")
  const patches = []
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"
    if (String(url).endsWith("/apps") && method === "GET") {
      return new Response(JSON.stringify({ apps: [META] }), { status: 200 })
    }
    if (String(url).includes("/llm-provider") && method === "PATCH") {
      patches.push(JSON.parse(init.body))
      return new Response(JSON.stringify({ code: 0 }), { status: 200 })
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200 })
  }
  const result = await codingChat({
    token: `${TOKEN}.unsupported`,
    providerId: "free-qwen-3.8-max",
    messages: [{ role: "user", content: "只回复两个字：可用" }],
    timeoutMs: 8000,
    WebSocketImpl: FakeWS,
    fetchImpl
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.text, "可用")
  assert.ok(patches.some((body) => body.llm_test === true), "必须用 llm_test:true 激活一次")
})