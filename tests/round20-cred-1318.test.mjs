// 第18轮（1.3.18）凭据/续期/装配/跨文件接缝审计回归。
// 全部本地合成夹具 + 桩 fetch，零真实上游、零真实凭据。
// 每条「缺陷N」用例对应一处本轮实测确认的缺陷（修前红/修后绿）；对照用例钉住既有行为防漂移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ensureFreshWeb, startKeepalive, stopKeepalive } from '../src/renew.mjs'
import { jwtExpiry } from '../src/auth.mjs'
import { usageHook } from '../src/usage.mjs'
import { scanLocalTokens, pickBrowserToken } from '../src/local-import.mjs'
import { readSession, writeSession } from '../src/session.mjs'

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
// nonce 保证每枚夹具令牌字面量唯一：usage 缓存/单飞按令牌字面量键控且挂 globalThis，
// 同秒生成的同 sub 同 exp 令牌会跨用例命中彼此缓存（假绿/假红）。
let seq = 0
const jwt = (claims = {}, hours = 8) => [
  b64({ alg: 'HS256', typ: 'JWT' }),
  b64({ exp: Math.floor(Date.now() / 1000) + hours * 3600, username: 'synthetic', epoch: 1, nonce: (seq += 1), ...claims }),
  'synthetic-signature'
].join('.')
const res = (obj, status = 200) => new Response(JSON.stringify(obj), { status })
const recent = () => (globalThis['magpie.vibex.renewRecent'] ??= new Map())

// 每个用例独立临时目录 + 清空跨路径共享槽；env 覆盖清零，保证 storePath/sessionPath 走目录口径。
const fixture = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibex-r20-cred-'))
  const saved = { store: process.env.VIBEX_AUTH_STORE, session: process.env.VIBEX_SESSION_FILE }
  delete process.env.VIBEX_AUTH_STORE
  delete process.env.VIBEX_SESSION_FILE
  const clear = () => {
    recent().clear()
    globalThis.__magpieVibexUsage?.clear?.()
    globalThis.__magpieVibexUsageInflight?.clear?.()
    globalThis['magpie.vibex.renewTasks']?.clear?.()
    globalThis['magpie.vibex.keyTasks']?.clear?.()
  }
  clear()
  try {
    await fn(dir)
  } finally {
    stopKeepalive(dir)
    clear()
    if (saved.store === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = saved.store
    if (saved.session === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = saved.session
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 缺陷 1：renew.startKeepalive 的 tick 把分会话令牌无条件喂给 ensureFreshWeb，
//   绕过 currentCredential 已做好的 newerWebToken 择优（1.3.6「会话无条件优先」同族漏网）。
//   后果：宿主记录里 24h 新令牌永远不被保活看到；会话停在旧令牌 + 已消费 refresh 时，
//   每 30min 白打 412 + 空烧一次轮换，会话永远修不回来。
// ---------------------------------------------------------------------------
test('缺陷1 保活 tick：记录令牌够新鲜时不得因旧会话令牌打网络', fixture(async (dir) => {
  const A1 = jwt({ sub: '111111' }, 1)   // 分会话里的旧令牌（剩 ~1h < 保活 ahead 12h）
  const A2 = jwt({ sub: '111111' }, 24)  // 宿主记录里的新令牌（剩 24h，本不该触发任何网络）
  writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({ vibex: { key: A2, metadata: { vibexToken: A2, userId: '111111' } } }))
  writeSession(dir, { webToken: A1, userId: '111111', refreshToken: 'consumed-R' }, '111111')
  let calls = 0
  startKeepalive({ directory: dir, fetchImpl: async () => { calls += 1; return res({ code: 412, msg: 'TOKEN_INVALID' }) }, intervalMs: 3_600_000 })
  // 装载即跑一次 tick。修前：tick 传 session.webToken（remaining<12h）→ 打网络；修后传择优的 A2 → 零网络早退。
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(calls, 0, '记录令牌 remaining 24h > ahead 12h，保活必须零网络早退（修前旧会话令牌触发 ≥1 次）')
}))

test('缺陷1 对照：会话令牌比记录新（正常自愈方向）时保活同样零网络早退', fixture(async (dir) => {
  const A1 = jwt({ sub: '111111' }, 1)   // 宿主记录里的旧令牌
  const A2 = jwt({ sub: '111111' }, 24)  // 分会话里的新令牌（刚轮换落盘，记录滞后）
  writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({ vibex: { key: A1, metadata: { vibexToken: A1, userId: '111111' } } }))
  writeSession(dir, { webToken: A2, userId: '111111', refreshToken: 'fresh-R' }, '111111')
  let calls = 0
  startKeepalive({ directory: dir, fetchImpl: async () => { calls += 1; return res({ code: 412, msg: 'TOKEN_INVALID' }) }, intervalMs: 3_600_000 })
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(calls, 0, '择优后的 A2 remaining 24h > ahead，两条方向都必须早退')
}))

// ---------------------------------------------------------------------------
// 缺陷 2：usageHook 的 userId 未 trim（str(metadata.userId)，四读取器口径漂移）。
//   宿主记录 userId 带前后空白（accounts import 少字段后补 / GUI 编辑）时，
//   accountSession 的 sameUser 比对失配 → 指纹漂移认领失效 → usage 拿过期记录令牌
//   探针 401 → 粘性 signIn:expired 红卡，而对话通道（已 trim）取到新令牌正常。
// ---------------------------------------------------------------------------
test('缺陷2 usage：userId 带空白时漂移认领失效，探针仍用旧记录令牌', fixture(async (dir) => {
  const A1 = jwt({ sub: '42' }, 1)   // 宿主记录旧令牌
  const A2 = jwt({ sub: '42' }, 24)  // 分会话新令牌（躺在旧指纹名下）
  writeSession(dir, { webToken: A2, userId: '42', refreshToken: 'synthetic-R' }, 'aabbccddeeff0011')
  const used = []
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (_url, init) => {
      used.push(init?.headers?.Authorization ?? '')
      return res({ code: 0 })
    }
  })
  await hook(async () => ({ key: A1, metadata: { vibexToken: A1, userId: '  42  ' } }))
  const auth = used.find((a) => a.startsWith('Bearer '))
  assert.ok(auth, '应发出探针请求')
  assert.equal(auth, `Bearer ${A2}`, 'usage 必须经漂移认领取到新会话令牌（修前 sameUser 失配，仍用旧 A1）')
}))

test('缺陷2 对照：userId 干净时认领路径照常工作（trim 不误伤）', fixture(async (dir) => {
  const A1 = jwt({ sub: '42' }, 1)
  const A2 = jwt({ sub: '42' }, 24)
  writeSession(dir, { webToken: A2, userId: '42', refreshToken: 'synthetic-R' }, 'aabbccddeeff0011')
  const used = []
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (_url, init) => {
      used.push(init?.headers?.Authorization ?? '')
      return res({ code: 0 })
    }
  })
  await hook(async () => ({ key: A1, metadata: { vibexToken: A1, userId: '42' } }))
  assert.equal(used.find((a) => a.startsWith('Bearer ')), `Bearer ${A2}`)
}))

// ---------------------------------------------------------------------------
// 缺陷 3：scanLocalTokens 的 expiresAt = Number(claims.exp)*1000 || null —— 1.3.2 在
//   jwtExpiry 修掉的毫秒强转在这里漏网：毫秒 exp（畸形）诱饵令牌 expiresAt 变成 1.7e15，
//   排序恒第一 → pickBrowserToken / plugin.refresh 浏览器自愈 / 一键导入兜底取错令牌，
//   验真失败后整条自愈路径报废（真令牌排第二却不再被 pickBrowserToken 给出）。
// ---------------------------------------------------------------------------
test('缺陷3 本机导入：毫秒 exp 诱饵不得凭 Number(exp) 强转抢到第一位', fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const www = 'https://www.runninghub.cn'
  const real = jwt({ sub: '111111', exp: Math.floor(Date.now() / 1000) + 3600 })            // 秒级 exp（真）
  const decoy = jwt({ sub: '999999', exp: (Math.floor(Date.now() / 1000) + 3600) * 1000 })  // 毫秒 exp（畸形）
  const file = join(leveldb, '000001.log')
  writeFileSync(file, `${www}\u0000Rh-Accesstoken\u0000${real}\u0000${www}\u0000Rh-Accesstoken\u0000${decoy}`, 'latin1')
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(found.length, 2)
  const decoyRow = found.find((f) => f.userId === '999999')
  assert.equal(decoyRow.expiresAt, null, '毫秒 exp 超出秒级区间必须判不出到期（jwtExpiry 单一来源），不得强转成 1.7e15')
  assert.equal(found[0].userId, '111111', '真令牌必须排在畸形诱饵之前（修前诱饵凭假 expiresAt 抢第一）')
  assert.equal(found[0].expiresAt, jwtExpiry(real), '真令牌到期时间与 jwtExpiry 同源')
  const picked = pickBrowserToken({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(picked.userId, '111111', '浏览器自愈/一键导入兜底必须取真令牌')
}))

test('缺陷3 对照：两枚秒级 exp 令牌仍按 exp 新者优先（行为不回归）', fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const www = 'https://www.runninghub.cn'
  const older = jwt({ sub: '111111', exp: Math.floor(Date.now() / 1000) + 1800 })
  const newer = jwt({ sub: '111111', exp: Math.floor(Date.now() / 1000) + 7200 })
  writeFileSync(join(leveldb, '000001.log'), `${www}\u0000Rh-Accesstoken\u0000${older}\u0000${www}\u0000Rh-Accesstoken\u0000${newer}`, 'latin1')
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(found[0].userId, '111111')
  assert.equal(found[0].expiresAt, jwtExpiry(newer), 'exp 新者优先，且 expiresAt 与 jwtExpiry 同源（毫秒）')
}))

// ---------------------------------------------------------------------------
// 缺陷 4：serverRefresh 回包 access_token/refresh_token/identify 未 trim。
//   服务端回包带前后空白（padding）时 access 过不了收养闸（isJwt/jwtSubject 对空白必失败）
//   → 续期静默失败返回旧令牌；padding 的 refresh_token 落盘后每次 seed 选择都要再 trim。
//   修前红：ensureFreshWeb 返回旧 current、会话 webToken 不落盘；修后绿：trim 收养并落盘。
// ---------------------------------------------------------------------------
test('缺陷4 serverRefresh：回包令牌带 padding 时必须 trim 后收养并落盘', fixture(async (dir) => {
  const current = jwt({ sub: '111111' }, 1)
  const fresh = jwt({ sub: '111111' }, 24)
  const out = await ensureFreshWeb(dir, {
    webToken: current, fp: '111111', userId: '111111', force: true,
    fetchImpl: async () => res({ code: 0, data: { access_token: ` \n${fresh}\n `, refresh_token: ' synthetic-R2 ' } })
  })
  assert.equal(out, fresh, '服务端铸的新令牌 padding 后必须 trim 收养（修前 got="" 拒收返回旧 current）')
  const session = readSession(dir, '111111')
  assert.equal(session.webToken, fresh, '分会话必须落盘 trim 后的干净令牌')
  assert.equal(session.refreshToken, 'synthetic-R2', 'refresh_token 也必须 trim 落盘')
}))
