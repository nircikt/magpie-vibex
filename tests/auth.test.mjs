import { strict as assert } from "node:assert"
import test from "node:test"

import {
  accountLabel,
  credentialKind,
  decodeJwt,
  isExpired,
  isJwt,
  normalizeKey,
  tenantOf,
  vibexHeaders
} from "../src/auth.mjs"

// 构造形状与真实 Rh-Accesstoken 完全一致的合成 JWT（绝不入库真实令牌）
const CLAIMS = {
  sub: "2130886569337647105",
  epoch: 1796877922757,
  exp: Math.floor(Date.now() / 1000) + 3600,
  created: 1796877922757,
  username: "c03b7ff61e2c0826eadfc2599495be59",
  userRegion: "zh_CN"
}
const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const WEB_TOKEN = `eyJGYWtlSGVhZGVyMQ.${payloadOf(CLAIMS)}.c2lnSignature01`
const OLD_TOKEN = `eyJGYWtlSGVhZGVyMQ.${payloadOf({ ...CLAIMS, exp: 1577836800 })}.c2lnSignature01`

test("normalizeKey 清理粘贴内容", () => {
  assert.equal(normalizeKey(" Bearer abc "), "abc")
  assert.equal(normalizeKey('"abc"'), "abc")
  assert.equal(normalizeKey("Rh-Accesstoken=eyJabc.def.ghi; Path=/"), "eyJabc.def.ghi")
})

test("凭据类型判定", () => {
  assert.equal(credentialKind(WEB_TOKEN), "web")
  assert.equal(credentialKind("rh-shared-key-123456"), "apiKey")
  assert.equal(credentialKind(""), "none")
})

test("JWT 解码与过期", () => {
  const claims = decodeJwt(WEB_TOKEN)
  assert.equal(claims.sub, "2130886569337647105")
  assert.equal(claims.username, "c03b7ff61e2c0826eadfc2599495be59")
  assert.equal(isJwt("not-a-token"), false)
  assert.equal(isJwt(WEB_TOKEN), true)
  assert.equal(isExpired(OLD_TOKEN), true)
  assert.equal(isExpired(WEB_TOKEN), false)
})

test("租户 id 由令牌确定性派生", () => {
  assert.equal(tenantOf("abc"), tenantOf("abc"))
  assert.notEqual(tenantOf("abc"), tenantOf("abd"))
  assert.match(tenantOf("abc"), /^[0-9a-f-]{36}$/u)
})

test("vibexHeaders 带齐 RH-TOKEN 与租户", () => {
  const headers = vibexHeaders("abc.def.ghi")
  assert.equal(headers.Authorization, "Bearer abc.def.ghi")
  assert.equal(headers["RH-TOKEN"], "abc.def.ghi")
  assert.ok(headers["X-Tenant-Id"])
  assert.equal(headers["X-Vibex-Locale"], "zh-CN")
})

test("账号标签", () => {
  assert.equal(accountLabel({ name: "小明" }), "小明")
  assert.equal(accountLabel({ userId: "2130886569337647105" }), "VibeX·647105")
})
