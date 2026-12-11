import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { scanLocalTokens, pickBrowserToken } from "../src/local-import.mjs"
import { isFullKey, resolveChatKey } from "../src/rh-key.mjs"
import { readSession, writeSession, sessionPath } from "../src/session.mjs"
import { currentCredential } from "../src/store.mjs"
import { TOOL_DEFINITIONS, buildTools, refreshWebToken } from "../src/tools.mjs"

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

// ---------------------------------------------------------------- refreshWebToken

test("refreshWebToken：roots 注入假 leveldb + mock 验真 → 写 session", async () => {
  const dir = tempDir()
  const storeDir = tempDir("vibex-store-")
  try {
    const root = join(dir, "Chrome")
    const token = fakeToken()
    putLevelDbToken(root, "Default", "000009.log", "https://www.runninghub.cn", token)
    const result = await refreshWebToken({
      roots: [["Chrome", root]],
      directory: storeDir,
      fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    })
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 200))
    assert.equal(result.token, token)
    assert.equal(readSession(storeDir).webToken, token)
    assert.equal(readSession(storeDir).chatKeySource, "local-refresh")
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test("refreshWebToken：本机没有登录态时给出明确错误（且不做无意义的服务端续期）", async () => {
  const dir = tempDir()
  try {
    let called = 0
    const result = await refreshWebToken({
      directory: dir,
      roots: [["Chrome", join(dir, "nothing")]],
      fetchImpl: async () => {
        called += 1
        throw new Error("无可用令牌时不该打网络")
      }
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /本机浏览器/u)
    assert.equal(called, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- buildTools 重试

test("buildTools：auth 失败 → 注入的 refreshWebToken 刷新 → 重跑一次成功", async () => {
  const original = TOOL_DEFINITIONS.account.execute
  let calls = 0
  let refreshCalls = 0
  TOOL_DEFINITIONS.account.execute = async () => {
    calls += 1
    return calls === 1 ? { ok: false, reason: "auth", error: "412 TOKEN_INVALID" } : { ok: true, retried: true }
  }
  try {
    const tools = buildTools({
      refreshWebToken: async () => {
        refreshCalls += 1
        return { ok: true, token: "fresh" }
      }
    })
    const result = await tools.account.execute({}, {})
    assert.equal(result.ok, true)
    assert.equal(result.retried, true)
    assert.equal(calls, 2)
    assert.equal(refreshCalls, 1)
  } finally {
    TOOL_DEFINITIONS.account.execute = original
  }
})

test("buildTools：两次都失败 → 返回第二次结果并在 hint 说明已尝试本机刷新", async () => {
  const original = TOOL_DEFINITIONS.account.execute
  let calls = 0
  TOOL_DEFINITIONS.account.execute = async () => {
    calls += 1
    return { ok: false, reason: "auth", error: `412 TOKEN_INVALID (第${calls}次)` }
  }
  try {
    const tools = buildTools({ refreshWebToken: async () => ({ ok: true, token: "fresh" }) })
    const result = await tools.account.execute({}, {})
    assert.equal(result.ok, false)
    assert.equal(calls, 2)
    assert.match(result.error, /第2次/u)
    assert.match(result.hint, /刷新/u)
  } finally {
    TOOL_DEFINITIONS.account.execute = original
  }
})

test("buildTools：刷新失败不重跑；非 auth 失败不触发刷新；abort 仍透传", async () => {
  const original = TOOL_DEFINITIONS.account.execute
  let calls = 0
  let refreshCalls = 0
  let sawSignal = false
  TOOL_DEFINITIONS.account.execute = async (ctx) => {
    calls += 1
    sawSignal = Boolean(ctx.signal)
    return calls === 1 ? { ok: false, reason: "auth", error: "TOKEN_INVALID" } : { ok: false, error: "boom" }
  }
  try {
    const tools = buildTools({ refreshWebToken: async () => { refreshCalls += 1; return { ok: false, error: "没有登录态" } } })
    const first = await tools.account.execute({}, { abort: new AbortController().signal })
    assert.equal(first.ok, false)
    assert.equal(calls, 1, "刷新失败不能重跑")
    assert.equal(refreshCalls, 1)
    assert.equal(sawSignal, true, "abort 必须转成 signal 透传")
    const second = await tools.account.execute({}, {})
    assert.equal(second.error, "boom")
    assert.equal(refreshCalls, 1, "非 auth 失败不触发刷新")
  } finally {
    TOOL_DEFINITIONS.account.execute = original
  }
})

// ---------------------------------------------------------------- api_key 工具

test("api_key：create 成功只输出掩码并写 session；reset 未确认必须拦下", async () => {
  const dir = tempDir("vibex-key-")
  try {
    writeSession(dir, { webToken: fakeToken() })
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => new Response(JSON.stringify({ code: 0, data: FAKE_KEY }), { status: 200 })
    })
    const created = await tools.api_key.execute({ action: "create" }, {})
    assert.equal(created.ok, true, JSON.stringify(created).slice(0, 200))
    assert.equal(created.created, true)
    assert.equal(created.keyPreview, `…${FAKE_KEY.slice(-4)}`)
    assert.equal(created.hint, "对话已可用")
    assert.ok(!JSON.stringify(created).includes(FAKE_KEY), "输出绝不能带完整 key")
    assert.equal(readSession(dir).apiKey, FAKE_KEY)
    assert.equal(readSession(dir).chatKeySource, "auto:create")

    const blocked = await tools.api_key.execute({ action: "reset" }, {})
    assert.equal(blocked.ok, false)
    assert.equal(blocked.needConfirm, true)
    assert.match(blocked.error, /失效/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("api_key：status 返回掩码 + session 是否已存完整 key", async () => {
  const dir = tempDir("vibex-key-")
  try {
    writeSession(dir, { webToken: fakeToken(), apiKey: FAKE_KEY })
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: 0, data: { normalApiKey: "a1b2****c5d6" } }), { status: 200 })
    })
    const status = await tools.api_key.execute({ action: "status" }, {})
    assert.equal(status.ok, true)
    assert.equal(status.hasPersonal, true)
    assert.equal(status.personalMasked, "a1b2****c5d6")
    assert.equal(status.sessionKeySaved, true)
    assert.ok(!JSON.stringify(status).includes(FAKE_KEY))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("工具总数为 17（新增 api_key）", () => {
  assert.equal(Object.keys(TOOL_DEFINITIONS).length, 17)
  assert.ok(TOOL_DEFINITIONS.api_key)
  assert.deepEqual(TOOL_DEFINITIONS.api_key.args.properties.action.enum, ["status", "create", "reset"])
})