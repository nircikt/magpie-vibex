// 1.3.4 第四轮自检修复的回归（全部离线，零真实网络）：
//   ① json-cache 返回深拷贝：调用方就地改字段不会污染缓存（凭据/会话被"顺手加默认值"写脏）
//   ② accountSession 认领指纹漂移的旧会话文件（userId 缺失→恢复后指纹从哈希换成 userId）
//   ③ codingChat 总预算：timeoutMs 是整条链路预算，不再是单轮上限（闸门/部署不再各自计时）
//   ④ onerror 先于 onclose 到达时，close 的 code/reason（1002 / DEPLOY_ERROR）不被"连接失败"盖掉
//   ⑤ 二进制帧按 UTF-8 JSON 解码；解析不了的帧计入 unparsedFrames，不静默丢弃
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { invalidateJsonCache, readJsonCached } from "../src/json-cache.mjs"
import { accountSession } from "../src/store.mjs"
import { codingChat, runCodingPrompt } from "../src/ws-bridge.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 })}.c2lnSig01`
const hashFp = (seed) => createHash("sha256").update(seed).digest("hex").slice(0, 16)
const jsonResponse = (payload) =>
  new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } })

const META = { app_id: "app-134", host_ip: "10.0.0.8", host_ports: { "3000": "18080" }, status_cached: "running", name: "t" }

function tempDir() {
  return mkdtempSync(join(tmpdir(), "vibex-134-"))
}

// 最简单的假 WebSocket：不自作主张发帧，事件由用例手动触发
class ScriptedWS {
  static instances = []
  constructor() {
    this.readyState = 0
    this.sent = []
    ScriptedWS.instances.push(this)
  }
  send(data) {
    this.sent.push(data)
  }
  close() {
    this.readyState = 3
  }
}

const fakeFetch = async (url) => {
  if (String(url).endsWith("/apps")) return jsonResponse({ apps: [META] })
  return jsonResponse({ apps: [META] })
}

test("json-cache：命中后返回深拷贝，调用方改嵌套字段不会污染缓存", () => {
  const dir = tempDir()
  const path = join(dir, "plugin-auth.json")
  try {
    writeFileSync(path, JSON.stringify({ vibex: { key: "abc", metadata: { userId: "42" } } }))
    const first = readJsonCached(path)
    // 模拟 tools/usage 里的"就地补默认值"
    first.vibex.metadata.chatReady = true
    first.vibex.metadata.userId = "poison"
    first.injected = true
    const second = readJsonCached(path)
    assert.equal(second.vibex.metadata.chatReady, undefined, "缓存被调用方污染了")
    assert.equal(second.vibex.metadata.userId, "42")
    assert.equal(second.injected, undefined)
    // 清缓存后重读仍是磁盘真值
    invalidateJsonCache(path)
    assert.deepEqual(readJsonCached(path), { vibex: { key: "abc", metadata: { userId: "42" } } })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("accountSession：指纹从凭据哈希漂移成 userId 时，认领旧会话并迁移，不丢令牌", () => {
  const dir = tempDir()
  const token = jwt("42")
  const apiKey = "r h k-fake-134"
  const oldFp = hashFp(apiKey) // 当时账号库还没有 userId，指纹是凭据哈希
  const oldPath = join(dir, `vibex-session-${oldFp}.json`)
  const newPath = join(dir, "vibex-session-42.json")
  try {
    writeFileSync(
      join(dir, "plugin-auth.json"),
      JSON.stringify({ vibex: { key: apiKey, metadata: { userId: "42", vibexToken: token } } })
    )
    writeFileSync(
      oldPath,
      JSON.stringify({ webToken: token, apiKey, userId: "42", refreshToken: "rt-134", updatedAt: Date.now() })
    )
    const { fingerprint, session } = accountSession(dir, { webToken: token, apiKey, userId: "42" })
    assert.equal(fingerprint, "42")
    assert.equal(session.refreshToken, "rt-134", "旧会话的 48h refresh_token 必须被认领")
    assert.equal(existsSync(newPath), true, "认领后要迁到当前指纹名下")
    assert.equal(existsSync(oldPath), false, "迁完删旧文件，不留孤儿")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("accountSession：userId 对不上就绝不认领（防跨账号串令牌）", () => {
  const dir = tempDir()
  try {
    writeFileSync(
      join(dir, "plugin-auth.json"),
      JSON.stringify({ vibex: { key: "key-b", metadata: { userId: "100" } } })
    )
    writeFileSync(
      join(dir, "vibex-session-deadbeefdeadbeef.json"),
      JSON.stringify({ webToken: jwt("100"), apiKey: "other-key", userId: "100", refreshToken: "rt-b" })
    )
    const { session } = accountSession(dir, { webToken: jwt("200"), apiKey: "key-c", userId: "200" })
    assert.equal(session.refreshToken, undefined)
    assert.equal(session.webToken, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("codingChat：timeoutMs 是整条链路预算，超时按秒级收口而不是排队/部署各等几分钟", async () => {
  delete globalThis.__magpieVibexFreeGates
  const started = Date.now()
  const result = await codingChat({
    token: jwt("7"),
    messages: [{ role: "user", content: "hi" }],
    meta: { ...META },
    timeoutMs: 400,
    WebSocketImpl: ScriptedWS,
    fetchImpl: fakeFetch
  })
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.equal(result.reason, "timeout")
  assert.ok(elapsed < 5_000, `总预算 400ms 的请求跑了 ${elapsed}ms，预算钳制失效`)
})

test("WebSocket：onerror 之后到达的 close 必须带上 code/reason（部署等待判据）", async () => {
  ScriptedWS.instances = []
  const pending = runCodingPrompt({ token: jwt("8"), meta: { ...META }, text: "hi", reuse: false, WebSocketImpl: ScriptedWS })
  setTimeout(() => {
    const ws = ScriptedWS.instances[0]
    assert.ok(ws, "应已创建连接")
    ws.onerror?.({})
    ws.onclose?.({ code: 1002, reason: "DEPLOY_ERROR" })
  }, 5)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error, /code 1002/u)
  assert.match(result.error, /DEPLOY_ERROR/u)
})

test("WebSocket：二进制帧按 UTF-8 JSON 解码；解析失败计入 unparsedFrames", async () => {
  ScriptedWS.instances = []
  const pending = runCodingPrompt({ token: jwt("9"), meta: { ...META }, text: "hi", reuse: false, WebSocketImpl: ScriptedWS })
  setTimeout(() => {
    const ws = ScriptedWS.instances[0]
    // 上游用二进制发 JSON 时旧实现会 String(data) → "[object Blob]" → 静默丢弃
    ws.onmessage?.({ data: new TextEncoder().encode(JSON.stringify({ type: "error", message: "boom" })) })
  }, 5)
  const result = await pending
  assert.equal(result.ok, false)
  assert.match(result.error, /boom/u)

  ScriptedWS.instances = []
  const pending2 = runCodingPrompt({ token: jwt("10"), meta: { ...META }, text: "hi", reuse: false, WebSocketImpl: ScriptedWS })
  setTimeout(() => {
    const ws = ScriptedWS.instances[0]
    ws.onmessage?.({ data: "not-json" })
    ws.onmessage?.({ data: new Uint8Array([0xff, 0xfe]) })
    ws.onclose?.({ code: 1006 })
  }, 5)
  const result2 = await pending2
  assert.equal(result2.ok, false)
  // 用 close 收口，确认两个坏帧都被计过数（不是静默丢弃）
  assert.equal(result2.unparsedFrames, 2)
  assert.equal(result2.reason, "closed")
})

test("prompt 长度兜底：本轮问题永远留在末尾（不被截断压掉）", async () => {
  const { flattenMessages } = await import("../src/ws-bridge.mjs")
  const huge = "系统".repeat(40_000)
  const prompt = flattenMessages([
    { role: "system", content: huge },
    { role: "user", content: "本轮问题" }
  ])
  assert.ok(prompt.length <= 60_000)
  assert.match(prompt, /用户：本轮问题$/u)
})