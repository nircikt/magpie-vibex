// 1.3.18 第十八轮（免费通道/流式/WS 路）回归 —— 全离线合成夹具，零真实网络。
// D1/D1a：codingChat 的 metaCache/appPoolCache 回写绕过 appsEpoch 作废（旧快照复活已删 app）。
// D2：upstreamErrored 闩锁跨 412 刷新重试吞掉 role 宽限（200 被拖到首个真实 delta）。
// D3：wrapGatewaySseIdle 对 CR-only SSE 行尾的空闲续期/EOF DONE 误判。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLoader } from "../src/llm.mjs"
import { codingChat, invalidateAppsCache, poolInternals } from "../src/ws-bridge.mjs"

const enc = new TextEncoder()
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const jr = (p, s = 200) => new Response(JSON.stringify(p), { status: s, headers: { "content-type": "application/json" } })
const scratch = mkdtempSync(join(tmpdir(), "vibex-r20-free-"))
const anchor = setInterval(() => {}, 1000)
test.after(() => { clearInterval(anchor); rmSync(scratch, { recursive: true, force: true }) })

function clearShared() {
  poolInternals.appsMemo.clear()
  poolInternals.appsInflight.clear()
  poolInternals.appPoolCache.clear()
  poolInternals.metaCache.clear()
  poolInternals.freeGates.clear()
  poolInternals.appCooldowns.clear()
  poolInternals.connectionPool.clear()
  poolInternals.lastSwitch.clear()
}

const APPS = { apps: [{ app_id: "app-dead", name: "n", status_cached: "running", host_ip: "10.9.8.7", host_ports: {} }] }
function appsFixture() {
  const resolvers = []
  const fetchImpl = (input) => {
    const url = String(input?.url ?? input)
    if (url.endsWith("/apps")) return new Promise((r) => resolvers.push(r))
    return Promise.resolve(jr({}))
  }
  return { resolvers, fetchImpl }
}
class DeadWs {
  constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 3; this.onclose?.({ code: 1006, reason: "" }) }, 5) }
  send() {}
  close() { this.readyState = 3 }
}
// 1.3.18：轮询必须带 deadline——无界 while+sleep 在用例超时/第二个 GET 未发出时会变成
// 孤儿循环（ref'd 定时器让事件循环永不排空），--test-timeout 只判用例失败不杀孤儿 async 循环，
// 整个 node --test 子进程被拖死。到点 throw 让用例干净失败，绝不悬挂进程。
const waitResolver = async (resolvers, n, deadlineMs = 10_000) => {
  const until = Date.now() + deadlineMs
  while (resolvers.length < n) {
    if (Date.now() > until) throw new Error(`waitResolver: ${deadlineMs}ms 内未等到第 ${n} 个 /apps GET（当前 ${resolvers.length}）`)
    await sleep(5)
  }
}

// ---------------- D1：池阶段 GET 在途时作废，旧快照不得复活 appPoolCache ----------------
test("D1 池阶段 GET 撞上作废：旧快照不得回写 appPoolCache（修前 poolResurrected:true，60s 内再选已删 app）", async () => {
  clearShared()
  const TOK = jwt({ sub: "u-r20-d1", exp: Math.floor(Date.now() / 1000) + 86400 })
  const key = poolInternals.accountKeyOf(TOK)
  const { resolvers, fetchImpl } = appsFixture()
  const run = codingChat({ token: TOK, messages: [{ role: "user", content: "hi" }], WebSocketImpl: DeadWs, fetchImpl, timeoutMs: 8000 })
  await waitResolver(resolvers, 1)
  invalidateAppsCache(TOK) // meta 阶段 GET 在途时作废（拦住 memo 回写，池阶段才会再发 GET）
  resolvers[0](jr(APPS))
  await waitResolver(resolvers, 2)
  invalidateAppsCache(TOK) // 池阶段 GET 在途时再次作废
  resolvers[1](jr(APPS))
  const result = await run
  assert.equal(result.ok, false)
  const poolHit = poolInternals.appPoolCache.get(key)
  assert.equal(Boolean(poolHit?.metas?.some((m) => m.app_id === "app-dead")), false, "作废后旧快照不得复活 appPoolCache")
  clearShared()
})

// ---------------- D1a：meta 阶段 GET 在途时作废，旧快照不得复活 metaCache ----------------
test("D1a meta 阶段 GET 撞上作废：旧快照不得回写 metaCache（修前 metaResurrected:true，5min TTL 长期复活）", async () => {
  clearShared()
  const TOK = jwt({ sub: "u-r20-d1a", exp: Math.floor(Date.now() / 1000) + 86400 })
  const key = poolInternals.accountKeyOf(TOK)
  const { resolvers, fetchImpl } = appsFixture()
  const run = codingChat({ token: TOK, messages: [{ role: "user", content: "hi" }], WebSocketImpl: DeadWs, fetchImpl, timeoutMs: 8000 })
  await waitResolver(resolvers, 1)
  invalidateAppsCache(TOK) // 仅 meta 阶段作废
  resolvers[0](jr(APPS))
  await waitResolver(resolvers, 2)
  resolvers[1](jr(APPS)) // 池阶段正常返回
  const result = await run
  assert.equal(result.ok, false)
  const metaHit = poolInternals.metaCache.get(key)
  assert.equal(metaHit?.meta?.app_id === "app-dead", false, "作废后旧快照不得复活 metaCache")
  clearShared()
})

// ---------------- D1 正向对照：无作废时缓存照常填充（修复不得过度抑制缓存） ----------------
test("D1 对照：无作废的正常请求仍填充 metaCache/appPoolCache（修复不得误伤正常缓存）", async () => {
  clearShared()
  const TOK = jwt({ sub: "u-r20-d1ok", exp: Math.floor(Date.now() / 1000) + 86400 })
  const key = poolInternals.accountKeyOf(TOK)
  const { resolvers, fetchImpl } = appsFixture()
  const run = codingChat({ token: TOK, messages: [{ role: "user", content: "hi" }], WebSocketImpl: DeadWs, fetchImpl, timeoutMs: 8000 })
  await waitResolver(resolvers, 1)
  resolvers[0](jr(APPS)) // 无作废：meta GET 正常回写 memo，池阶段命中 memo（不会再发 GET）
  await run
  assert.equal(poolInternals.metaCache.get(key)?.meta?.app_id, "app-dead", "正常请求应填充 metaCache")
  assert.equal(Boolean(poolInternals.appPoolCache.get(key)?.metas?.some((m) => m.app_id === "app-dead")), true, "正常请求应填充 appPoolCache")
  clearShared()
})

// ---------------- D2：412 刷新重试的 role 宽限不得被首轮错误闩锁吞掉 ----------------
test("D2 412 刷新重试：role 宽限照常生效（修前 200 被拖到首个真实 delta，慢首包模型探测假 ✗）", async () => {
  clearShared()
  const OLD = jwt({ sub: "u-r20-d2", exp: Math.floor(Date.now() / 1000) + 3600 })
  const NEW = jwt({ sub: "u-r20-d2", exp: Math.floor(Date.now() / 1000) + 86400 })
  let calls = 0
  let deltaDelivered = false
  const bridge = async ({ onDelta, onPromptSent, onUpstreamError }) => {
    calls += 1
    if (calls === 1) {
      onUpstreamError?.("TOKEN_INVALID")
      return { ok: false, error: "TOKEN_INVALID", reason: "auth", deltasEmitted: false, promptSent: false }
    }
    onPromptSent?.()
    await sleep(4500) // 慢首包：真实 delta 4.5s 后才到
    deltaDelivered = true
    onDelta?.("ok")
    return { ok: true, text: "ok", usage: null }
  }
  const fetchImpl = async (input) => {
    const url = String(input?.url ?? input)
    if (url.includes("/token/refresh")) return jr({ code: 0, data: { access_token: NEW, refresh_token: "r2", expire_in: 86400 } })
    return jr({})
  }
  const loader = createLoader({ directory: scratch, fetchImpl, bridge })
  const auth = await loader(async () => ({ key: OLD }))
  const t0 = Date.now()
  const resp = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model: "free-deepseek-v4.1-flash", stream: true, messages: [{ role: "user", content: "hi" }] })
  })
  const elapsed = Date.now() - t0
  assert.equal(resp.status, 200)
  assert.equal(calls, 2, "应触发一次 412 刷新重试")
  assert.equal(deltaDelivered, false, "200 必须在首个真实 delta 之前由 role 宽限提交")
  assert.ok(elapsed < 4000, `宽限 ~3s 提交（修前 4500ms+），实际 ${elapsed}ms`)
  const text = await resp.text()
  assert.match(text, /ok/)
  clearShared()
})

// ---------------- D3：CR-only SSE 行尾 ----------------
async function gateway(chunks, idleTimeoutMs, gapMs = 0) {
  const loader = createLoader({
    directory: scratch,
    idleTimeoutMs,
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          async start(c) {
            for (const s of chunks) {
              c.enqueue(enc.encode(s))
              if (gapMs) await sleep(gapMs)
            }
            c.close()
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
  })
  const auth = await loader(async () => ({ key: "fixture-api-key" }))
  const resp = await auth.fetch("https://fixture.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify({ model: "fixture", stream: true }) })
  return await resp.text()
}

test("D3 CR-only 长行 SSE：data: 行必须续期空闲看门狗（修前健康流被误杀）", async () => {
  const pad = "x".repeat(60) // 行长 >64，tail 落在行中，暴露 arm 只认 \n 的缺陷
  const text = await gateway(
    [`data: {"choices":[{"delta":{"content":"A${pad}"}}]}\r`, `data: {"choices":[{"delta":{"content":"B${pad}"}}]}\r`, "data: [DONE]\r"],
    300,
    200
  )
  assert.doesNotMatch(text, /vibex_gateway_idle_timeout/u, "CR-only data: 行应续期，不得误报空闲超时")
  assert.match(text, /B/, "后续 data: 行必须送达")
  assert.doesNotMatch(text, /vibex_gateway_truncated/u)
})

test("D3b CR-only 前导行 + EOF 无终止符 DONE：不得误报 truncated（修前 tail 边界只认 \\n）", async () => {
  const text = await gateway(['data: {"choices":[{"delta":{"content":"ok"}}]}\rdata: [DONE]'], 5000)
  assert.match(text, /ok/)
  assert.doesNotMatch(text, /vibex_gateway_truncated/u, "EOF 整行 DONE 应被承认")
})

test("D3c CRLF 对照：正常完成不受影响（非回归守卫）", async () => {
  const text = await gateway(['data: {"choices":[{"delta":{"content":"ok"}}]}\r\n', "\r\ndata: [DONE]\r\n"], 5000)
  assert.match(text, /ok/)
  assert.doesNotMatch(text, /truncated|idle_timeout/u)
})

test("D3d CR-only 注释行不得续期空闲窗（契约：只数 data: 行）", async () => {
  const pad = "x".repeat(60)
  const text = await gateway(
    [`data: {"choices":[{"delta":{"content":"A${pad}"}}]}\r`, ": ka\r", ": ka\r", `data: {"choices":[{"delta":{"content":"B${pad}"}}]}\rdata: [DONE]\r`],
    300,
    200
  )
  assert.match(text, /vibex_gateway_idle_timeout/u, "注释行不续期，到点应如实空闲超时")
})

test("D3e CR-only 流里正文回显 data:[DONE] 子串不得提前终止（1.3.17 整行锚定非回归）", async () => {
  const text = await gateway(['data: {"choices":[{"delta":{"content":"echo data: [DONE] inside"}}]}\rdata: [DONE]\r'], 5000)
  assert.match(text, /echo data: \[DONE\] inside/, "回显子串不是终止符，正文必须完整送达")
  assert.doesNotMatch(text, /vibex_gateway_truncated/u)
})