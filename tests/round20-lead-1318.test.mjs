// 第十八轮（1.3.18）lead 回归：llm.freshWebToken 的 scoped 会话令牌 trim
// （1.3.17 plugin.refresh:106 同型孪生位，cred-r18 越界上报、lead 主线程修复）。
// 缺陷：candidate 路径旧版直接用未 trim 的 scoped.webToken——并发腿写入带空白的新令牌后，
// 412 自愈拿它当 candidate，vibexHeaders 只剥 Bearer 前缀不 trim → `Bearer   <JWT>  `
// 被严格上游 401 → verifyWebToken 失败返 null → 本机浏览器兜底永不被尝试；
// 宽松上游还会把带空白令牌 writeSession 落盘污染。
// 夹具：首轮桥失败（auth）模拟并发腿把带空白更新令牌写进分会话；严格上游夹具拒绝带空白 Bearer。
// 修前红：自愈返 null、无第二轮、最终 401；修后绿：干净 Bearer 验真、第二轮用 trim 令牌、200。
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLoader } from "../src/llm.mjs"
import { accountSession } from "../src/store.mjs"
import { readSession, writeSession } from "../src/session.mjs"

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
let seq = 0
const jwt = (claims = {}, hours = 8) => [
  b64({ alg: "HS256", typ: "JWT" }),
  b64({ exp: Math.floor(Date.now() / 1000) + hours * 3600, username: "synthetic", epoch: 1, nonce: (seq += 1), ...claims }),
  "synthetic-signature"
].join(".")
const res = (obj, status = 200) => new Response(JSON.stringify(obj), { status })
const recent = () => (globalThis["magpie.vibex.renewRecent"] ??= new Map())

test("freshWebToken：并发腿写入带空白新令牌 → 自愈必须 trim 后验真/重试/落盘（严格上游）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-r20-lead-"))
  const saved = { store: process.env.VIBEX_AUTH_STORE, session: process.env.VIBEX_SESSION_FILE }
  delete process.env.VIBEX_AUTH_STORE
  delete process.env.VIBEX_SESSION_FILE
  recent().clear()
  try {
    const oldTok = jwt({ sub: "42" }, 1)
    const newTok = jwt({ sub: "42" }, 9)
    const { fingerprint: fp } = accountSession(dir, { webToken: oldTok, apiKey: "", userId: "42" })
    writeSession(dir, { webToken: oldTok, userId: "42" }, fp)

    const seenAuth = []
    const seenTokens = []
    let round = 0
    const fetchImpl = async (url, init = {}) => {
      const u = String(url)
      const headers = new Headers(init.headers ?? {})
      if (u.includes("/uc/token/refresh")) return res({ code: 412, msg: "TOKEN_INVALID" })
      if (u.includes("/vc/api/capabilities")) {
        const auth = headers.get("authorization") ?? ""
        seenAuth.push(auth)
        // 严格上游：Bearer 值带前后空白一律 401（实测部分网关/代理严格校验）
        const value = auth.replace(/^Bearer\s+/u, "")
        if (value !== value.trim()) return res({ code: 403, msg: "TOKEN_MISSION" }, 401)
        return res({ code: 0, data: {} })
      }
      return res({ code: 0, data: {} })
    }
    const bridge = async ({ token }) => {
      round += 1
      if (round === 1) {
        // 模拟并发腿（保活/工具刷新）在首轮期间把带空白的更新令牌写进分会话
        writeSession(dir, { webToken: `  ${newTok}  `, userId: "42" }, fp)
        return { ok: false, reason: "auth", error: "412: TOKEN_INVALID", promptSent: false, deltasEmitted: false }
      }
      seenTokens.push(token)
      return { ok: true, text: "ordered-output" }
    }
    const loader = createLoader({ directory: dir, fetchImpl, bridge })
    const api = await loader(async () => ({ key: oldTok, metadata: { userId: "42" } }))
    const response = await api.fetch("https://llm.runninghub.cn/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "free-deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false })
    })
    assert.equal(response.status, 200, `自愈必须成功重试：seenAuth=${JSON.stringify(seenAuth)} rounds=${round}`)
    assert.equal(round, 2)
    assert.deepEqual(seenTokens, [newTok], "第二轮必须用 trim 后的新令牌")
    assert.ok(seenAuth.every((a) => { const v = a.replace(/^Bearer\s+/u, ""); return v === v.trim() }), "验真 Bearer 不得带空白")
    assert.equal(readSession(dir, fp).webToken, newTok, "落盘令牌必须干净（无空白污染）")
  } finally {
    recent().clear()
    if (saved.store === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = saved.store
    if (saved.session === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = saved.session
    rmSync(dir, { recursive: true, force: true })
  }
})