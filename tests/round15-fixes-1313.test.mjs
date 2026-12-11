// 1.3.13 第十三轮全面自检回归（全离线合成夹具，零真实网络）。
// 覆盖：流式/生成审计 9 项 + 站点客户端/只读工具审计 13 项 + lead 自审 1 项。
import { strict as assert } from "node:assert"
import test, { beforeEach } from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLoader } from "../src/llm.mjs"
import { buildTools, clearGalleryCache } from "../src/tools.mjs"
import { createVibexClient } from "../src/vibex.mjs"
import { tenantOf } from "../src/auth.mjs"
import {
  fetchAppMetas,
  invalidateAppsCache,
  flattenMessagesWithMeta,
  runCodingPrompt,
  poolInternals
} from "../src/ws-bridge.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const WEB = fakeJwt({ sub: "1234567", username: "fakeuser", exp: Math.floor(Date.now() / 1000) + 86400 })
const WEB_A = fakeJwt({ sub: "9000001", exp: Math.floor(Date.now() / 1000) + 86400 })
const WEB_B = fakeJwt({ sub: "9000002", exp: Math.floor(Date.now() / 1000) + 86400 })
const API_KEY = "rh-fake-synthetic-key-0123456789abcdef"
const URL_CHAT = "https://llm.runninghub.cn/v1/chat/completions"
const jr = (p, s = 200) => new Response(JSON.stringify(p), { status: s, headers: { "content-type": "application/json" } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r15-"))
const APPS_PAYLOAD = { apps: [{ app_id: "app-fake-1", name: "n", status_cached: "running", host_ip: "10.1.2.3", host_ports: "8080" }] }
const META = { app_id: "app-r15", host_ip: "10.1.2.3", host_ports: "8080" }
const authStore = (dir, token = WEB) =>
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: "1234567" } } }))
const noRefresh = async () => ({ ok: false })
// 挂死但尊重 abort 的假 fetch（http.request 的超时靠 abort 收口，假 fetch 必须响应 signal）
const hangFetch = (input, init = {}) =>
  new Promise((_, reject) => {
    const sig = init.signal
    if (sig?.aborted) return reject(Object.assign(new Error("已取消"), { name: "AbortError" }))
    sig?.addEventListener?.("abort", () => reject(Object.assign(new Error("已取消"), { name: "AbortError" })), { once: true })
  })

beforeEach(() => {
  poolInternals.appsMemo.clear()
  poolInternals.appsInflight.clear()
  poolInternals.appPoolCache.clear()
  poolInternals.metaCache.clear()
  poolInternals.appCooldowns.clear()
  globalThis.__magpieVibexAppsEpoch?.clear()
  clearGalleryCache()
})

// ---------------------------------------------------------------- 流式/生成审计

test("duck-signal 只有 addEventListener 没有 removeEventListener：必须正常 settle（修前永久挂死）", async () => {
  const fetchImpl = async () => { await sleep(20); return jr(APPS_PAYLOAD) }
  const duck = { aborted: false, addEventListener() {} } // 无 removeEventListener
  const result = await fetchAppMetas({ token: WEB, fetchImpl, signal: duck, timeoutMs: 5_000 })
  assert.equal(result.ok, true, `duck-signal 不得挂死：${JSON.stringify(result)}`)
})

test("duck-signal 仅有 aborted 字段：不得同步抛（修前 addEventListener is not a function）", async () => {
  const fetchImpl = async () => jr(APPS_PAYLOAD)
  const result = await fetchAppMetas({ token: WEB, fetchImpl, signal: { aborted: false }, timeoutMs: 5_000 })
  assert.equal(result.ok, true)
})

test("SSE 紧凑 data:[DONE]（冒号后无空格）正常完成，不误报 truncated", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    const enc = new TextEncoder()
    const loader = createLoader({
      directory: dir,
      fetchImpl: async () => {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"可用"}}]}\n\ndata:[DONE]\n\n'))
            c.close()
          }
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
    })
    const auth = await loader(async () => ({ key: API_KEY }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }) })
    const text = await res.text()
    assert.ok(!text.includes("vibex_gateway_truncated"), `紧凑 [DONE] 不应误报截断：${text.slice(-200)}`)
    assert.ok(text.includes("[DONE]"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("200 信封藏 code 401：与 HTTP 401 同口径恒带 X-Magpie-Sign-In: kept", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    const loader = createLoader({ directory: dir, fetchImpl: async () => jr({ code: 401, msg: "unauthorized" }) })
    const auth = await loader(async () => ({ key: API_KEY }))
    const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", messages: [] }) })
    assert.equal(res.status, 401)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept", "纯 key 账号裸 401 会被宿主标死")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// busy 重发后上游彻底沉默：硬定时器到点 reason:busy（修前拖到空闲看门狗 60s）
class BusySilentWS {
  constructor() { this.readyState = 1; this.sent = []; this.promptCount = 0; setTimeout(() => this.onopen && this.onopen(), 0) }
  emit(f) { setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(f) }), 0) }
  send(raw) {
    const f = JSON.parse(raw); this.sent.push(f)
    if (f.type === "init_root") this.emit({ type: "ready" })
    else if (f.type === "new_session") this.emit({ type: "session_info", session_id: "s" })
    else if (f.type === "prompt") {
      this.promptCount += 1
      if (this.promptCount === 1) this.emit({ type: "error", code: "SOURCE_TURN_RUNNING", message: "上一轮对话仍在进行中" })
    }
  }
  close() { this.readyState = 3 }
}

test("busy 上限硬定时器：重发后沉默到 busyWaitMs 即 reason:busy，不拖到空闲看门狗", async () => {
  const startedAt = Date.now()
  const result = await runCodingPrompt({
    token: "r15-busy-hard", meta: META, text: "hi",
    timeoutMs: 5_000, busyWaitMs: 200, idleTimeoutMs: 5_000, firstByteMs: 5_000,
    WebSocketImpl: BusySilentWS
  })
  const elapsed = Date.now() - startedAt
  assert.equal(result.ok, false)
  assert.equal(result.reason, "busy", `应按 busy 收口：${JSON.stringify(result)}`)
  assert.ok(elapsed < 1_500, `硬定时器应在 ~200ms 收口，实际 ${elapsed}ms`)
})

// busy 重发后 framing 到达（回合真开始）再沉默到 idle 超时：记 20s busy 冷却而非 90s
class BusyFramingWS {
  constructor() { this.readyState = 1; this.sent = []; this.promptCount = 0; setTimeout(() => this.onopen && this.onopen(), 0) }
  emit(f) { setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(f) }), 0) }
  send(raw) {
    const f = JSON.parse(raw); this.sent.push(f)
    if (f.type === "init_root") this.emit({ type: "ready" })
    else if (f.type === "new_session") this.emit({ type: "session_info", session_id: "s" })
    else if (f.type === "prompt") {
      this.promptCount += 1
      if (this.promptCount === 1) this.emit({ type: "error", code: "SOURCE_TURN_RUNNING", message: "上一轮对话仍在进行中" })
      else this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
    }
  }
  close() { this.readyState = 3 }
}

test("busy 后沉默超时且从未吐 delta：记 20s busy 冷却（修前一律 90s 过度惩罚）", async () => {
  const token = "r15-cooldown"
  const key = poolInternals.accountKeyOf(token)
  const result = await runCodingPrompt({
    token, meta: { ...META, app_id: "app-r15-cd" }, text: "hi",
    timeoutMs: 15_000, busyWaitMs: 10_000, idleTimeoutMs: 3_000, firstByteMs: 10_000,
    WebSocketImpl: BusyFramingWS
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "timeout")
  const left = poolInternals.cooledUntil("app-r15-cd", key) - Date.now()
  assert.ok(left > 15_000 && left <= 21_000, `应为 ~20s busy 冷却，实际剩余 ${left}ms`)
})

test("flatten 第二遍兜底再丢历史时 truncatedChars 不欠计（恒等式扫描）+ 提示头原子 + 总长上限", () => {
  const MARKER = /\[提示：对话历史超出本通道上限，已丢弃最早的 (\d+) 字符\]\n/u
  for (const s of [59_700, 59_750, 59_800, 59_850, 59_900, 59_950]) {
    const turns = []
    for (let i = 0; i < 40; i += 1) turns.push({ role: i % 2 === 0 ? "user" : "assistant", text: "H".repeat(20_000) })
    const histPart = `对话历史：\n${turns.map((t) => `${t.role === "user" ? "用户" : "助手"}：${t.text}`).join("\n")}`
    const messages = [
      { role: "system", content: "S".repeat(s) },
      ...turns.map((t) => ({ role: t.role, content: t.text })),
      { role: "user", content: "Q".repeat(40) }
    ]
    const { prompt, truncatedChars } = flattenMessagesWithMeta(messages)
    assert.ok(prompt.length <= 60_000, `sys=${s} 总长 ${prompt.length} 超限`)
    const m = prompt.match(MARKER)
    if (m) {
      const boundary = prompt.lastIndexOf("\n\n用户：")
      assert.ok(boundary > m.index, `sys=${s} 本轮问题必须保留`)
      const retained = prompt.slice(m.index + m[0].length, boundary)
      assert.equal(truncatedChars, histPart.length - retained.length, `sys=${s} 丢弃计数欠计`)
      assert.equal(Number(m[1]), truncatedChars, `sys=${s} 提示头文案与元数据不一致`)
    } else {
      // 提示头整段丢弃：全部历史都没了，计数必须等于整段历史长度
      assert.equal(truncatedChars, histPart.length, `sys=${s} 整段丢弃计数不符`)
    }
    if (prompt.includes("[提示：")) assert.ok(MARKER.test(prompt), `sys=${s} 提示头不得腰斩`)
  }
})

class BillingWS {
  constructor() { this.readyState = 1; this.sent = []; setTimeout(() => this.onopen && this.onopen(), 0) }
  emit(f) { setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(f) }), 0) }
  send(raw) {
    const f = JSON.parse(raw); this.sent.push(f)
    if (f.type === "init_root") this.emit({ type: "ready" })
    else if (f.type === "new_session") this.emit({ type: "session_info", session_id: "s" })
    else if (f.type === "prompt") {
      this.emit({
        type: "claude_event",
        event: {
          type: "result", subtype: "success", is_error: false, result: "答案",
          session_id: "s", usage: { input_tokens: 1, output_tokens: 2 },
          ...(BillingWS.withBilling ? { charged_points: 12.5, billing_status: "settled" } : {})
        }
      })
    }
  }
  close() { this.readyState = 3 }
}

test("免费通道 result 帧计费字段：上报则透传，未报一律省略（绝不编造）", async () => {
  BillingWS.withBilling = true
  const withB = await runCodingPrompt({ token: "r15-bill", meta: META, text: "hi", timeoutMs: 5_000, WebSocketImpl: BillingWS })
  assert.equal(withB.ok, true, JSON.stringify(withB))
  assert.equal(withB.chargedPoints, 12.5)
  assert.equal(withB.billingStatus, "settled")
  BillingWS.withBilling = false
  const without = await runCodingPrompt({ token: "r15-bill2", meta: META, text: "hi", timeoutMs: 5_000, WebSocketImpl: BillingWS })
  assert.equal(without.ok, true)
  assert.equal(without.chargedPoints, undefined)
  assert.equal(without.billingStatus, undefined)
})

test("appsEpoch 淘汰跳过在途账号：>64 账号压力下在途键不得被挤出，作废后旧快照仍不回写", async () => {
  const key = poolInternals.accountKeyOf(WEB)
  let release
  const gate = new Promise((r) => { release = r })
  const fetchImpl = async () => { await gate; return jr(APPS_PAYLOAD) }
  const pending = fetchAppMetas({ token: WEB, fetchImpl, timeoutMs: 5_000 })
  await sleep(20) // 任务已在途
  invalidateAppsCache(WEB) // epoch bump
  for (let i = 0; i < 80; i += 1) invalidateAppsCache(fakeJwt({ sub: `pressure-${i}` })) // 淘汰压力
  const epochs = globalThis.__magpieVibexAppsEpoch
  assert.ok(epochs.has(key), "在途账号的 epoch 键不得被 capMap 挤出")
  assert.ok(epochs.size <= 65, `非在途键应被淘汰，实际 ${epochs.size}`)
  release()
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(poolInternals.appsMemo.has(key), false, "作废后在途旧快照不得写回 memo")
})

// ---------------------------------------------------------------- 站点客户端/只读工具审计

test("app_source 树：上游 truncated:true 必须透出（修前部分树被当完整树）；size 未报省略；entries 键缺失标 degraded", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const tools = buildTools({ directory: dir, fetchImpl: async () => jr({ entries: [{ path: "a.js" }], roots: ["/"], truncated: true }) })
    const r = await tools.app_source.execute({ appId: "app-fake-1" })
    assert.equal(r.ok, true)
    assert.equal(r.truncated, true, "上游明示截断必须透出")
    assert.match(str(r.hint), /不完整/u)
    assert.equal(r.files[0].size, undefined, "未报 size 不得填 0")
    const tools2 = buildTools({ directory: dir, fetchImpl: async () => jr({ roots: [] }) })
    const r2 = await tools2.app_source.execute({ appId: "app-fake-1" })
    assert.equal(r2.degraded, true, "entries 键缺失 ≠ 空数组")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

const str = (v) => (typeof v === "string" ? v : v === undefined || v === null ? "" : String(v))

test("站点客户端 aborted：保留「已取消」真因，不被压成 HTTP 0", async () => {
  const ac = new AbortController()
  ac.abort()
  const client = createVibexClient({ token: WEB, fetchImpl: hangFetch, signal: ac.signal })
  const r = await client.apps()
  assert.equal(r.ok, false)
  assert.equal(r.reason, "aborted")
  assert.ok(!/HTTP 0/u.test(str(r.error)), `错误文案被压成 HTTP 0：${r.error}`)
})

test("200 无顶层 code 的鉴权信封（detail.code 412 / msg TOKEN_*）：与 verifyWebToken 同源判 auth", async () => {
  for (const payload of [{ detail: { code: 412 } }, { msg: "TOKEN_INVALID" }, { code: 0, msg: "TOKEN_MISSION" }]) {
    const client = createVibexClient({ token: WEB, fetchImpl: async () => jr(payload) })
    const r = await client.apps()
    assert.equal(r.ok, false, JSON.stringify(payload))
    assert.equal(r.reason, "auth", JSON.stringify(payload))
    assert.equal(r.authRejected, true)
  }
})

test("畸形信封 code []/\"\"/false：fail-closed 不得强转成成功；\"200\" 仍是成功", async () => {
  for (const code of [[], "", false]) {
    const client = createVibexClient({ token: WEB, fetchImpl: async () => jr({ code }) })
    const r = await client.apps()
    assert.equal(r.ok, false, `code=${JSON.stringify(code)} 不得假成功`)
  }
  const okClient = createVibexClient({ token: WEB, fetchImpl: async () => jr({ code: "200", data: { apps: [] } }) })
  assert.equal((await okClient.apps()).ok, true)
})

test("code_models：未报 quotaMultiplier/sortOrder 一律省略（修前编造 1/0）；providers 键缺失标 degraded", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const tools = buildTools({ directory: dir, fetchImpl: async () => jr({ providers: [{ id: "p1", display_name: "n", billing_tier: "lite" }] }) })
    const r = await tools.code_models.execute({})
    assert.equal(r.ok, true)
    assert.equal(r.models[0].quotaMultiplier, undefined, "未报倍率不得编造成 1")
    assert.equal(r.models[0].sortOrder, undefined, "未报排序不得编造成 0")
    const tools2 = buildTools({ directory: dir, fetchImpl: async () => jr({}) })
    const r2 = await tools2.code_models.execute({})
    assert.equal(r2.degraded, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("account：四腿任一 auth 即 expired 自愈（修前只查 wallet 腿）；取消统一 cancelled", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const fetchImpl = async (input) => {
      const url = String(input?.url ?? input)
      if (url.includes("/me/lite-usage")) return jr({ code: 412, msg: "TOKEN_INVALID" })
      return jr({ code: 0, data: {} })
    }
    const tools = buildTools({ directory: dir, fetchImpl, refreshWebToken: noRefresh })
    const r = await tools.account.execute({})
    assert.equal(r.reason, "auth", `wallet 正常而 lite 412 必须自愈：${JSON.stringify(r).slice(0, 200)}`)
    assert.equal(r.expired, true)
    const ac = new AbortController()
    ac.abort()
    const tools2 = buildTools({ directory: dir, fetchImpl, refreshWebToken: noRefresh })
    const r2 = await tools2.account.execute({}, { abort: ac.signal })
    assert.equal(r2.ok, false)
    assert.equal(r2.reason, "cancelled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("activities：取消统一 ok:false cancelled（修前 ok:true degraded）", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const ac = new AbortController()
    ac.abort()
    const tools = buildTools({ directory: dir, fetchImpl: async () => jr({ code: 0, data: {} }), refreshWebToken: noRefresh })
    const r = await tools.activities.execute({}, { abort: ac.signal })
    assert.equal(r.ok, false)
    assert.equal(r.reason, "cancelled")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("comments：上游未报 total 省略 + totalNote（修前用本页条数兜底低估总量）", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const tools = buildTools({ directory: dir, fetchImpl: async () => jr({ items: [{ id: "c1", content: "x" }] }) })
    const r = await tools.comments.execute({ appId: "app-fake-1" })
    assert.equal(r.ok, true)
    assert.equal(r.total, undefined)
    assert.match(str(r.totalNote), /未报/u)
    const tools2 = buildTools({ directory: dir, fetchImpl: async () => jr({ items: [{ id: "c1" }], total: 42 }) })
    const r2 = await tools2.comments.execute({ appId: "app-fake-1" })
    assert.equal(r2.total, 42)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("gallery 跨账号单飞：有效令牌账号不继承过期账号的 auth 失败（修前无谓刷新+持续失败）", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({
      vibex: { key: WEB_A, metadata: { vibexToken: WEB_A, userId: "9000001" } },
      "vibex#b": { key: WEB_B, metadata: { vibexToken: WEB_B, userId: "9000002" } }
    }))
    let refreshCalls = 0
    const fetchImpl = async (input, init = {}) => {
      const auth = new Headers(init.headers).get("authorization") || ""
      if (auth.includes(WEB_A)) { await sleep(120); return jr({ code: 412, msg: "TOKEN_INVALID" }) }
      return jr({ items: [{ id: "g1", title: "t" }] })
    }
    const tools = buildTools({ directory: dir, fetchImpl, refreshWebToken: async () => { refreshCalls += 1; return { ok: false } } })
    const a = tools.gallery.execute({ account_key: "vibex" }) // 创建方：过期令牌
    await sleep(20)
    const b = await tools.gallery.execute({ account_key: "vibex#b" }) // 加入方：有效令牌
    const ra = await a
    assert.equal(ra.ok, false)
    assert.equal(b.ok, true, `有效令牌 B 必须用自己的令牌重发成功：${JSON.stringify(b).slice(0, 200)}`)
    assert.equal(refreshCalls, 1, "只有 A 触发刷新；B 不得被错误标 auth 而无谓轮换 refresh_token")
  } finally {
    clearGalleryCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test("apps：apps 键缺失标 degraded（空数组不标）", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const tools = buildTools({ directory: dir, fetchImpl: async () => jr({}) })
    const r = await tools.apps.execute({})
    assert.equal(r.degraded, true)
    const tools2 = buildTools({ directory: dir, fetchImpl: async () => jr({ apps: [] }) })
    const r2 = await tools2.apps.execute({})
    assert.equal(r2.degraded, undefined)
    assert.equal(r2.total, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("tenantOf 按 JWT sub 派生：同账号令牌轮换租户 id 不变（修前每次轮换漂移）", () => {
  const t1 = fakeJwt({ sub: "777", exp: 1_000_000 })
  const t2 = fakeJwt({ sub: "777", exp: 2_000_000 })
  assert.equal(tenantOf(t1), tenantOf(t2), "同账号轮换后租户 id 必须稳定")
  assert.notEqual(tenantOf(t1), tenantOf(fakeJwt({ sub: "888", exp: 1_000_000 })))
})

test("clientFor 按剩余预算钳制单次超时：budgetMs 2000 挂死请求 ~2s 自行 timeout（修前默认 30s）", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const tools = buildTools({ directory: dir })
    const startedAt = Date.now()
    const r = await tools.apps.execute({}, { budgetMs: 2_000, fetchImpl: hangFetch })
    const elapsed = Date.now() - startedAt
    assert.equal(r.ok, false)
    assert.equal(r.reason, "timeout")
    assert.ok(elapsed < 6_000, `应在剩余预算内收口，实际 ${elapsed}ms`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("契约面模态数组归一宿主五词表：file/document → pdf（静态表+动态条目，布尔位不变）", async () => {
  const { modelEntries, configureProvider } = await import("../src/models.mjs")
  const { toModelEntry } = await import("../src/llm.mjs")
  const item = { id: "bytedance/doubao-seed-2.1-pro", context_length: 131_072, input_modalities: ["text", "image", "document"], capabilities: { tools: true, streaming: true } }
  const entry = toModelEntry(item, "cn")
  const dyn = modelEntries({ models: [entry], region: "cn" })["bytedance/doubao-seed-2.1-pro"]
  assert.ok(dyn.modalities.input.includes("pdf"))
  assert.ok(!dyn.modalities.input.includes("document") && !dyn.modalities.input.includes("file"))
  assert.equal(dyn.capabilities.input.pdf, true)
  assert.equal(dyn.capabilities.attachment, true)
  const cfg = {}
  configureProvider(cfg, { models: [entry], region: "cn" })
  const stat = cfg.provider.vibex.models["bytedance/doubao-seed-2.1-pro"]
  assert.ok(stat.modalities.input.includes("pdf"))
  assert.ok(!stat.modalities.input.includes("document"))
  assert.equal(stat.attachment, true)
})

test("app_action start / remix 成功后作废 apps memo + 池缓存（对齐 create/delete）", async () => {
  const dir = tempDir()
  try {
    authStore(dir)
    const key = poolInternals.accountKeyOf(WEB)
    const seed = () => {
      poolInternals.appsMemo.set(key, { value: { ok: true, metas: [{ app_id: "app-x", host_ip: "10.1.2.3" }] }, at: Date.now() })
      poolInternals.appPoolCache.set(key, { metas: [{ app_id: "app-x", host_ip: "10.1.2.3" }], at: Date.now() })
    }
    const okFetch = async () => jr({ app: { app_id: "app-new", name: "n" } })
    const tools = buildTools({ directory: dir, fetchImpl: okFetch })
    seed()
    const start = await tools.app_action.execute({ action: "start", appId: "app-x" })
    assert.equal(start.ok, true, JSON.stringify(start))
    assert.equal(poolInternals.appsMemo.has(key), false, "start 后 memo 必须作废")
    assert.equal(poolInternals.appPoolCache.has(key), false)
    seed()
    const remix = await tools.app_action.execute({ action: "remix", appId: "app-x", name: "n" })
    assert.equal(remix.ok, true, JSON.stringify(remix))
    assert.equal(poolInternals.appsMemo.has(key), false, "remix 后 memo 必须作废")
    assert.equal(poolInternals.appPoolCache.has(key), false)
  } finally {
    poolInternals.appsMemo.clear()
    poolInternals.appPoolCache.clear()
    rmSync(dir, { recursive: true, force: true })
  }
})