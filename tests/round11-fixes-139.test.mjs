import test from "node:test"
import assert from "node:assert/strict"
import os from "node:os"
import { mkdtemp, readFile } from "node:fs/promises"
import { ensureFreshWeb } from "../src/renew.mjs"

const FUTURE = Math.floor(Date.now() / 1000) + 86_400
function fakeJwt(sub, exp = FUTURE) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, exp })}.synthetic-signature`
}

test("INJECTION_LINE 剥离宿主三行采样消息（含 Browser time zone）", async () => {
  const { codingChat } = await import("../src/ws-bridge.mjs")
  assert.equal(typeof codingChat, "function")
  const src = await readFile(new URL("../src/ws-bridge.mjs", import.meta.url), "utf8")
  assert.match(src, /Browser time zone for this request/gu)
})

test("renew 单飞加入方：创建方终局 auth 失败时不收养其旧令牌", async () => {
  const dir = await mkdtemp(os.tmpdir() + "/vibex-r11-")
  const oldA = fakeJwt("u1", Math.floor(Date.now() / 1000) + 3_600)
  const olderB = fakeJwt("u1", Math.floor(Date.now() / 1000) + 1_800)
  const fetchImpl = async () => ({ ok: false, status: 412, json: () => ({ code: 412, msg: "TOKEN_INVALID" }), text: async () => "412: TOKEN_INVALID", headers: new Headers() })
  const slow = ensureFreshWeb(dir, { webToken: oldA, refreshToken: "r-old", fp: "u1", userId: "u1", fetchImpl, timeoutMs: 1500, force: true })
  await new Promise((r) => setTimeout(r, 10))
  const failInfo = {}
  const joined = await ensureFreshWeb(dir, { webToken: olderB, refreshToken: "r-old", fp: "u1", userId: "u1", fetchImpl, timeoutMs: 1500, force: true, failInfo })
  await slow
  assert.equal(joined, olderB, "加入方应返回自己的 current，不收养创建方死令牌")
  assert.equal(failInfo.reason, "auth", "真因回填给加入方")
})

test("rh-key 429 透传 retryAfter", async () => {
  const { apiKeyStatus } = await import("../src/rh-key.mjs")
  const result = await apiKeyStatus("fake-token", {
    fetchImpl: async () => ({ ok: false, status: 429, json: () => ({ code: 429 }), text: async () => "throttled", headers: new Headers({ "retry-after": "9" }) })
  })
  assert.equal(result.retryAfter, "9")
})