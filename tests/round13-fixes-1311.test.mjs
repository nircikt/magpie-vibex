// 1.3.11 功能完善 + 全面自检修复回归（全离线合成夹具，零真实网络）。
// 覆盖：能力位透传/不伪造 limit.output、兜底目录 KNOWN_NO_TOOLS、429 恒带 Retry-After、
// FREE_PROJECT_LIMIT_REACHED→404+kept、历史截断如实上报（vibex.truncated）、
// apps 列表 2s memo+单飞、POST 建 app 回完整 meta 不再回读、models 新过滤位、
// generate price-preview、纯 API Key 账号不列 free-*、LevelDB mtime 复用、
// API Key 被吊销自动重建一次。
import { strict as assert } from "node:assert"
import test, { beforeEach } from "node:test"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { toModelEntry, fetchCatalog, clearCatalogCache, createLoader } from "../src/llm.mjs"
import { modelEntries, freeCodingEntries } from "../src/models.mjs"
import { codingChat, fetchAppMetas, flattenMessages, flattenMessagesWithMeta, poolInternals } from "../src/ws-bridge.mjs"
import { buildTools, TOOL_DEFINITIONS } from "../src/tools.mjs"
import { createVibexPlugin } from "../src/plugin.mjs"
import { scanLocalTokens, fileScanInternals } from "../src/local-import.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const WEB_TOKEN = fakeJwt({ sub: "1234567", username: "fakeuser", exp: FUTURE })
const API_KEY = "rh-fake-api-key-0123456789abcdef"
const URL_CHAT = "https://llm.runninghub.cn/v1/chat/completions"
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })
const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix))

beforeEach(() => {
  poolInternals.appsMemo.clear()
  poolInternals.appsInflight.clear()
  clearCatalogCache()
})

// ---------------------------------------------------------------- 能力位透传

test("toModelEntry：video/document/audioOutput/web_search.enabled/structuredOutputs/contextCache 全透传", () => {
  const entry = toModelEntry({
    id: "fakevendor/fake-model-1",
    context_length: 200_000,
    capabilities: {
      tools: true, vision: true, video: true, document: true, audioInput: true, audioOutput: true,
      thinking: true, web_search: { enabled: true }, structuredOutputs: true, contextCache: true
    }
  }, "cn")
  assert.equal(entry.video, true)
  assert.equal(entry.document, true)
  assert.equal(entry.audioInput, true)
  assert.equal(entry.audioOutput, true)
  assert.equal(entry.reasoning, true)
  assert.equal(entry.webSearch, true)
  assert.equal(entry.structuredOutputs, true)
  assert.equal(entry.contextCache, true)
  assert.equal(entry.modalities.input.video, true)
  assert.equal(entry.modalities.input.pdf, true)
  assert.equal(entry.modalities.input.audio, true)
  assert.equal(entry.modalities.output.audio, true)
  assert.equal(entry.modalities.output.text, true)
})

test("toModelEntry：input_modalities/output_modalities 是权威位（布尔标志缺省也不漏）", () => {
  const entry = toModelEntry({
    id: "fakevendor/fake-model-2",
    capabilities: { input_modalities: ["text", "image", "pdf"], output_modalities: ["text", "image"] }
  }, "cn")
  assert.equal(entry.modalities.input.image, true)
  assert.equal(entry.modalities.input.pdf, true)
  assert.equal(entry.modalities.input.video, false)
  assert.equal(entry.modalities.output.image, true)
  assert.equal(entry.modalities.output.audio, false)
  assert.deepEqual(entry.inputModalities, ["text", "image", "pdf"])
})

test("modelEntries：不伪造 limit.output；tool_call 跟随目录 tools 位；modalities 五布尔齐全", () => {
  const entries = modelEntries({
    models: [toModelEntry({ id: "fakevendor/fake-model-3", context_length: 64_000, capabilities: { tools: false, vision: true } }, "cn")],
    region: "cn"
  })
  const entry = entries["fakevendor/fake-model-3"]
  assert.ok(entry, "目录模型必须有条目")
  assert.equal(entry.limit.context, 64_000)
  assert.equal(entry.limit.output, void 0, "上游没报输出上限就不许编造")
  assert.equal(entry.capabilities.toolcall, false, "provider.models 用 toolcall 键")
  for (const bit of ["text", "image", "audio", "video", "pdf"]) {
    assert.equal(typeof entry.capabilities.input[bit], "boolean")
    assert.equal(typeof entry.capabilities.output[bit], "boolean")
  }
  assert.equal(entry.capabilities.input.image, true)
})

test("freeCodingEntries：limit 只带 context，不编造 output 上限", () => {
  const entries = freeCodingEntries("cn")
  for (const entry of Object.values(entries)) {
    assert.ok(entry.limit.context > 0)
    assert.equal(entry.limit.output, undefined)
  }
})

test("兜底目录：doubao-seed-2.0-pro/lite 声明 tools:false（上游实测不支持）；其余保守可工具", async () => {
  const models = await fetchCatalog({ region: "cn", fetchImpl: async () => { throw new Error("synthetic offline") } })
  assert.equal(models[Symbol.for("magpie.fellBack")], true)
  const pro = models.find((m) => m.id === "bytedance/doubao-seed-2.0-pro")
  const lite = models.find((m) => m.id === "bytedance/doubao-seed-2.0-lite")
  assert.ok(pro && lite, "兜底表应含这两个 id")
  assert.equal(pro.tools, false)
  assert.equal(lite.tools, false)
  const other = models.find((m) => !m.id.includes("doubao-seed-2.0"))
  assert.equal(other.tools, true)
})

// ---------------------------------------------------------------- 网关错误契约

test("网关 429 上游没给 Retry-After：无 hint 透传路径也补 60s", async () => {
  const loader = createLoader({
    fetchImpl: async () => jsonRes({ error: { message: "rate limited, slow down" } }, 429)
  })
  const auth = await loader(async () => ({ key: API_KEY, metadata: {} }))
  const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "60")
})

test("网关 429 上游给了 Retry-After：原样透传不被覆盖", async () => {
  const loader = createLoader({
    fetchImpl: async () => jsonRes({ error: { message: "insufficient_quota" } }, 429, { "retry-after": "17" })
  })
  const auth = await loader(async () => ({ key: API_KEY, metadata: {} }))
  const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("retry-after"), "17")
})

test("免费通道 FREE_PROJECT_LIMIT_REACHED：404 + kept + hint 进正文（只搁置模型不标账号坏）", async () => {
  const loader = createLoader({
    bridge: async () => ({ ok: false, error: "FREE_PROJECT_LIMIT_REACHED", hint: "免费档项目数已达上限，请先删除不用的项目" })
  })
  const auth = await loader(async () => ({ access: WEB_TOKEN, metadata: {} }))
  const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 404)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.json()
  assert.match(body.error.message, /免费档项目数已达上限/u)
})

// ---------------------------------------------------------------- 历史截断如实上报

test("flattenMessagesWithMeta：短历史 truncatedChars=0；超限丢历史时带提示与字符数；flattenMessages 签名不变", () => {
  const short = flattenMessagesWithMeta([{ role: "user", content: "你好" }])
  assert.equal(short.truncatedChars, 0)
  assert.ok(short.prompt.includes("你好"))
  const long = "字".repeat(40_000)
  const messages = [
    { role: "user", content: long },
    { role: "assistant", content: long },
    { role: "user", content: "最新问题" }
  ]
  const meta = flattenMessagesWithMeta(messages)
  assert.ok(meta.truncatedChars > 0, "超限必须报丢弃字符数")
  assert.match(meta.prompt, /已丢弃最早的/u)
  assert.ok(meta.prompt.includes("最新问题"), "最新一条必须保留")
  assert.equal(typeof flattenMessages(messages), "string", "旧签名仍返回字符串")
  assert.equal(flattenMessages([]), "")
})

// 最小 FakeWS：prompt 后才吐 delta（历史污染帧在 prompt 前必须被丢弃）。
const deltaEvent = (text) => ({
  type: "claude_event",
  event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } }
})
const resultEvent = {
  type: "claude_event",
  event: { type: "result", subtype: "success", is_error: false, duration_ms: 10, num_turns: 1, session_id: "sess-fake", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 2 } }
}
class MiniWS {
  static instances = []
  constructor(url) {
    this.url = url
    this.sent = []
    this.readyState = 1
    MiniWS.instances.push(this)
    setTimeout(() => this.onopen?.(), 0)
  }
  emit(frame) {
    setTimeout(() => this.onmessage?.({ data: JSON.stringify(frame) }), 0)
  }
  send(raw) {
    const frame = JSON.parse(raw)
    this.sent.push(frame)
    if (frame.type === "init_root") this.emit({ type: "ready", cwd: "/workspace/app" })
    else if (frame.type === "new_session") this.emit({ type: "session_info", session_id: "sess-fake" })
    else if (frame.type === "prompt") {
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
      this.emit(deltaEvent("可"))
      this.emit(deltaEvent("用"))
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_stop" } } })
      this.emit(resultEvent)
    }
  }
  close() {
    this.readyState = 3
    setTimeout(() => this.onclose?.({ code: 1000 }), 0)
  }
}

const APP_META = {
  app_id: "app-fake-1",
  name: "fake",
  app_type: "web",
  image: "img:1",
  host_ip: "10.1.2.3",
  host_ports: { "80": 8080 },
  created_at: "2026-12-01T00:00:00Z",
  pocketbase_url: "https://pb.example"
}

test("codingChat：历史超限时结果带 truncated/truncatedChars；不超限不带", async () => {
  MiniWS.instances = []
  const long = "字".repeat(40_000)
  const truncated = await codingChat({
    token: fakeJwt({ sub: "2222222", username: "fakeuser", exp: FUTURE }),
    messages: [
      { role: "user", content: long },
      { role: "assistant", content: long },
      { role: "user", content: "最新问题" }
    ],
    timeoutMs: 6000,
    WebSocketImpl: MiniWS,
    fetchImpl: async () => jsonRes({ apps: [APP_META] })
  })
  assert.equal(truncated.ok, true, JSON.stringify(truncated))
  assert.equal(truncated.truncated, true)
  assert.ok(truncated.truncatedChars > 0)
  MiniWS.instances = []
  const clean = await codingChat({
    token: fakeJwt({ sub: "3333333", username: "fakeuser", exp: FUTURE }),
    messages: [{ role: "user", content: "你好" }],
    timeoutMs: 6000,
    WebSocketImpl: MiniWS,
    fetchImpl: async () => jsonRes({ apps: [APP_META] })
  })
  assert.equal(clean.ok, true)
  assert.equal(clean.truncated, undefined)
})

test("免费通道非流式：桥报截断时完成体带 vibex.truncated；流式 stop 帧同样带", async () => {
  const bridge = async () => ({ ok: true, text: "可用", truncated: true, truncatedChars: 12_345 })
  const loader = createLoader({ bridge })
  const auth = await loader(async () => ({ access: WEB_TOKEN, metadata: {} }))
  const plain = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(plain.status, 200)
  const body = await plain.json()
  assert.equal(body.vibex?.truncated, true)
  assert.equal(body.vibex?.truncatedChars, 12_345)
  const streamed = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "free-deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] }) })
  const text = await streamed.text()
  assert.ok(text.includes('"truncated":true'), "stop 帧必须带截断标记")
  assert.ok(text.trim().endsWith("data: [DONE]"))
})

// ---------------------------------------------------------------- apps 列表 memo + 单飞

test("fetchAppMetas：2s 内重复调用只打一次 GET；5 路并发共享单飞也只打一次", async () => {
  const token = fakeJwt({ sub: "4444444", username: "fakeuser", exp: FUTURE })
  let gets = 0
  const fetchImpl = async () => {
    gets += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return jsonRes({ apps: [APP_META] })
  }
  const first = await fetchAppMetas({ token, fetchImpl })
  const second = await fetchAppMetas({ token, fetchImpl })
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.equal(gets, 1, "memo 命中不得再发 GET")
  poolInternals.appsMemo.clear()
  const all = await Promise.all(Array.from({ length: 5 }, () => fetchAppMetas({ token, fetchImpl })))
  assert.ok(all.every((r) => r.ok))
  assert.equal(gets, 2, "并发 5 路只允许 1 次真实 GET")
})

test("codingChat 冷路径无 app：POST 回完整 meta 直接用，GET 只打 2 次（列表+池），不再回读第 3 次", async () => {
  MiniWS.instances = []
  const token = fakeJwt({ sub: "5555555", username: "fakeuser", exp: FUTURE })
  let gets = 0
  let posts = 0
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"
    if (String(url).endsWith("/apps") && method === "GET") {
      gets += 1
      return jsonRes({ apps: gets === 1 ? [] : [APP_META] })
    }
    if (String(url).endsWith("/apps") && method === "POST") {
      posts += 1
      return jsonRes(APP_META)
    }
    return jsonRes({})
  }
  const result = await codingChat({
    token,
    messages: [{ role: "user", content: "你好" }],
    timeoutMs: 8000,
    WebSocketImpl: MiniWS,
    fetchImpl
  })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(posts, 1)
  assert.equal(gets, 2, "建 app 后不得再补 GET；池拉取是第 2 次")
  assert.ok(MiniWS.instances[0].url.includes("app-fake-1"), "必须用 POST 回的 meta 直连（app-ws/<app_id>）")
})

// ---------------------------------------------------------------- models 工具新过滤位

test("models 工具：schema 声明五个新过滤位且 execute 真过滤", async () => {
  const props = TOOL_DEFINITIONS.models.args.properties
  for (const name of ["video", "document", "webSearch", "structuredOutputs", "contextCache"]) {
    assert.equal(props[name]?.type, "boolean", `schema 缺 ${name}`)
  }
  const catalog = {
    data: [
      { id: "fakevendor/vid", capabilities: { video: true, tools: true } },
      { id: "fakevendor/doc", capabilities: { document: true } },
      { id: "fakevendor/plain", capabilities: {} }
    ]
  }
  const dir = tempDir("vibex-r13-models-")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes(catalog) })
    const out = await tools.models.execute({ video: true })
    assert.equal(out.ok, true)
    assert.deepEqual(out.models.map((m) => m.id), ["fakevendor/vid"])
    const doc = await tools.models.execute({ document: true })
    assert.deepEqual(doc.models.map((m) => m.id), ["fakevendor/doc"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- generate price-preview

function keyStore() {
  const dir = tempDir("vibex-r13-key-")
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: API_KEY, metadata: {} } }))
  return dir
}

test("generate price-preview：打 /price-preview/<endpoint>，只读报价不建任务；失败不阻塞且带 note", async () => {
  const dir = keyStore()
  try {
    const seen = []
    const fetchImpl = async (input, init = {}) => {
      const url = String(input?.url ?? input)
      seen.push(`${init.method || "GET"} ${url}`)
      if (url.includes("/price-preview/")) {
        return jsonRes({ code: 0, data: { estimatedPrice: 0.12, estimatedPoint: 12, currency: "CNY", priceText: "0.12 元", freeLimit: false, isFreeThisCall: false } })
      }
      return jsonRes({ code: 0, data: {} })
    }
    const tools = buildTools({ directory: dir, fetchImpl })
    const out = await tools.generate.execute({ action: "price-preview", endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.estimatedPrice, 0.12)
    assert.equal(out.estimatedPoint, 12)
    assert.equal(out.currency, "CNY")
    assert.ok(seen.every((line) => line.includes("/price-preview/")), "预览绝不能打到 submit endpoint")
    assert.ok(seen.every((line) => line.startsWith("POST")))
    // 失败路径：502 → ok:false + note，不抛不重试
    const bad = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: 502, msg: "bad gateway" }, 502) })
    const fail = await bad.generate.execute({ action: "price-preview", endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(fail.ok, false)
    assert.match(String(fail.note), /不影响 submit/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate schema：action 枚举含 price-preview", () => {
  const enumValues = TOOL_DEFINITIONS.generate.args.properties.action.enum
  assert.ok(enumValues.includes("price-preview"))
})

// ---------------------------------------------------------------- 纯 API Key 账号不列 free-*

test("provider.models：纯 API Key 账号不展开 free-*；有网页令牌/无账号时保留", async () => {
  const dir = tempDir("vibex-r13-plugin-")
  const prevStore = process.env.VIBEX_AUTH_STORE
  process.env.VIBEX_AUTH_STORE = join(dir, "plugin-auth.json")
  try {
    const plugin = createVibexPlugin({ directory: dir, fetch: async () => { throw new Error("synthetic offline") } })
    writeFileSync(process.env.VIBEX_AUTH_STORE, JSON.stringify({ vibex: { key: API_KEY, metadata: {} } }))
    const pureKey = await plugin.provider.models({}, {})
    assert.ok(!Object.keys(pureKey).some((id) => id.startsWith("free-")), "纯 API Key 账号不该列必 404 的 free-*")
    writeFileSync(process.env.VIBEX_AUTH_STORE, JSON.stringify({ vibex: { key: WEB_TOKEN, metadata: { vibexToken: WEB_TOKEN, userId: "1234567" } } }))
    const web = await plugin.provider.models({}, {})
    assert.ok(Object.keys(web).some((id) => id.startsWith("free-")))
    writeFileSync(process.env.VIBEX_AUTH_STORE, "{}")
    const fresh = await plugin.provider.models({}, {})
    assert.ok(Object.keys(fresh).some((id) => id.startsWith("free-")), "首装无账号保持可选项")
  } finally {
    if (prevStore === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = prevStore
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- LevelDB mtime 复用

test("scanLocalTokens：文件未变复用上次命中；内容改写（ctime 变）立刻重读（1.3.12 判据收紧）", () => {
  const root = tempDir("vibex-r13-leveldb-")
  try {
    const leveldb = join(root, "Default", "Local Storage", "leveldb")
    mkdirSync(leveldb, { recursive: true })
    const file = join(leveldb, "000001.log")
    const tokenA = fakeJwt({ sub: "1111111", username: "fakeuser", exp: FUTURE })
    const tokenB = fakeJwt({ sub: "9999999", username: "fakeuser", exp: FUTURE })
    assert.equal(tokenA.length, tokenB.length, "夹具需等长才能做同 size 探针")
    const content = (token) => `https://www.runninghub.cn\x00\x00Rh-Accesstoken\x00\x00${token}`
    writeFileSync(file, content(tokenA), "latin1")
    // Windows NTFS mtime 有亚毫秒精度：先钉到整秒，后面才能精确还原（否则 Date 毫秒截断造成假 miss）。
    const fixed = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000)
    utimesSync(file, fixed, fixed)
    const roots = [["FakeBrowser", root]]
    const first = scanLocalTokens({ roots })
    assert.ok(first.some((hit) => hit.token === tokenA))
    const entryAfterFirst = fileScanInternals.FILE_SCAN_CACHE.get(file)
    assert.ok(entryAfterFirst, "首扫必须写入 memo")
    // 文件未变：再扫一轮，memo 条目必须是同一个对象（证明没有重读重建）。
    const again = scanLocalTokens({ roots })
    assert.ok(again.some((hit) => hit.token === tokenA))
    assert.strictEqual(fileScanInternals.FILE_SCAN_CACHE.get(file), entryAfterFirst, "未变文件必须复用 memo 条目")
    // 1.3.12：同 mtime+size 改写但 ctime 变（内核每次写必更新）——旧判据会误复用旧令牌，
    // 新判据（对齐 json-cache.sameFile：mtime+size+ctime+ino）必须重读拿到新令牌。
    writeFileSync(file, content(tokenB), "latin1")
    utimesSync(file, fixed, fixed)
    const rewritten = scanLocalTokens({ roots })
    assert.ok(rewritten.some((hit) => hit.token === tokenB), "ctime 变化必须重读（同 mtime+size 不够）")
    assert.ok(!rewritten.some((hit) => hit.token === tokenA))
    // mtime 前进：同样立刻重读。
    const later = new Date(fixed.getTime() + 5_000)
    utimesSync(file, later, later)
    const fresh = scanLocalTokens({ roots })
    assert.ok(fresh.some((hit) => hit.token === tokenB), "文件变了必须重读")
  } finally {
    fileScanInternals.FILE_SCAN_CACHE.clear()
    rmSync(root, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- API Key 吊销自愈

test("网关 401 APIKEY_USER_NOT_FOUND：有网页令牌时清缓存重建 key 并重发一次成功", async () => {
  const dir = tempDir("vibex-r13-rebuild-")
  try {
    let chatCalls = 0
    let creates = 0
    const NEW_KEY = "rh-fake-new-key-fedcba9876543210"
    const fetchImpl = async (input, init = {}) => {
      const url = String(input?.url ?? input)
      if (url.includes("/apiKey/createConsumer")) {
        creates += 1
        return jsonRes({ code: 0, data: NEW_KEY })
      }
      if (url.includes("/chat/completions")) {
        chatCalls += 1
        const auth = new Headers(init.headers).get("authorization") || ""
        if (auth.includes(NEW_KEY)) {
          return jsonRes({ id: "c1", created: 1, model: "glm-5.2", choices: [{ index: 0, message: { role: "assistant", content: "重建后成功" }, finish_reason: "stop" }] })
        }
        return jsonRes({ error: { message: "APIKEY_USER_NOT_FOUND" } }, 401)
      }
      return jsonRes({})
    }
    const loader = createLoader({ directory: dir, fetchImpl })
    const auth = await loader(async () => ({ key: API_KEY, metadata: { vibexToken: WEB_TOKEN, userId: "1234567" } }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 200, await res.clone().text())
    assert.equal((await res.json()).choices[0].message.content, "重建后成功")
    assert.equal(creates, 1, "只重建一次")
    assert.equal(chatCalls, 2, "401 被拒未执行，重发一次安全")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("网关 401 吊销且上游 key 仍在（301 只回掩码）：401 + kept + reset 指引，不标账号死", async () => {
  const dir = tempDir("vibex-r13-rebuild301-")
  try {
    const fetchImpl = async (input) => {
      const url = String(input?.url ?? input)
      if (url.includes("/apiKey/createConsumer")) return jsonRes({ code: 301, msg: "PARAMS_INVALID" })
      if (url.includes("/chat/completions")) return jsonRes({ error: { message: "APIKEY_USER_NOT_FOUND" } }, 401)
      return jsonRes({})
    }
    const loader = createLoader({ directory: dir, fetchImpl })
    const auth = await loader(async () => ({ key: API_KEY, metadata: { vibexToken: WEB_TOKEN, userId: "1234567" } }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    const body = await res.json()
    assert.equal(body.error.code, "vibex_api_key_revoked")
    assert.match(body.error.message, /reset/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})