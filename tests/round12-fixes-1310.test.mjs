// 1.3.10 功能自检修复回归：verifyWebToken light 模式（全离线，零真实网络）。
import { strict as assert } from "node:assert"
import test from "node:test"

import { verifyWebToken } from "../src/auth.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })

test("verifyWebToken light：只打 capabilities 一条请求", async () => {
  const seen = []
  const token = fakeJwt({ sub: "7", nickName: "tester", exp: FUTURE })
  const fetchImpl = async (input) => {
    seen.push(String(input?.url ?? input))
    return jsonRes({ ok: true })
  }
  const out = await verifyWebToken(token, { fetchImpl, light: true })
  assert.equal(out.ok, true)
  assert.equal(out.light, true)
  assert.equal(out.userId, "7")
  assert.equal(out.name, "tester", "light 也要保留 JWT 里的显示名（调用方写会话要用）")
  assert.equal(seen.length, 1, `light 只应有 1 次请求，实际 ${seen.length}: ${seen.join(" | ")}`)
  assert.ok(seen[0].includes("/capabilities"))
})

test("verifyWebToken 全量：仍取 wallet + profile（登录主流程不退化）", async () => {
  const seen = []
  const token = fakeJwt({ sub: "7", exp: FUTURE })
  const fetchImpl = async (input) => {
    const url = String(input?.url ?? input)
    seen.push(url)
    if (url.includes("/capabilities")) return jsonRes({ mini_program: true })
    if (url.includes("/wallet-balance")) return jsonRes({ point_balance: 30 })
    return jsonRes({ nickName: "full" })
  }
  const out = await verifyWebToken(token, { fetchImpl })
  assert.equal(out.ok, true)
  assert.equal(out.light, undefined)
  assert.ok(out.wallet, "全量必须带 wallet")
  assert.ok(seen.length >= 3, `全量应有 capabilities+wallet+profile，实际 ${seen.length}`)
})