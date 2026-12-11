import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { LOCAL_IMPORT_HINT, scanLocalApiKey, scanLocalTokens } from "../src/local-import.mjs"
import { currentCredential, readCredential } from "../src/store.mjs"
import { clearGalleryCache, buildTools } from "../src/tools.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"

test("scanLocalApiKey 读环境变量", () => {
  // RunningHub 真 key 是 32 位无点串；1.3.2 起必须过 isFullKey（非掩码、非 JWT、≥16 字符）
  const full = "0123456789abcdef0123456789abcdef" // synthetic fixture，非真实凭据
  assert.deepEqual(scanLocalApiKey({ env: { RH_API_KEY: full } }), { key: full, source: "env:RH_API_KEY" })
  assert.deepEqual(scanLocalApiKey({ env: {} }), null)
  const jwt = `${HEADER}.${payloadOf({ sub: "1" })}.c2lnSig01`
  assert.deepEqual(scanLocalApiKey({ env: { RH_API_KEY: jwt } }), null)
  // 形状不对的值不能再被当 API Key 收下（否则顶掉可用的 web-token 兜底 → 每次对话 401）
  assert.equal(scanLocalApiKey({ env: { RH_API_KEY: "1" } }), null)
  assert.equal(scanLocalApiKey({ env: { RH_API_KEY: "abc def\u0000x" } }), null)
  // 掩码（xxxx****xxxx）也不行：那不是可用 key
  assert.equal(scanLocalApiKey({ env: { RH_API_KEY: "0123456789abcdef********" } }), null)
})

test("scanLocalTokens 从 LevelDB 文件里挖出 RunningHub 令牌（键名同块）", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-test-"))
  try {
    const browserRoot = join(dir, "Chrome", "User Data", "Default", "Local Storage", "leveldb")
    mkdirSync(browserRoot, { recursive: true })
    const claims = { sub: "2130886569337647105", epoch: 1, exp: Math.floor(Date.now() / 1000) + 3600, username: "u1", userRegion: "zh_CN" }
    const token = `${HEADER}.${payloadOf(claims)}.c2lnSig01`
    writeFileSync(join(browserRoot, "002736.log"), Buffer.from(`Rh-Accesstoken\x01${token}`, "latin1"))
    const found = scanLocalTokens({ env: {}, platform: "win32", roots: [["Chrome", join(dir, "Chrome", "User Data")]] })
    assert.equal(found.length, 1)
    assert.equal(found[0].token, token)
    assert.equal(found[0].browser, "Chrome")
    assert.equal(found[0].userId, "2130886569337647105")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("scanLocalTokens：别的 JWT（无 RH 载荷）不收", () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-test-"))
  try {
    const leveldb = join(dir, "Default", "Local Storage", "leveldb")
    mkdirSync(leveldb, { recursive: true })
    const alien = `${HEADER}.${payloadOf({ aud: "x", iss: "y" })}.c2lnSig01`
    writeFileSync(join(leveldb, "000003.log"), Buffer.from(`something\x01${alien}`, "latin1"))
    const found = scanLocalTokens({ env: {}, platform: "win32", roots: [["Chrome", dir]] })
    assert.equal(found.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readCredential 按类型分流（网页令牌 vs API Key）", () => {
  const jwt = `${HEADER}.${payloadOf({ sub: "1" })}.c2lnSig01`
  assert.equal(readCredential({ key: jwt }).webToken, jwt)
  assert.equal(readCredential({ key: "rh-key" }).apiKey, "rh-key")
  assert.equal(readCredential({ key: "rh-key", metadata: { vibexToken: jwt } }).webToken, jwt)
})

test("currentCredential：无账号返回 null；支持 ctx.directory", () => {
  const jwt = `${HEADER}.${payloadOf({ sub: "1" })}.c2lnSig01`
  assert.equal(currentCredential(join(tmpdir(), "vibex-empty-", String(Date.now()))), null)

  const dir = mkdtempSync(join(tmpdir(), "vibex-store-"))
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: jwt, metadata: { userId: "9" } } }))
    const fromDir = currentCredential(dir)
    assert.equal(fromDir.webToken, jwt)
    assert.equal(fromDir.userId, "9")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("gallery 工具走本地缓存与过滤（4.7MB 只拉一次）", async () => {
  clearGalleryCache()
  let calls = 0
  const item = (id, category, title) => ({
    app_id: id,
    title,
    gallery_category: category,
    gallery_industry: "design",
    recommend_score: 100,
    pv: 10,
    favorite_users: 1,
    author: "rh",
    created_at: "2026-12-01T00:00:00Z",
    updated_at: "2026-12-01T00:00:00Z",
    publish_url: "https://x.apps.vibex.cn/",
    summary: "s"
  })
  const jwt = `${HEADER}.${payloadOf({ sub: "7", exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`
  const storeDir = mkdtempSync(join(tmpdir(), "vibex-store-"))
  writeFileSync(join(storeDir, "plugin-auth.json"), JSON.stringify({ vibex: { key: jwt, metadata: { vibexToken: jwt, userId: "7" } } }))
  try {
    const tools = buildTools({
      directory: storeDir,
      fetchImpl: async () => {
        calls += 1
        return new Response(JSON.stringify({ items: [item("a", "games", "贪吃蛇"), item("b", "games", "俄罗斯方块")] }), { status: 200 })
      }
    })
    const first = await tools.gallery.execute({ category: "games", query: "贪吃蛇" }, { directory: storeDir })
    const second = await tools.gallery.execute({}, { directory: storeDir })
    assert.equal(first.ok, true, `first.ok 应为 true：${JSON.stringify(first).slice(0, 200)}`)
    assert.equal(first.matched, 1)
    assert.equal(first.items[0].title, "贪吃蛇")
    assert.equal(second.cached, true)
    assert.equal(calls, 1)
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test("未登录时工具给出清晰指引而不是抛错；abort 会传进请求", async () => {
  clearGalleryCache()
  const savedStore = process.env.VIBEX_AUTH_STORE
  process.env.VIBEX_AUTH_STORE = join(mkdtempSync(join(tmpdir(), "vibex-store-")), "plugin-auth.json")
  try {
    const tools = buildTools({ fetchImpl: async () => new Response("{}", { status: 200 }) })
    const result = await tools.apps.execute({})
    assert.equal(result.ok, false)
    assert.match(result.hint || result.error, /登录/)
    assert.match(LOCAL_IMPORT_HINT, /vibex\.runninghub\.cn/)
  } finally {
    process.env.VIBEX_AUTH_STORE = savedStore
  }
})

test("usage：tokens_weighted 缺失时不写 used（绝不填 0）", async () => {
  const { usageHook } = await import("../src/usage.mjs")
  const jwt = `${HEADER}.${payloadOf({ sub: "5" })}.c2lnSig01`
  const usage = usageHook({
    fetchImpl: async (url) => new Response(JSON.stringify({ code: 0, data: { daily_token_limit_weighted: 100 } }), { status: 200 })
  })
  const value = await usage(async () => ({ key: jwt, metadata: { vibexToken: jwt } }))
  const liteWindow = value.windows.find((w) => w.id === "vibex-lite-daily")
  assert.ok(liteWindow)
  assert.equal(liteWindow.used, undefined)
  assert.equal(liteWindow.display, undefined)
})

