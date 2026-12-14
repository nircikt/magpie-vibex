import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { scanLocalTokens, pickBrowserToken } from "../src/local-import.mjs"
import { isFullKey, resolveChatKey } from "../src/rh-key.mjs"
import { readSession, writeSession, sessionPath } from "../src/session.mjs"
import { currentCredential } from "../src/store.mjs"

// 本文件一律用合成令牌/假 key（形状对、非真实），绝不写真实凭据。
delete process.env.VIBEX_AUTH_STORE
delete process.env.VIBEX_SESSION_FILE

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const SIG = "c2lnU2lnbmF0dXJl"
// 合成 key（拼接构造，形状对、非真实；绝不放真实形状的秘密值上盘）
const FAKE_KEY = "fake-" + "0123456789abcdef".repeat(2)

const fakeToken = (extra = {}) =>
  `${HEADER}.${payloadOf({
    sub: "2130886569337647105",
    epoch: 1,
    exp: Math.floor(Date.now() / 1000) + 3600,
    username: "u1",
    userRegion: "zh_CN",
    ...extra
  })}.${SIG}`

function tempDir(prefix = "vibex-refresh-") {
  return mkdtempSync(join(tmpdir(), prefix))
}

function putLevelDbToken(root, profile, fileName, host, token) {
  const leveldb = join(root, profile, "Local Storage", "leveldb")
  mkdirSync(leveldb, { recursive: true })
  const text = `_${host}\x00\x01Rh-Accesstoken\x01${token}`
  writeFileSync(join(leveldb, fileName), Buffer.from(text, "latin1"))
}

// ---------------------------------------------------------------- session / store

test("session：writeSession → readSession 往返（临时目录，不碰真凭据库）", () => {
  const dir = tempDir()
  try {
    assert.deepEqual(readSession(dir), {})
    const written = writeSession(dir, { webToken: "wt-1", apiKey: FAKE_KEY, chatKeySource: "auto:create" })
    assert.equal(written.ok, true)
    assert.equal(written.path, sessionPath(dir))
    const read = readSession(dir)
    assert.equal(read.webToken, "wt-1")
    assert.equal(read.apiKey, FAKE_KEY)
    assert.equal(read.chatKeySource, "auto:create")
    assert.ok(read.updatedAt > 0)
    // 合并写：不丢已有字段
    writeSession(dir, { webToken: "wt-2" })
    assert.equal(readSession(dir).webToken, "wt-2")
    assert.equal(readSession(dir).apiKey, FAKE_KEY)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("store：plugin-auth.json 没有该 provider 时用 session 兜底；session.webToken 覆盖旧值", () => {
  const dir = tempDir()
  try {
    // 1. 账号库不存在，但 session 有凭据 → 也能干活
    assert.equal(currentCredential(dir), null)
    writeSession(dir, { webToken: fakeToken(), apiKey: FAKE_KEY, userId: "42", name: "测试" })
    const fallback = currentCredential(dir)
    assert.ok(fallback)
    assert.equal(fallback.apiKey, FAKE_KEY)
    assert.equal(fallback.chatReady, true)
    assert.equal(fallback.userId, "42")

    // 2. 账号库里是旧令牌，该账号自己的分会话里是新令牌 → 覆盖（C3：会话按账号指纹分文件，
    //    全局文件里的别的账号会话不会串过来）
    const oldToken = fakeToken({ epoch: 0, exp: Math.floor(Date.now() / 1000) + 60 })
    const newToken = fakeToken({ epoch: 2 })
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: oldToken, metadata: { vibexToken: oldToken, userId: "9" } } }))
    writeSession(dir, { webToken: newToken, apiKey: FAKE_KEY }, "9")
    const merged = currentCredential(dir)
    assert.equal(merged.webToken, newToken)
    assert.equal(merged.apiKey, FAKE_KEY)
    // 旧全局文件里 userId 42 的会话不得染到账号 9（多账号隔离）
    assert.equal(merged.userId, "9")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- rh-key

test("rh-key：isFullKey 只认完整 key（掩码/JWT/短串都不算）", () => {
  assert.equal(isFullKey(FAKE_KEY), true)
  assert.equal(isFullKey("a1b2****c5d6"), false)
  assert.equal(isFullKey(fakeToken()), false)
  assert.equal(isFullKey(""), false)
  assert.equal(isFullKey("short"), false)
})

test("rh-key：resolveChatKey 在 code 301（已存在）时返回 needsReset，不做破坏操作", async () => {
  let calls = 0
  const resolved = await resolveChatKey(fakeToken(), {
    fetchImpl: async (url) => {
      calls += 1
      assert.match(String(url), /apiKey\/createConsumer/u)
      return new Response(JSON.stringify({ code: 301, msg: "PARAMS_INVALID" }), { status: 200 })
    }
  })
  assert.equal(calls, 1)
  assert.equal(resolved.ok, false)
  assert.equal(resolved.needsReset, true)
})

test("rh-key：resolveChatKey 首次创建成功返回完整 key 与 auto:create", async () => {
  const resolved = await resolveChatKey(fakeToken(), {
    fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: FAKE_KEY }), { status: 200 })
  })
  assert.equal(resolved.ok, true)
  assert.equal(resolved.key, FAKE_KEY)
  assert.equal(resolved.source, "auto:create")
})

// ---------------------------------------------------------------- local-import

test("local-import：HOST_TOKEN 从合成 latin1 文本取到 www 域令牌", () => {
  const dir = tempDir()
  try {
    const root = join(dir, "Chrome", "User Data")
    const token = fakeToken()
    putLevelDbToken(root, "Default", "000005.log", "https://www.runninghub.cn", token)
    const found = scanLocalTokens({ roots: [["Chrome", root]] })
    assert.equal(found.length, 1)
    assert.equal(found[0].token, token)
    assert.equal(found[0].host, "https://www.runninghub.cn")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("local-import：www 域令牌优先（哪怕 vibex 域 exp 更新）；pickBrowserToken 跳过过期", () => {
  const dir = tempDir()
  try {
    const rootA = join(dir, "A")
    const rootB = join(dir, "B")
    const vibexNew = fakeToken({ epoch: 3, exp: Math.floor(Date.now() / 1000) + 7200 })
    const wwwOld = fakeToken({ epoch: 4, exp: Math.floor(Date.now() / 1000) + 3600 })
    const wwwExpired = fakeToken({ epoch: 5, exp: Math.floor(Date.now() / 1000) - 100 })
    putLevelDbToken(rootA, "Default", "000001.log", "https://vibex.runninghub.cn", vibexNew)
    putLevelDbToken(rootA, "Profile 1", "000002.log", "https://www.runninghub.cn", wwwExpired)
    putLevelDbToken(rootB, "Default", "000003.log", "https://www.runninghub.cn", wwwOld)
    const roots = [["A", rootA], ["B", rootB]]
    const found = scanLocalTokens({ roots })
    assert.equal(found.length, 3)
    assert.equal(found[0].token, wwwOld, "www 域必须排最前")
    assert.equal(found[0].host, "https://www.runninghub.cn")
    const picked = pickBrowserToken({ roots })
    assert.equal(picked.token, wwwOld, "过期的 www 令牌要跳过")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
