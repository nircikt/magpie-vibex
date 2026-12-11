// 第17轮（1.3.17）凭据登录续期与装配层审计回归。
// 全部本地合成夹具 + 桩 fetch，零真实上游、零真实凭据。
// 每条「缺陷N」用例对应一处本轮实测确认的缺陷（修前红/修后绿）；另附 1.3.16 既有修复的契约行为锁，防漂移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createVibexPlugin } from '../src/plugin.mjs'
import { stopKeepalive } from '../src/renew.mjs'
import { usageHook } from '../src/usage.mjs'
import { writeSession } from '../src/session.mjs'
import { bizCodeOf, subjectOf, jwtSubject, jwtExpiry, newerWebToken } from '../src/auth.mjs'
import { scanLocalTokens } from '../src/local-import.mjs'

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
  const dir = mkdtempSync(join(tmpdir(), 'vibex-r19-cred-'))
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
    clear()
    if (saved.store === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = saved.store
    if (saved.session === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = saved.session
    rmSync(dir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 缺陷 A：plugin.refresh 读分会话令牌未 trim（契约9 四读取器同源对齐缺口）
//   分会话 webToken 带前后空白时，candidate 原样进 verifyWebToken：
//   严格上游收到 "Bearer   <JWT>  " → 401 → 有效新令牌被判失败、refresh 返 undefined；
//   即便上游宽松，未 trim 的令牌会写回宿主记录污染、且 jwtExpiry 解不出 exp → withExpires 回落 6h 假到期。
// ---------------------------------------------------------------------------
test('缺陷A plugin.refresh：分会话令牌带空白时仍应验真通过并回写 trim 后的新令牌', fixture(async (dir) => {
  const T1 = jwt({ sub: '111111' }, 2)   // 宿主记录里的旧令牌
  const T2 = jwt({ sub: '111111' }, 24)  // 分会话里的新令牌（被空白污染）
  writeSession(dir, { webToken: `  ${T2}  `, userId: '111111', refreshToken: '' }, '111111')
  const record = { key: T1, access: T1, metadata: { vibexToken: T1, userId: '111111' } }
  const seenAuth = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    const auth = init?.headers?.Authorization ?? init?.headers?.get?.('Authorization') ?? ''
    // 续期端点回 5xx（瞬态）：确保 ensureFreshWeb 不轮换、走 candidate 验真路径
    if (u.includes('/token/refresh')) return res({ error: 'gateway' }, 500)
    if (u.includes('/capabilities')) {
      seenAuth.push(auth)
      // 严格服务端：只接受精确 "Bearer <T2>"，带空格一律 401（对齐真实上游对 Bearer 头的解析）
      if (auth === `Bearer ${T2}`) return res({ code: 0 })
      return res({ code: 403, msg: 'TOKEN_MISSION' }, 401)
    }
    return res({ code: 0 })
  }
  const plugin = createVibexPlugin({ directory: dir, fetch: fetchImpl }, fetchImpl)
  try {
    const out = await plugin.auth.refresh(record)
    // 修前：candidate 未 trim → 严格上游 401 → out===undefined（有效新令牌被丢）
    // 修后：scoped 已 trim → candidate=T2 → 验真 200 → 回写干净令牌与真实到期
    assert.ok(out, '有效且更旧的分会话新令牌不应被空白污染判失败（修前返 undefined）')
    assert.equal(out.metadata.vibexToken, T2, '回写宿主的令牌必须是 trim 后的干净值')
    assert.equal(out.metadata.vibexToken.includes(' '), false, '不得带空白')
    assert.equal(out.expires, jwtExpiry(T2), 'expires 必须取自令牌真实 exp，而非 6h 假回落')
    assert.ok(seenAuth.includes(`Bearer ${T2}`), '验真请求应发出干净的 Bearer 头')
  } finally {
    stopKeepalive(dir)
  }
}))

test('缺陷A 对照：分会话令牌本就干净时 refresh 行为不回归', fixture(async (dir) => {
  const T1 = jwt({ sub: '111111' }, 2)
  const T2 = jwt({ sub: '111111' }, 24)
  writeSession(dir, { webToken: T2, userId: '111111', refreshToken: '' }, '111111')
  const record = { key: T1, access: T1, metadata: { vibexToken: T1, userId: '111111' } }
  const fetchImpl = async (url, init) => {
    const u = String(url)
    const auth = init?.headers?.Authorization ?? ''
    if (u.includes('/token/refresh')) return res({ error: 'gateway' }, 500)
    if (u.includes('/capabilities')) return auth === `Bearer ${T2}` ? res({ code: 0 }) : res({ code: 403, msg: 'TOKEN_MISSION' }, 401)
    return res({ code: 0 })
  }
  const plugin = createVibexPlugin({ directory: dir, fetch: fetchImpl }, fetchImpl)
  try {
    const out = await plugin.auth.refresh(record)
    assert.ok(out)
    assert.equal(out.metadata.vibexToken, T2)
    assert.equal(out.expires, jwtExpiry(T2))
  } finally {
    stopKeepalive(dir)
  }
}))

// ---------------------------------------------------------------------------
// 缺陷 B：usage.buildWindows 的 reported() 裸 Number(v) 把畸形值强转成 0（契约6 编造读数）
//   Number([])=0、Number(false)=0、Number(" ")=0 全有限 → 畸形 tokens_weighted/balancePoint
//   被当「厂商报了 0」→ used=0 / amount=0 / balance=0 / display "0 point" 全是编造。
//   修后改走 bizCodeOf（fail-closed）：非数字非空白数字串一律 NaN → 省略；真实 0/"0" 仍照报。
// ---------------------------------------------------------------------------
for (const [label, bad] of [['[]', []], ['false', false], ['blank', ' '], ['{}', {}]]) {
  test(`缺陷B Lite 腿 tokens_weighted=${label} 不得编造 used/amount`, fixture(async (dir) => {
    const token = jwt({ sub: '111111' })
    const hook = usageHook({
      directory: dir,
      fetchImpl: async (url) => String(url).includes('point/summary')
        ? res({ code: 0, data: { balancePoint: 5 } })
        : res({ code: 0, tokens_weighted: bad, daily_token_limit_weighted: 1000000 })
    })
    const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
    const lite = v.windows.find((w) => w.id === 'vibex-lite-daily')
    assert.ok(lite, 'Lite 窗仍在（limit 照常报）')
    assert.equal(lite.used, undefined, `畸形 ${label} 不得编造 used=0`)
    assert.equal(lite.amount, undefined, `畸形 ${label} 不得编造 amount=0`)
  }))

  test(`缺陷B 积分腿 balancePoint=${label} 不得编造余额窗`, fixture(async (dir) => {
    const token = jwt({ sub: '111111' })
    const hook = usageHook({
      directory: dir,
      fetchImpl: async (url) => String(url).includes('point/summary')
        ? res({ code: 0, data: { balancePoint: bad } })
        : res({ code: 0, tokens_weighted: 10, daily_token_limit_weighted: 100 })
    })
    const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
    const points = v.windows.find((w) => w.id === 'vibex-points')
    // 畸形 balancePoint：要么整窗不画，要么画了也不得带编造的 balance/display
    if (points) {
      assert.equal(points.balance, undefined, `畸形 ${label} 不得编造 balance=0`)
      assert.equal(points.display, undefined, `畸形 ${label} 不得编造 display "0 point"`)
    }
  }))
}

test('缺陷B 对照：真实 0 与数字串照报（不矫枉过正）', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: 0 } })
      : res({ code: 0, tokens_weighted: 0, daily_token_limit_weighted: 100 })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
  const lite = v.windows.find((w) => w.id === 'vibex-lite-daily')
  const points = v.windows.find((w) => w.id === 'vibex-points')
  assert.equal(lite.used, 0, '厂商真报 0 → used=0 照报')
  assert.equal(lite.amount, 0, '厂商真报 0 → amount=0 照报')
  assert.equal(points.balance, 0, '厂商真报 0 → balance=0 照报')
}))

test('缺陷B 对照：数字串 "123" 仍按已报处理', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: '4242' } })
      : res({ code: 0, tokens_weighted: '50', daily_token_limit_weighted: '100' })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
  const lite = v.windows.find((w) => w.id === 'vibex-lite-daily')
  const points = v.windows.find((w) => w.id === 'vibex-points')
  assert.equal(lite.amount, 50)
  assert.equal(points.balance, 4242)
}))

test('缺陷B 附带：cost_yuan 畸形值不得编造 ≈¥0.00 aside', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: 5 } })
      : res({ code: 0, tokens_weighted: 10, daily_token_limit_weighted: 100, cost_yuan: ' ' })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
  const lite = v.windows.find((w) => w.id === 'vibex-lite-daily')
  assert.equal(lite.aside, undefined, '空白 cost_yuan 不得编造 ≈¥0.00')
}))

test('缺陷B 附带对照：真实 cost_yuan 仍画 aside', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: 5 } })
      : res({ code: 0, tokens_weighted: 10, daily_token_limit_weighted: 100, cost_yuan: 0.5 })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token, userId: '111111' } }))
  const lite = v.windows.find((w) => w.id === 'vibex-lite-daily')
  assert.equal(lite.aside, '≈¥0.50')
}))

// ---------------------------------------------------------------------------
// 契约行为锁：1.3.16 既有修复不得漂移（bizCodeOf/subjectOf/jwtSubject fail-closed、
// newerWebToken 相等优先 a、local-import hostRank 只升不降、metaWeb trim 四读取器同源）。
// ---------------------------------------------------------------------------
test('契约锁 bizCodeOf：只认有限数字/非空白数字串，畸形一律 NaN（fail-closed）', () => {
  assert.equal(bizCodeOf(0), 0)
  assert.equal(bizCodeOf('0'), 0)
  assert.equal(bizCodeOf('412'), 412)
  assert.equal(bizCodeOf(412), 412)
  for (const bad of [[], [412], false, true, {}, ' ', '', null, undefined, Number.NaN, Infinity]) {
    assert.equal(Number.isNaN(bizCodeOf(bad)), true, `bizCodeOf(${JSON.stringify(bad)}) 必须 NaN`)
  }
})

test('契约锁 subjectOf/jwtSubject：只认 string/number，畸形 sub 折叠成空串（不可归属）', () => {
  assert.equal(subjectOf('111111'), '111111')
  assert.equal(subjectOf(111111), '111111')
  assert.equal(subjectOf('  111111  '), '111111')
  for (const bad of [false, true, {}, [], null, undefined]) {
    assert.equal(subjectOf(bad), '', `subjectOf(${JSON.stringify(bad)}) 必须空串`)
  }
  const noSub = jwt({ username: 'x' })
  assert.equal(jwtSubject(noSub), '', '无 sub 的 JWT 不可归属')
  const badSub = jwt({ sub: false })
  assert.equal(jwtSubject(badSub), '', 'sub:false 不得伪装成 "false" 身份')
})

test('契约锁 newerWebToken：相等 exp 优先 a（前者=会话），严格更旧才取 b', () => {
  const a = jwt({ sub: '111111' }, 8)
  const b = jwt({ sub: '111111' }, 8) // 同小时数、不同 nonce → exp 可能相等或相差 <1s
  // 相等优先 a：构造两枚 exp 完全相同的令牌
  const exp = Math.floor(Date.now() / 1000) + 8 * 3600
  const mk = (nonce) => [b64({ alg: 'HS256', typ: 'JWT' }), b64({ exp, username: 'synthetic', epoch: 1, nonce }), 'synthetic-signature'].join('.')
  const t1 = mk('eq-1')
  const t2 = mk('eq-2')
  assert.equal(jwtExpiry(t1), jwtExpiry(t2), '夹具前提：两枚 exp 相等')
  assert.equal(newerWebToken(t1, t2), t1, 'exp 相等优先 a')
  const older = jwt({ sub: '111111' }, 1)
  const newer = jwt({ sub: '111111' }, 48)
  assert.equal(newerWebToken(older, newer), newer, '严格更新取 b')
  assert.equal(newerWebToken(newer, older), newer, '严格更新取 a')
  assert.equal(newerWebToken('', newer), newer)
  assert.equal(newerWebToken(newer, ''), newer)
})

test('契约锁 local-import hostRank 只升不降：同令牌先以 vibex(rank1) 后 www(rank2) 证据升级', fixture(async (dir) => {
  // 新文件带 vibex 域（rank1），旧文件带 www 域（rank2）；mine 的 exp 更新。
  const { mkdirSync, writeFileSync, utimesSync } = await import('node:fs')
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const mine = jwt({ sub: '111111' }, 9)
  const www = 'https://www.runninghub.cn'
  const vibex = 'https://vibex.runninghub.cn'
  const newer = join(leveldb, '000002.log')
  const older = join(leveldb, '000001.log')
  writeFileSync(newer, `${vibex}\u0000Rh-Accesstoken\u0000${mine}`, 'latin1')
  writeFileSync(older, `${www}\u0000Rh-Accesstoken\u0000${mine}`, 'latin1')
  const now = Date.now() / 1000
  utimesSync(older, now - 500, now - 500)
  utimesSync(newer, now, now)
  const found = scanLocalTokens({ roots: [['Chrome', dir]] })
  const hit = found.find((f) => f.token === mine)
  assert.ok(hit, '应扫到 mine')
  // host 证据只升不降：最终应保留更强的 www 域（rank2），新鲜度仍取最新文件
  assert.equal(hit.host, www, 'host 证据应升级到 www（rank2），不得被后到的 vibex(rank1) 降级')
  assert.equal(hit.file, newer, '新鲜度独立合并：file 取最新 mtime 来源')
}))

test('契约锁 metaWeb trim 四读取器同源：usage 对空白 vibexToken 早退（不拿空白 Bearer 打上游）', fixture(async (dir) => {
  let calls = 0
  const hook = usageHook({
    directory: dir,
    fetchImpl: async () => { calls += 1; return res({ code: 0 }) }
  })
  // vibexToken 是空白串：trim 后为空 → 无网页令牌 → 早退，绝不打上游
  const v = await hook(async () => ({ key: '', metadata: { vibexToken: '   ' } }))
  assert.equal(v.plan, 'RunningHub API Key')
  assert.deepEqual(v.windows, [])
  assert.equal(calls, 0, '空白 vibexToken 不得触发上游请求')
}))