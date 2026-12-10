import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createLoader } from "../src/llm.mjs"
import { createVibexPlugin } from "../src/plugin.mjs"
import { invalidateJsonCache } from "../src/json-cache.mjs"
import { refreshWebToken } from "../src/tools.mjs"

// 第二轮审计回归R1–R5）：合成令牌/假 key，绝不真实凭据、零真实上游。
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (sub, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub, exp })}.c2lnbmF0dXJl`
const TOKEN_A = fakeJwt("user-a")
const TOKEN_B = fakeJwt("user-b")
const REAL_KEY = "rh-" + "0123456789abcdef".repeat(2)

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vibex-r2-"))
  const store = join(dir, "plugin-auth.json")
  const session = join(dir, "vibex-session.json")
  writeFileSync(store, "{}")
  writeFileSync(session, "{}")
  const prev = { store: process.env.VIBEX_AUTH_STORE, session: process.env.VIBEX_SESSION_FILE }
  process.env.VIBEX_AUTH_STORE = store
  process.env.VIBEX_SESSION_FILE = session
  return {
    dir, store, session,
    restore() {
      if (prev.store === undefined) delete process.env.VIBEX_AUTH_STORE
      else process.env.VIBEX_AUTH_STORE = prev.store
      if (prev.session === undefined) delete process.env.VIBEX_SESSION_FILE
      else process.env.VIBEX_SESSION_FILE = prev.session
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

const chatInit = (model, stream = false) => ({
  method: "POST",
  body: JSON.stringify({ model, stream, messages: [{ role: "user", content: "hi" }] })
})

test("R1：session.apiKey 混进网页 JWT → cleanApi 视为无 key，自动换真 key，绝不拿 JWT 出网", async () => {
  const env = tempEnv()
  try {
    // 分会话里被旧备份污染：apiKey 槽是 JWT（web-token 源登录的历史遗留）
    writeFileSync(env.session, JSON.stringify({ webToken: TOKEN_A, apiKey: TOKEN_A, userId: "user-a" }))
    let chatAuth = null
    const loader = createLoader({
      fetchImpl: async (url, init) => {
        const u = String(url)
        if (u.includes("apiKey")) return new Response(JSON.stringify({ code: 0, data: { apiKey: REAL_KEY } }), { status: 200 })
        chatAuth = init?.headers?.get?.("authorization") ?? null
        return new Response(JSON.stringify({ choices: [{ message: { content: "可用" }, finish_reason: "stop" }] }), { status: 200 })
      }
    })
    const auth = await loader(async () => ({ key: TOKEN_A, metadata: { vibexToken: TOKEN_A, userId: "user-a" } }))
    const res = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", chatInit("glm-5.2"))
    assert.equal(res.status, 200)
    assert.equal(chatAuth, `Bearer ${REAL_KEY}`, "必须用自动换的真 key，绝不是 JWT")
    assert.ok(!/^Bearer eyJ/u.test(String(chatAuth)), "Authorization 不得是网页 JWT")
  } finally { env.restore() }
})

test("R3：网关 TTFB 超时真正 abort 底层 fetch（停止上游计费），返回 504+kept", async () => {
  const env = tempEnv()
  try {
    let aborted = false
    const loader = createLoader({
      timeoutMs: 60,
      fetchImpl: (url, init) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            aborted = true
            reject(new DOMException("aborted", "AbortError"))
          })
        })
    })
    const auth = await loader(async () => ({ key: REAL_KEY }))
    const res = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", chatInit("glm-5.2"))
    assert.equal(res.status, 504)
    assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
    assert.equal(aborted, true, "超时必须真正掐掉底层 fetch")
  } finally { env.restore() }
})

test("R4：网关 SSE 上游提前结束（无 [DONE]）→ 注入 truncated error 帧，不静默记 200", async () => {
  const env = tempEnv()
  try {
    const enc = new TextEncoder()
    const loader = createLoader({
      fetchImpl: async () => {
        const stream = new ReadableStream({
          start(c) {
            c.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"半截"}}]}\n\n'))
            c.close() // 没有 [DONE] 就断开
          }
        })
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } })
      }
    })
    const auth = await loader(async () => ({ key: REAL_KEY }))
    const res = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", chatInit("glm-5.2", true))
    const text = await res.text()
    assert.ok(text.includes("vibex_gateway_truncated"), `应注入截断错误帧：${text.slice(-200)}`)
    assert.ok(!text.trim().endsWith("data: [DONE]"))
  } finally { env.restore() }
})

test("R5：网关空正文（无 content 无 tool_calls）→ 502 empty_content（流/非流都不造假成功）", async () => {
  const env = tempEnv()
  try {
    const empty = JSON.stringify({ choices: [{ message: { content: "" }, finish_reason: "stop" }] })
    const loader = createLoader({ fetchImpl: async () => new Response(empty, { status: 200, headers: { "content-type": "application/json" } }) })
    const auth = await loader(async () => ({ key: REAL_KEY }))
    const nonStream = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", chatInit("glm-5.2"))
    assert.equal(nonStream.status, 502)
    assert.equal((await nonStream.json()).error.type, "vibex_gateway_empty")
    const stream = await auth.fetch("https://llm.runninghub.cn/v1/chat/completions", chatInit("glm-5.2", true))
    assert.equal(stream.status, 502)
    assert.equal((await stream.json()).error.type, "vibex_gateway_empty")
  } finally { env.restore() }
})

test("R2：refresh 混合账号（顶层真 API Key）只续 metadata.vibexToken，不覆盖顶层 key；归属不符拒绝", async () => {
  const env = tempEnv()
  try {
    const verifyFetch = async (url) => {
      const u = String(url)
      if (u.includes("/capabilities")) return new Response("{}", { status: 200 })
      if (u.includes("wallet-balance")) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      if (u.includes("getUserInfo")) return new Response(JSON.stringify({ code: 0, data: { nickName: "x" } }), { status: 200 })
      return new Response("{}", { status: 200 })
    }
    const plugin = createVibexPlugin({ directory: env.dir }, verifyFetch)
    // 分会话里有更新的同账号令牌 TOKEN_A2（≠ 记录里的 TOKEN_A）触发续期
    const TOKEN_A2 = fakeJwt("user-a", Math.floor(Date.now() / 1000) + 7200)
    writeFileSync(`${env.session.replace(/\.json$/u, "")}-user-a.json`, JSON.stringify({ webToken: TOKEN_A2, userId: "user-a" }))
    const record = { key: REAL_KEY, access: REAL_KEY, metadata: { vibexToken: TOKEN_A, userId: "user-a" } }
    const updated = await plugin.auth.refresh(async () => record)
    assert.ok(updated, "同账号应续期成功")
    assert.equal(updated.key, undefined, "顶层真 API Key 绝不被 JWT 覆盖")
    assert.equal(updated.access, undefined)
    assert.equal(updated.metadata.vibexToken, TOKEN_A2)
    assert.equal(updated.type, undefined, "合并语义不带 type:success")

    // 归属不符：浏览器/分会话是 user-b 的令牌 → 拒绝收养
    const scopedPath = `${env.session.replace(/\.json$/u, "")}-user-a.json`
    writeFileSync(scopedPath, JSON.stringify({ webToken: TOKEN_B, userId: "user-b" }))
    invalidateJsonCache(scopedPath)
    const mismatch = await plugin.auth.refresh(async () => record)
    assert.equal(mismatch, undefined, "userId 不符必须拒绝")
  } finally { env.restore() }
})

// RH 网页令牌特征：sub 纯数字 ≥6 位 + username/userRegion/epoch（local-import.isRunningHubToken）
const rhJwt = (sub, exp = Math.floor(Date.now() / 1000) + 3600) =>
  `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub, username: "u", userRegion: "zh_CN", epoch: 1, exp })}.c2lnbmF0dXJl`

function fakeBrowserRoot(dir, token) {
  const leveldb = join(dir, "Default", "Local Storage", "leveldb")
  mkdirSync(leveldb, { recursive: true })
  writeFileSync(join(leveldb, "000001.log"), `https://www.runninghub.cn Rh-Accesstoken=${token}`, "latin1")
  return [["FakeBrowser", dir]]
}

test("R6：tools refreshWebToken 验归属——浏览器是 B 的令牌时拒绝写进 A 的分会话（不串号烧额度）", async () => {
  const env = tempEnv()
  const browserDir = mkdtempSync(join(tmpdir(), "vibex-browser-"))
  try {
    const UID_A = "1111111111111111111"
    const UID_B = "2222222222222222222"
    const TOKEN_A_RH = rhJwt(UID_A)
    const TOKEN_B_RH = rhJwt(UID_B)
    // 账号库里有 A（数字 userId）
    writeFileSync(env.store, JSON.stringify({ "vibex#accA": { key: TOKEN_A_RH, metadata: { vibexToken: TOKEN_A_RH, userId: UID_A } } }))
    invalidateJsonCache(env.store)
    const verifyFetch = async (url) => {
      const u = String(url)
      if (u.includes("/capabilities")) return new Response("{}", { status: 200 })
      if (u.includes("wallet-balance")) return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
      if (u.includes("getUserInfo")) return new Response(JSON.stringify({ code: 0, data: { nickName: "x" } }), { status: 200 })
      return new Response("{}", { status: 200 })
    }
    // 浏览器里登录的是 B → 必须拒绝
    const rootsB = fakeBrowserRoot(browserDir, TOKEN_B_RH)
    const rejected = await refreshWebToken({ directory: env.dir, accountKey: "vibex#accA", roots: rootsB, fetchImpl: verifyFetch })
    assert.equal(rejected.ok, false, "B 的令牌绝不能写进 A 的分会话")
    assert.match(String(rejected.error), /不一致|串号/u)
    const scopedPath = `${env.session.replace(/\.json$/u, "")}-${UID_A}.json`
    assert.equal(existsSync(scopedPath), false, "拒绝时不得落盘 B 的令牌")

    // 浏览器里是 A 自己的新令牌 → 放行
    const TOKEN_A2_RH = rhJwt(UID_A, Math.floor(Date.now() / 1000) + 7200)
    const rootsA = fakeBrowserRoot(browserDir, TOKEN_A2_RH)
    const accepted = await refreshWebToken({ directory: env.dir, accountKey: "vibex#accA", roots: rootsA, fetchImpl: verifyFetch })
    assert.equal(accepted.ok, true, "同账号新令牌应放行")
    assert.equal(accepted.token, TOKEN_A2_RH)
  } finally {
    env.restore()
    rmSync(browserDir, { recursive: true, force: true })
  }
})