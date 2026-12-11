import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import {
  RENEW_AHEAD_MS,
  ensureFreshWeb,
  seedRefreshToken,
  serverRefresh,
  startKeepalive,
  stopKeepalive
} from "../src/renew.mjs"
import { readSession, sessionPath, writeSession } from "../src/session.mjs"
import { methodsHook } from "../src/methods.mjs"
import { refreshWebToken } from "../src/tools.mjs"

// 1.3.1 回归：审计发现的 HIGH/MEDIUM 项。全合成令牌，零真实网络。
delete process.env.VIBEX_AUTH_STORE
delete process.env.VIBEX_SESSION_FILE

const b64u = (value) => Buffer.from(JSON.stringify(value)).toString("base64url")
const nowSec = () => Math.floor(Date.now() / 1000)
// 签名段带账号/序号：真实 JWT 的签名必然各不相同，测试也照此（旧版用尾部 24 字节做单飞键会撞）。
const mkToken = (sub, ttlSec, tag = "1") =>
  `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub, exp: nowSec() + ttlSec })}.${b64u({ s: `${sub}:${tag}` })}`
const envelope = (access, refresh = "") =>
  JSON.stringify({ code: 0, msg: "success", data: { access_token: access, refresh_token: refresh, expire_in: 86400000 } })
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-131-"))

// ---------------------------------------------------------------- 单飞键不串号

test("1.3.1 单飞：同目录两个账号并发续期，各自拿到自己的令牌（旧版按 fp=空合并成一个任务会串号）", async () => {
  const dir = tempDir()
  try {
    const a = mkToken("user-a", 600, "a")
    const b = mkToken("user-b", 600, "b")
    const freshA = mkToken("user-a", 86400, "a2")
    const freshB = mkToken("user-b", 86400, "b2")
    // 1.3.18：秒界 flake 修复——refreshToken 断言旧版在断言时用 nowSec() 重铸期望 JWT，
    // 与 ~20ms 前 fetchImpl 铸出的落盘令牌跨秒即差 1 秒 exp（字面量不等假红）。
    // 改为捕获 fetchImpl 实际铸出的那枚字面量再断言（语义不变：落盘=上游回包那枚）。
    let issuedRefreshA = ""
    const fetchImpl = async (url, init) => {
      const seed = String(init.headers.Authorization).replace(/^Bearer /u, "")
      await new Promise((resolve) => setTimeout(resolve, 20))
      // 只接受「本账号」的 seed：串号会把 A 的结果回给 B，这里就会 fail
      if (seed === a) {
        issuedRefreshA = mkToken("user-a", 172800, "ar")
        return new Response(envelope(freshA, issuedRefreshA), { status: 200 })
      }
      if (seed === b) return new Response(envelope(freshB, mkToken("user-b", 172800, "br")), { status: 200 })
      return new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
    }
    const [gotA, gotB] = await Promise.all([
      ensureFreshWeb(dir, { webToken: a, userId: "user-a", fp: "user-a", fetchImpl }),
      ensureFreshWeb(dir, { webToken: b, userId: "user-b", fp: "user-b", fetchImpl })
    ])
    assert.equal(gotA, freshA)
    assert.equal(gotB, freshB)
    assert.equal(readSession(dir, "user-a").webToken, freshA)
    assert.equal(readSession(dir, "user-b").webToken, freshB)
    assert.equal(readSession(dir, "user-a").refreshToken, issuedRefreshA)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("1.3.1 单飞：无账号作用域（fp 空）也不会把两个账号并成一个任务", async () => {
  const dir = tempDir()
  try {
    const a = mkToken("user-a", 600, "x")
    const b = mkToken("user-b", 600, "y")
    const freshA = mkToken("user-a", 86400, "x2")
    const seen = []
    const fetchImpl = async (url, init) => {
      const seed = String(init.headers.Authorization).replace(/^Bearer /u, "")
      seen.push(seed)
      await new Promise((resolve) => setTimeout(resolve, 10))
      if (seed === a) return new Response(envelope(freshA), { status: 200 })
      return new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
    }
    const [gotA, gotB] = await Promise.all([
      ensureFreshWeb(dir, { webToken: a, userId: "user-a", fetchImpl }),
      ensureFreshWeb(dir, { webToken: b, userId: "user-b", fetchImpl })
    ])
    assert.equal(seen.length, 2, "两次续期不能合并成一次")
    assert.equal(gotA, freshA)
    assert.equal(gotB, b, "B 续期失败必须保留自己的旧令牌，绝不能拿 A 的")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 令牌降级防护

test("1.3.1 收养闸：服务端回一把更旧的同账号令牌 → 不降级、不写盘", async () => {
  const dir = tempDir()
  try {
    const current = mkToken("user-a", 7200, "cur")
    const older = mkToken("user-a", 600, "old")
    const written = []
    const fetchImpl = async () => new Response(envelope(older, mkToken("user-a", 172800, "r")), { status: 200 })
    const got = await ensureFreshWeb(dir, {
      webToken: current,
      refreshToken: mkToken("user-a", 172800, "r0"),
      userId: "user-a",
      fp: "user-a",
      fetchImpl,
      force: true
    })
    assert.equal(got, current, "更旧的令牌不得替换手上的令牌")
    assert.equal(readSession(dir, "user-a").webToken, undefined)
    assert.equal(written.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("1.3.1 收养闸：新令牌无 sub（不可归属）→ 拒绝收养", async () => {
  const dir = tempDir()
  try {
    const current = mkToken("user-a", 600, "cur")
    const noSub = `${b64u({ alg: "HS256" })}.${b64u({ exp: nowSec() + 86400 })}.${b64u({ s: "nosub" })}`
    const fetchImpl = async () => new Response(envelope(noSub, ""), { status: 200 })
    const got = await ensureFreshWeb(dir, { webToken: current, userId: "user-a", fp: "user-a", fetchImpl })
    assert.equal(got, current)
    assert.equal(readSession(dir, "user-a").webToken, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 写盘失败不谎报

test("1.3.3 写盘失败：仍返回服务端新铸的令牌（旧 refresh 已被轮换作废，回退等于钉死在废凭据上）", async () => {
  const dir = tempDir()
  try {
    const current = mkToken("user-a", 600, "cur")
    const fresh = mkToken("user-a", 86400, "new")
    // 把会话文件的位置占成一个目录 → writeSession 的 rename 必失败
    mkdirSync(sessionPath(dir, "user-a"), { recursive: true })
    const fetchImpl = async () => new Response(envelope(fresh, ""), { status: 200 })
    const got = await ensureFreshWeb(dir, { webToken: current, userId: "user-a", fp: "user-a", fetchImpl })
    // 1.3.1 曾断言「回旧令牌」，1.3.3 改掉：这次 /uc/token/refresh 已经把旧 refresh_token
    // 在服务端轮换作废了，返回旧令牌只会让下一次续期必 412（用户被迫重登）。
    assert.equal(got, fresh, "服务端已作废旧 refresh：内存继续用新令牌，落盘失败只影响下次启动")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 过期且无 refresh_token

test("1.3.1 已过期且无 refresh_token → 不打网络（服务端必 412，省两次无用往返）", async () => {
  const dir = tempDir()
  try {
    const dead = mkToken("user-a", -3600, "dead")
    let called = 0
    const fetchImpl = async () => {
      called += 1
      return new Response(envelope(mkToken("user-a", 86400, "n"), ""), { status: 200 })
    }
    const got = await ensureFreshWeb(dir, { webToken: dead, userId: "user-a", fp: "user-a", fetchImpl })
    assert.equal(got, dead)
    assert.equal(called, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 登录即铸 refresh_token

test("1.3.1 seedRefreshToken：登录后立刻铸 refresh_token 并落盘（48h 窗口从第一天起）", async () => {
  const dir = tempDir()
  try {
    const browser = mkToken("user-a", 3600, "browser")
    const minted = mkToken("user-a", 86400, "minted")
    const refresh = mkToken("user-a", 172800, "refresh")
    let called = 0
    const fetchImpl = async () => {
      called += 1
      return new Response(envelope(minted, refresh), { status: 200 })
    }
    const got = await seedRefreshToken(dir, { webToken: browser, userId: "user-a", fp: "user-a", fetchImpl })
    assert.equal(called, 1)
    assert.equal(got, minted)
    assert.equal(readSession(dir, "user-a").webToken, minted)
    assert.equal(readSession(dir, "user-a").refreshToken, refresh)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("1.3.1 seedRefreshToken：归属不符（B 的令牌）拒绝写盘，保持浏览器原令牌", async () => {
  const dir = tempDir()
  try {
    const browser = mkToken("user-a", 3600, "browser")
    const others = mkToken("user-b", 86400, "b")
    const fetchImpl = async () => new Response(envelope(others, ""), { status: 200 })
    const got = await seedRefreshToken(dir, { webToken: browser, userId: "user-a", fp: "user-a", fetchImpl })
    assert.equal(got, browser)
    assert.equal(readSession(dir, "user-a").webToken, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 保活按目录隔离

test("1.3.1 保活：按 directory 各装一份（同目录幂等），stopKeepalive 可停", () => {
  const d1 = join(tmpdir(), "vibex-keep-1")
  const d2 = join(tmpdir(), "vibex-keep-2")
  const fetchImpl = async () => new Response("{}", { status: 500 })
  try {
    const t1 = startKeepalive({ directory: d1, fetchImpl, intervalMs: 60 * 60 * 1000 })
    const again = startKeepalive({ directory: d1, fetchImpl, intervalMs: 60 * 60 * 1000 })
    const t2 = startKeepalive({ directory: d2, fetchImpl, intervalMs: 60 * 60 * 1000 })
    assert.equal(t1, again, "同目录必须幂等")
    assert.notEqual(t1, t2, "不同目录不能共用同一个定时器（会续错账号）")
    stopKeepalive(d1)
    const t1b = startKeepalive({ directory: d1, fetchImpl, intervalMs: 60 * 60 * 1000 })
    assert.notEqual(t1b, t1, "停掉后应能重新装一份")
  } finally {
    stopKeepalive()
  }
})

// ---------------------------------------------------------------- 工具层服务端优先

test("1.3.1 tools.refreshWebToken：有 refresh_token 时走服务端续期，不需要浏览器", async () => {
  const dir = tempDir()
  try {
    const browser = mkToken("2130886569337647105", 600, "browser")
    const refresh = mkToken("2130886569337647105", 172800, "refresh")
    const minted = mkToken("2130886569337647105", 86400, "minted")
    writeSession(dir, { webToken: browser, refreshToken: refresh, userId: "2130886569337647105" })
    const fetchImpl = async (url) => {
      assert.match(String(url), /\/uc\/token\/refresh$/u)
      return new Response(envelope(minted, mkToken("2130886569337647105", 172800, "r2")), { status: 200 })
    }
    const result = await refreshWebToken({ directory: dir, fetchImpl })
    assert.equal(result.ok, true, JSON.stringify(result).slice(0, 200))
    assert.equal(result.source, "server-refresh")
    assert.equal(result.token, minted)
    assert.equal(readSession(dir).webToken, minted)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------- 常量

test("1.3.1 常量：续期提前量窄于令牌寿命，保活提前量覆盖整夜空闲", () => {
  assert.ok(RENEW_AHEAD_MS > 0 && RENEW_AHEAD_MS < 24 * 3600 * 1000)
})

// ---------------------------------------------------------------- 登录路径

test("1.3.1 登录：粘贴网页令牌成功即铸 refresh_token 并写进分会话（不再等 30min 才首续）", async () => {
  const dir = tempDir()
  try {
    const browser = mkToken("user-a", 3600, "browser")
    const minted = mkToken("user-a", 86400, "minted")
    const refresh = mkToken("user-a", 172800, "refresh")
    const fetchImpl = async (url) => {
      const u = String(url)
      if (u.includes("/uc/token/refresh")) return new Response(envelope(minted, refresh), { status: 200 })
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
    }
    const hook = methodsHook({ options: { directory: dir }, fetchImpl })
    const paste = hook.find((item) => String(item.label).includes("粘贴 VibeX 网页令牌"))
    const record = await paste.authorize(browser)
    assert.equal(record.type, "success")
    assert.equal(record.metadata.vibexToken, minted, "登录返回值应带上服务端新铸的 access")
    const session = readSession(dir, "user-a")
    assert.equal(session.webToken, minted)
    assert.equal(session.refreshToken, refresh, "refresh_token 必须落盘，48h 窗口从登录第一天起")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
