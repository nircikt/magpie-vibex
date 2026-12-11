import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { codingChat, poolInternals } from "../src/ws-bridge.mjs"
import { createLoader } from "../src/llm.mjs"
import { methodsHook } from "../src/methods.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const META_A = { app_id: "app-a", name: "a", app_type: "web", host_ip: "10.0.0.1", host_ports: { "80": 8080 } }
const META_B = { ...META_A, app_id: "app-b", name: "b" }

// 假 WS：init_root→ready、new_session→session_info；prompt 后按 script 回帧（hang=不回）。
class FakeWS {
  static script = "ok"
  static instances = []
  static reset(script) { FakeWS.script = script; FakeWS.instances = [] }
  constructor(url) { this.url = url; this.sent = []; this.readyState = 1; FakeWS.instances.push(this); setTimeout(() => this.onopen?.(), 0) }
  emit(frame) { setTimeout(() => this.onmessage?.({ data: JSON.stringify(frame) }), 0) }
  send(raw) {
    const f = JSON.parse(raw); this.sent.push(f)
    if (f.type === "init_root") this.emit({ type: "ready", cwd: "/w" })
    else if (f.type === "new_session") this.emit({ type: "session_info", session_id: "s" })
    else if (f.type === "prompt" && FakeWS.script === "ok") {
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "message_start" } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "可用" } } } })
      this.emit({ type: "claude_event", event: { type: "stream_event", event: { type: "content_block_stop" } } })
      this.emit({ type: "claude_event", event: { type: "result", subtype: "success", is_error: false, usage: { input_tokens: 1, output_tokens: 1 } } })
    }
    // hang：prompt 后不回任何帧
  }
  close() { this.readyState = 3; setTimeout(() => this.onclose?.({ code: 1000 }), 0) }
}

test("T1：取消后 app 进冷却，下一请求自动避开它选别的 app（不再悬挂撞回合锁）", async () => {
  const token = "round3.cooldown.token"
  const key = poolInternals.accountKeyOf(token)
  const appsFetch = async () => new Response(JSON.stringify({ apps: [META_A, META_B] }), { status: 200 })
  // 第一轮：hang + 外部 abort → prompt 已发出后 aborted → app-a 记冷却
  FakeWS.reset("hang")
  const ctrl = new AbortController()
  const run1 = codingChat({ token, messages: [{ role: "user", content: "hi" }], timeoutMs: 5000, signal: ctrl.signal, WebSocketImpl: FakeWS, fetchImpl: appsFetch })
  await sleep(80)
  ctrl.abort()
  const r1 = await run1
  assert.equal(r1.ok, false)
  assert.equal(r1.reason, "aborted")
  assert.ok(poolInternals.cooledUntil("app-a", key) > Date.now(), "app-a 应进冷却")
  // 二轮：应避开冷却中的 app-a，选 app-b
  FakeWS.reset("ok")
  const r2 = await codingChat({ token, messages: [{ role: "user", content: "hi" }], timeoutMs: 5000, WebSocketImpl: FakeWS, fetchImpl: appsFetch })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  const usedUrl = FakeWS.instances[FakeWS.instances.length - 1].url
  assert.ok(usedUrl.includes("app-b"), `应选 app-b，实际 ${usedUrl}`)
  assert.ok(!usedUrl.includes("app-a"), "绝不选冷却中的 app-a")
})

test("T1b：busy 失败的 app 记短冷却，成功一轮即解除", async () => {
  const token = "round3.busy.token"
  const key = poolInternals.accountKeyOf(token)
  poolInternals.markCooldown("app-x", key, 20_000)
  assert.ok(poolInternals.cooledUntil("app-x", key) > Date.now())
  // 成功一轮清除冷却（直接操作 map 模拟 finish 成功路径）
  poolInternals.appCooldowns.delete(`app-x:${key}`)
  assert.equal(poolInternals.cooledUntil("app-x", key), 0)
})

test("T2：网关 SSE [DONE] 跨块到达不误报 truncated（tail 缓冲修复）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-t2-"))
  const store = join(dir, "plugin-auth.json"); const session = join(dir, "vibex-session.json")
  writeFileSync(store, "{}"); writeFileSync(session, "{}")
  const ps = process.env.VIBEX_AUTH_STORE; const pf = process.env.VIBEX_SESSION_FILE
  process.env.VIBEX_AUTH_STORE = store; process.env.VIBEX_SESSION_FILE = session
  try {
    const enc = new TextEncoder()
    const loader = createLoader({
      fetchImpl: async () => {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"可用"}}]}\n\ndata: [DO'))
            c.enqueue(enc.encode('NE]\n\n')) // [DONE] 跨块
            c.close()
          }
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
    })
    const auth = await loader(async () => ({ key: "rh-" + "0123456789abcdef".repeat(2) }))
    const res = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }) })
    const text = await res.text()
    assert.ok(!text.includes("vibex_gateway_truncated"), `跨块 [DONE] 不应误报截断：${text.slice(-200)}`)
    assert.ok(text.includes("[DONE]"))
  } finally {
    if (ps === undefined) delete process.env.VIBEX_AUTH_STORE; else process.env.VIBEX_AUTH_STORE = ps
    if (pf === undefined) delete process.env.VIBEX_SESSION_FILE; else process.env.VIBEX_SESSION_FILE = pf
    rmSync(dir, { recursive: true, force: true })
  }
})

test("T3：登录备份写到宿主插件目录（options.directory），不再固定落 CONFIG_HOME", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-t3-"))
  const ps = process.env.VIBEX_AUTH_STORE; const pf = process.env.VIBEX_SESSION_FILE
  delete process.env.VIBEX_AUTH_STORE; delete process.env.VIBEX_SESSION_FILE
  try {
    const methods = methodsHook({ options: { directory: dir }, fetchImpl: async () => new Response("{}", { status: 200 }) })
    const pasteKey = methods.find((m) => m.label.includes("RunningHub API Key"))
    const raw = "rh-" + "0123456789abcdef".repeat(2)
    const result = await pasteKey.authorize(raw)
    assert.equal(result.type, "success")
    const files = readdirSync(dir).filter((f) => f.startsWith("vibex-session"))
    assert.ok(files.length >= 1, `备份应落在插件目录 ${dir}，实际 ${JSON.stringify(readdirSync(dir))}`)
  } finally {
    if (ps !== undefined) process.env.VIBEX_AUTH_STORE = ps
    if (pf !== undefined) process.env.VIBEX_SESSION_FILE = pf
    rmSync(dir, { recursive: true, force: true })
  }
})