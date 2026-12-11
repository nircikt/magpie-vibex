import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { invalidateJsonCache } from "../src/json-cache.mjs"
import { createVibexPlugin } from "../src/plugin.mjs"

// 1.3.2 契约回归（只针对宿主 magpie.exe 里读到的真实调用形状，全部用合成令牌，零真实上游）：
//   renewLocked：`a.refresh(JSON.parse(JSON.stringify(was)), provider)` —— 入参是**账号记录对象**
//   renewAt：`stored.type === "oauth" && Number(stored.expires) > 0` 才排程续期
//   save：`"refresh" in result` → 落 type:"oauth"（否则 type:"api"，永不续期）
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (sub, exp = Math.floor(Date.now() / 1000) + 7200) =>
  `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({ sub, exp })}.synthetic-signature`
const TOKEN_OLD = fakeJwt("user-a", Math.floor(Date.now() / 1000) + 600)
const TOKEN_NEW = fakeJwt("user-a")
const TOKEN_OTHER = fakeJwt("user-b")
const REAL_KEY = "rh-" + "0123456789abcdef".repeat(2)

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "vibex-132-"))
  const store = join(dir, "plugin-auth.json")
  const session = join(dir, "vibex-session.json")
  writeFileSync(store, "{}")
  writeFileSync(session, "{}")
  const prev = { store: process.env.VIBEX_AUTH_STORE, session: process.env.VIBEX_SESSION_FILE }
  process.env.VIBEX_AUTH_STORE = store
  process.env.VIBEX_SESSION_FILE = session
  return {
    dir,
    store,
    session,
    restore() {
      if (prev.store === undefined) delete process.env.VIBEX_AUTH_STORE
      else process.env.VIBEX_AUTH_STORE = prev.store
      if (prev.session === undefined) delete process.env.VIBEX_SESSION_FILE
      else process.env.VIBEX_SESSION_FILE = prev.session
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

// 验真/钱包/信息一律 200；续期端点 412（本用例只走「分会话里已有更新令牌」的分支）
const okFetch = async (url) => {
  const u = String(url)
  if (u.includes("/token/refresh")) return new Response(JSON.stringify({ code: 412, msg: "TOKEN_INVALID" }), { status: 200 })
  return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 })
}

const scopedPath = (env, userId) => `${env.session.replace(/\.json$/u, "")}-${userId}.json`

test("1.3.2-P0：auth.refresh 接受账号**记录对象**（宿主 renewLocked 的实调形状），并回毫秒 expires", async () => {
  const env = tempEnv()
  try {
    writeFileSync(scopedPath(env, "user-a"), JSON.stringify({ webToken: TOKEN_NEW, userId: "user-a" }))
    invalidateJsonCache(scopedPath(env, "user-a"))
    const plugin = createVibexPlugin({ directory: env.dir }, okFetch)
    assert.equal(typeof plugin.auth.refresh, "function")
    // 宿主传的是 JSON 克隆后的记录对象，不是 getAuth 函数
    const updated = await plugin.auth.refresh({
      key: TOKEN_OLD,
      access: TOKEN_OLD,
      metadata: { vibexToken: TOKEN_OLD, userId: "user-a" }
    })
    assert.ok(updated, "同账号应续期成功")
    assert.equal(updated.metadata.vibexToken, TOKEN_NEW)
    assert.equal(updated.type, undefined, "合并语义不带 type")
    assert.equal(typeof updated.expires, "number", "必须回 expires（否则宿主 renewAt 恒 0/过期 → 每请求续一次）")
    assert.ok(updated.expires > Date.now(), "expires 必须是未来的毫秒时间戳")
  } finally {
    env.restore()
  }
})

test("1.3.2-P0：refresh 归属不符/无更新令牌时返回 undefined（交给宿主 failedRenewal 退避）", async () => {
  const env = tempEnv()
  try {
    writeFileSync(scopedPath(env, "user-a"), JSON.stringify({ webToken: TOKEN_OTHER, userId: "user-b" }))
    invalidateJsonCache(scopedPath(env, "user-a"))
    const plugin = createVibexPlugin({ directory: env.dir }, okFetch)
    const record = { key: TOKEN_OLD, access: TOKEN_OLD, metadata: { vibexToken: TOKEN_OLD, userId: "user-a" } }
    assert.equal(await plugin.auth.refresh(record), undefined, "userId 不符必须拒绝")
    // 函数形态（旧契约）仍要能用，防止宿主别处回退到 getAuth 写法
    const viaFn = await plugin.auth.refresh(async () => record)
    assert.equal(viaFn, undefined)
  } finally {
    env.restore()
  }
})

test("1.3.2-P1：两条粘贴登录都声明 password prompt（否则宿主自己弹框、authorize 永远收到空答案）", () => {
  const plugin = createVibexPlugin({ directory: undefined }, okFetch)
  const apis = plugin.auth.methods.filter((m) => m.type === "api" && typeof m.authorize === "function")
  assert.ok(apis.length >= 2, "至少两条粘贴式 api 方法")
  for (const method of apis) {
    assert.ok(Array.isArray(method.prompts), `${method.label} 缺少 prompts`)
    assert.ok(
      method.prompts.some((p) => p?.type === "password" && typeof p.key === "string" && p.key),
      `${method.label} 必须有一个 password prompt（宿主 keyAsked() 的判定条件）`
    )
  }
})

test("1.3.2-P0：successOf 只在网页令牌账号上声明 refresh/expires（API Key 账号保持 api 形状）", async () => {
  const src = readFileSync(new URL("../src/methods.mjs", import.meta.url), "utf8")
  // 宿主 save()：`"refresh" in result` → type:"oauth"（才会被 renewAt 排程）。
  // 静态 API Key 没有续期端点，若也声明了 refresh，宿主会每 24h 调一次并最终标成续期失败。
  assert.match(src, /credentialKind\(token\) === "web" && jwtExpiry\(token\)/u, "record 的续期字段必须按 web 令牌判定")
  assert.match(src, /refresh: refreshToken \|\| token/u)
  assert.match(src, /expires: jwtExpiry\(token\)/u)
  // 「apiKey: \"\" 抹掉已铸 key」的回归：空串不得进 writeSession 的 patch
  assert.match(src, /\.\.\.\(backupApiKey \? \{ apiKey: backupApiKey \} : \{\}\)/u, "空 apiKey 不得覆盖已存盘的有效 key")
})
