// 第16轮（1.3.16）凭据存储与装配层审计回归。
// 全部本地合成夹具 + 桩 fetch，零真实上游、零真实凭据。
// 每条「缺陷N」用例对应一处实测确认的缺陷；另附既有契约的行为锁，防后续漂移。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { serverRefresh, ensureFreshWeb, seedRefreshToken } from '../src/renew.mjs'
import { bizCodeOf, subjectOf, jwtSubject, decodeJwt, isJwt, tenantOf, newerWebToken, fetchUserProfile, verifyWebToken } from '../src/auth.mjs'
import { usageHook } from '../src/usage.mjs'
import { scanLocalTokens, pickBrowserToken } from '../src/local-import.mjs'
import { readSession, writeSession } from '../src/session.mjs'
import { currentCredential, readCredential, accountSession } from '../src/store.mjs'
import { isVibexAuthFailure } from '../src/http.mjs'

const SRC = fileURLToPath(new URL('../src/', import.meta.url))
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
// nonce 保证每枚夹具令牌字面量唯一：usage 的缓存/单飞按令牌字面量键控且挂 globalThis，
// 同秒生成的同 sub 同 exp 令牌会跨用例命中彼此的缓存（假绿/假红）。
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
  const dir = mkdtempSync(join(tmpdir(), 'vibex-r18-cred-'))
  const saved = { store: process.env.VIBEX_AUTH_STORE, session: process.env.VIBEX_SESSION_FILE }
  delete process.env.VIBEX_AUTH_STORE
  delete process.env.VIBEX_SESSION_FILE
  recent().clear()
  // usage 的缓存与单飞挂 globalThis（网关/GUI 双份共享），用例间必须清空
  globalThis.__magpieVibexUsage?.clear?.()
  globalThis.__magpieVibexUsageInflight?.clear?.()
  try {
    await fn(dir)
  } finally {
    recent().clear()
    globalThis.__magpieVibexUsage?.clear?.()
    globalThis.__magpieVibexUsageInflight?.clear?.()
    if (saved.store === undefined) delete process.env.VIBEX_AUTH_STORE
    else process.env.VIBEX_AUTH_STORE = saved.store
    if (saved.session === undefined) delete process.env.VIBEX_SESSION_FILE
    else process.env.VIBEX_SESSION_FILE = saved.session
    rmSync(dir, { recursive: true, force: true })
  }
}

// 本机导入夹具：同一枚令牌在新文件带 vibex 域（rank1）、旧文件带 www 域（rank2）。
// mine 的 exp 更新，other 的 exp 更旧但恒带 www 域。
const browserFixture = (fn) => fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const mine = jwt({ sub: '111111' }, 9)
  const other = jwt({ sub: '222222' }, 2)
  const www = 'https://www.runninghub.cn'
  const vibex = 'https://vibex.runninghub.cn'
  const newer = join(leveldb, '000002.log')
  const older = join(leveldb, '000001.log')
  writeFileSync(newer, `${vibex}\u0000Rh-Accesstoken\u0000${mine}`, 'latin1')
  writeFileSync(older, `${www}\u0000Rh-Accesstoken\u0000${mine}\u0000${www}\u0000Rh-Accesstoken\u0000${other}`, 'latin1')
  const now = Date.now() / 1000
  utimesSync(older, now - 500, now - 500)
  utimesSync(newer, now, now)
  await fn({ dir, mine, other, www, vibex, newer, older })
})

// ---------------------------------------------------------------------------
// 缺陷 1：renew.isAuthReject 裸 Number(code) 把畸形数组码判成终局鉴权拒绝
// ---------------------------------------------------------------------------
for (const [label, code] of [['[403]', [403]], ['[412]', [412]], ['["412"]', ['412']], ['[401]', [401]]]) {
  test(`缺陷1 畸形数组码 ${label} 不得判终局 auth`, fixture(async () => {
    const r = await serverRefresh('synthetic-seed', { fetchImpl: async () => res({ code, msg: 'WAF throttled' }) })
    assert.equal(r.ok, false)
    assert.notEqual(r.reason, 'auth', '畸形码不是鉴权拒绝，应保留传输真因让上层重试')
  }))
}

test('缺陷1 对照：真鉴权码与文案仍判 auth（数字与数字串都不回归）', fixture(async () => {
  for (const body of [{ code: 412 }, { code: '412' }, { code: 403 }, { code: 401 }, { msg: 'TOKEN_INVALID' }, { msg: 'TOKEN_MISSION' }]) {
    const r = await serverRefresh('synthetic-seed', { fetchImpl: async () => res(body) })
    assert.equal(r.reason, 'auth', JSON.stringify(body))
  }
  // HTTP 401/412 是鉴权层明确拒绝；HTTP 403 须带鉴权信封（裸 WAF 403 不算）
  for (const status of [401, 412]) {
    const r = await serverRefresh('synthetic-seed', { fetchImpl: async () => res({ error: 'gateway' }, status) })
    assert.equal(r.reason, 'auth', `HTTP ${status}`)
  }
  const waf403 = await serverRefresh('synthetic-seed', { fetchImpl: async () => res({ error: 'throttled' }, 403) })
  assert.notEqual(waf403.reason, 'auth', 'JSON 形 WAF 403 不是令牌失效')
  const auth403 = await serverRefresh('synthetic-seed', { fetchImpl: async () => res({ code: 403, msg: 'TOKEN_MISSION' }, 403) })
  assert.equal(auth403.reason, 'auth')
}))

test('契约 isVibexAuthFailure：畸形 code 不强转，detail.code 同口径', () => {
  assert.equal(isVibexAuthFailure({ code: 412 }), true)
  assert.equal(isVibexAuthFailure({ code: '412' }), true)
  assert.equal(isVibexAuthFailure({ code: 401 }), true)
  assert.equal(isVibexAuthFailure({ code: 403 }), true)
  assert.equal(isVibexAuthFailure({ msg: 'TOKEN_INVALID' }), true)
  assert.equal(isVibexAuthFailure({ msg: 'TOKEN_MISSION' }), true)
  assert.equal(isVibexAuthFailure({ detail: { code: 412 } }), true)
  // 畸形值不得强转成鉴权码
  for (const bad of [[412], [403], [401], false, true, {}, ' ', '']) {
    assert.equal(isVibexAuthFailure({ code: bad }), false, `code=${JSON.stringify(bad)}`)
  }
  assert.equal(isVibexAuthFailure({ detail: { code: [412] } }), false)
  assert.equal(isVibexAuthFailure(null), false)
  assert.equal(isVibexAuthFailure('TOKEN_INVALID'), false)
  assert.equal(isVibexAuthFailure({ code: 0, data: {} }), false)
})

// ---------------------------------------------------------------------------
// 缺陷 2：serverRefresh 成功闸裸 Number 导致畸形信封 fail-open
// ---------------------------------------------------------------------------
for (const [label, code] of [['[0]', [0]], ['blank', ' '], ['false', false], ['object', {}], ['emptyArray', []]]) {
  test(`缺陷2 续期成功码 ${label} 必须 fail-closed`, fixture(async () => {
    const r = await serverRefresh('synthetic-seed', {
      fetchImpl: async () => res({ code, data: { access_token: jwt({ sub: '111111' }), refresh_token: 'synthetic-R' } })
    })
    assert.equal(r.ok, false)
    assert.equal(r.accessToken, undefined)
  }))
}

test('缺陷2 对照：code 0 与 "0" 正常续期，缺失码仍不算成功', fixture(async () => {
  for (const code of [0, '0']) {
    const r = await serverRefresh('synthetic-seed', {
      fetchImpl: async () => res({ code, data: { access_token: jwt({ sub: '111111' }), refresh_token: 'synthetic-R' } })
    })
    assert.equal(r.ok, true, `code=${JSON.stringify(code)}`)
    assert.ok(r.accessToken)
    assert.equal(r.refreshToken, 'synthetic-R')
  }
  const noCode = await serverRefresh('synthetic-seed', {
    fetchImpl: async () => res({ data: { access_token: jwt({ sub: '111111' }) } })
  })
  assert.equal(noCode.ok, false, '无 code 的信封不得当成功（既有语义保持）')
}))

// ---------------------------------------------------------------------------
// 缺陷 3：usage 积分腿畸形码 fail-open 导致编造余额窗
// ---------------------------------------------------------------------------
test('缺陷3 积分腿 code:[0] 不得画出余额窗', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: [0], data: { balancePoint: 4242 } })
      : res({ code: 0, tokens_weighted: 10, daily_token_limit_weighted: 100 })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token } }))
  assert.equal(v.windows.some((w) => w.id === 'vibex-points'), false)
  assert.ok(v.windows.some((w) => w.id === 'vibex-lite-daily'), 'Lite 腿正常，不受积分腿畸形影响')
}))

test('缺陷3 对照：积分腿 code 0 正常画余额窗', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: 4242 } })
      : res({ code: 0, tokens_weighted: 10, daily_token_limit_weighted: 100 })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: token } }))
  const points = v.windows.find((w) => w.id === 'vibex-points')
  assert.ok(points)
  assert.equal(points.balance, 4242)
}))

// ---------------------------------------------------------------------------
// 缺陷 4：auth.fetchUserProfile 畸形码 fail-open
// ---------------------------------------------------------------------------
for (const [label, code] of [['[0]', [0]], ['blank', ' '], ['false', false]]) {
  test(`缺陷4 getUserInfo code ${label} 不得返回 profile`, fixture(async () => {
    const p = await fetchUserProfile({
      token: jwt({ sub: '111111' }), userId: '111111',
      fetchImpl: async () => res({ code, data: { nickName: 'SyntheticNick' } })
    })
    assert.equal(p, null)
  }))
}

test('缺陷4 对照：code 0 正常返回 profile', fixture(async () => {
  const p = await fetchUserProfile({
    token: jwt({ sub: '111111' }), userId: '111111',
    fetchImpl: async () => res({ code: 0, data: { nickName: 'SyntheticNick' } })
  })
  assert.deepEqual(p, { nickName: 'SyntheticNick' })
}))

// ---------------------------------------------------------------------------
// 缺陷 5：usage metaWeb 未 trim（四读取器口径漂移）
// ---------------------------------------------------------------------------
test('缺陷5 空白 vibexToken 视为未登录：不打上游、plan 不谎报 VibeX', fixture(async (dir) => {
  let calls = 0
  const hook = usageHook({ directory: dir, fetchImpl: async () => { calls += 1; return res({ code: 0 }) } })
  const v = await hook(async () => ({ metadata: { vibexToken: '   ' } }))
  assert.equal(calls, 0, '空白令牌不得触发上游请求')
  assert.deepEqual(v, { plan: 'RunningHub API Key', windows: [] })
}))

test('缺陷5 对照：真令牌照常出窗（trim 不误伤合法值）', fixture(async (dir) => {
  const token = jwt({ sub: '111111' })
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (url) => String(url).includes('point/summary')
      ? res({ code: 0, data: { balancePoint: 7 } })
      : res({ code: 0, tokens_weighted: 5, daily_token_limit_weighted: 100 })
  })
  const v = await hook(async () => ({ metadata: { vibexToken: `  ${token}  ` } }))
  assert.equal(v.plan, 'VibeX')
  assert.equal(v.windows.length, 2)
}))

test('缺陷5 四读取器同源：都走 newerWebToken，装配读取器 metaWeb 均 trim', () => {
  for (const file of ['store.mjs', 'usage.mjs', 'llm.mjs', 'plugin.mjs']) {
    const text = readFileSync(join(SRC, file), 'utf8')
    assert.match(text, /newerWebToken\(metaWeb, topWeb\)/u, `${file} 两枚皆 web 时必须按 exp 择优`)
  }
  // 四读取器的 metaWeb 必须 trim，否则空白串绕过未登录早退（plugin.mjs 由主线程同批修复）
  for (const file of ['store.mjs', 'usage.mjs', 'llm.mjs', 'plugin.mjs']) {
    const text = readFileSync(join(SRC, file), 'utf8')
    const line = text.split('\n').find((l) => l.includes('const metaWeb'))
    assert.ok(line, `${file} 应有 metaWeb 取值`)
    assert.match(line, /trim\(\)/u, `${file} metaWeb 必须 trim，否则空白串绕过未登录早退`)
  }
})

// ---------------------------------------------------------------------------
// 缺陷 6：local-import dedup 的 host 强度只补空、不按 rank 升级
// ---------------------------------------------------------------------------
test('缺陷6 www 强证据必须升级（rank1 到 rank2），真登录态不得被顶掉', browserFixture(async ({ dir, www }) => {
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  const mineRow = found.find((f) => f.userId === '111111')
  assert.equal(mineRow.host, www, 'www 强证据必须合并进来，不能停在 vibex 域')
  assert.equal(found[0].userId, '111111', 'host 同级后按 exp 择优，真登录态应排第一')
  assert.equal(pickBrowserToken({ roots: [['SyntheticBrowser', dir]] }).userId, '111111')
}))

test('缺陷6 host 只升不降：已有 www 不得被后来的 vibex 证据降级', fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const token = jwt({ sub: '111111' }, 9)
  const www = 'https://www.runninghub.cn'
  const vibex = 'https://vibex.runninghub.cn'
  const newer = join(leveldb, '000002.log')
  const older = join(leveldb, '000001.log')
  writeFileSync(newer, `${vibex}\u0000Rh-Accesstoken\u0000${token}`, 'latin1')
  writeFileSync(older, `${www}\u0000Rh-Accesstoken\u0000${token}`, 'latin1')
  const now = Date.now() / 1000
  utimesSync(older, now - 500, now - 500)
  utimesSync(newer, now, now)
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(found.length, 1)
  assert.equal(found[0].host, www)
}))

test('缺陷6 新鲜度独立合并：mtime 只在更大时更新，weak 只升不降', fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const token = jwt({ sub: '111111' }, 9)
  const www = 'https://www.runninghub.cn'
  const newer = join(leveldb, '000002.log')
  const older = join(leveldb, '000001.log')
  // 新文件只有裸 JWT 碎片（weak，无 host）；旧文件有 host+key 强证据。
  // 用 NUL 分隔：JWT 正则的第三段是 [A-Za-z0-9_-]，紧跟字母会把签名吞长变成另一枚令牌。
  writeFileSync(newer, `\u0000${token}\u0000`, 'latin1')
  writeFileSync(older, `${www}\u0000Rh-Accesstoken\u0000${token}`, 'latin1')
  const now = Date.now() / 1000
  utimesSync(older, now - 500, now - 500)
  utimesSync(newer, now, now)
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(found.length, 1)
  assert.equal(found[0].weak, false, '强证据到达后 weak 必须降为 false')
  assert.equal(found[0].host, www)
  assert.equal(found[0].file, newer, '来源仍取最新文件（强度升级不回退 mtime）')
  assert.equal(found[0].mtime, statSync(newer).mtimeMs)
  assert.ok(statSync(newer).mtimeMs > statSync(older).mtimeMs)
}))

test('缺陷6 mtime 更小的后来文件不得回退来源', fixture(async (dir) => {
  const leveldb = join(dir, 'Default', 'Local Storage', 'leveldb')
  mkdirSync(leveldb, { recursive: true })
  const token = jwt({ sub: '111111' }, 9)
  const www = 'https://www.runninghub.cn'
  const vibex = 'https://vibex.runninghub.cn'
  const newer = join(leveldb, '000002.log')
  const older = join(leveldb, '000001.log')
  // 先扫到新文件（www 强证据），后扫到旧文件（vibex 弱一级）
  writeFileSync(newer, `${www}\u0000Rh-Accesstoken\u0000${token}`, 'latin1')
  writeFileSync(older, `${vibex}\u0000Rh-Accesstoken\u0000${token}`, 'latin1')
  const now = Date.now() / 1000
  utimesSync(older, now - 500, now - 500)
  utimesSync(newer, now, now)
  const found = scanLocalTokens({ roots: [['SyntheticBrowser', dir]] })
  assert.equal(found[0].file, newer)
  assert.equal(found[0].mtime, statSync(newer).mtimeMs)
  assert.equal(found[0].host, www)
}))

// ---------------------------------------------------------------------------
// 缺陷 7：畸形 sub（object/boolean）被当合法账号身份，收养闸失效
// ---------------------------------------------------------------------------
for (const [label, sub] of [['object', { a: 1 }], ['otherObject', { b: 2 }], ['boolean', false], ['array', [1]]]) {
  test(`缺陷7 sub=${label} 不可归属：拒绝收养且不写假 userId`, fixture(async (dir) => {
    const current = jwt({ sub: undefined })
    const bad = jwt({ sub })
    const out = await ensureFreshWeb(dir, {
      webToken: current, fp: '111111', force: true,
      fetchImpl: async () => res({ code: 0, data: { access_token: bad, refresh_token: 'synthetic-R' } })
    })
    assert.equal(out, current, '不可归属的令牌不得被收养')
    const session = readSession(dir, '111111')
    assert.notEqual(session.userId, '[object Object]')
    assert.notEqual(session.userId, 'false')
    assert.equal(session.userId, undefined)
    // 一次性 seed 已被服务端消费：轮换出的 refresh 仍须保留（续期链不断）
    assert.equal(session.refreshToken, 'synthetic-R')
  }))
}

test('缺陷7 seedRefreshToken 同口径拒绝畸形 sub', fixture(async (dir) => {
  const current = jwt({ sub: undefined })
  const out = await seedRefreshToken(dir, {
    webToken: current, fp: '111111',
    fetchImpl: async () => res({ code: 0, data: { access_token: jwt({ sub: {} }), refresh_token: 'synthetic-R' } })
  })
  assert.equal(out, current)
  assert.equal(readSession(dir, '111111').userId, undefined)
}))

test('缺陷7 对照：合法数字 sub 照常收养并落 userId', fixture(async (dir) => {
  const current = jwt({ sub: '111111' }, 1)
  const fresh = jwt({ sub: '111111' }, 24)
  const out = await ensureFreshWeb(dir, {
    webToken: current, fp: '111111', userId: '111111', force: true,
    fetchImpl: async () => res({ code: 0, data: { access_token: fresh, refresh_token: 'synthetic-R' } })
  })
  assert.equal(out, fresh)
  assert.equal(readSession(dir, '111111').userId, '111111')
}))

test('缺陷7 verifyWebToken 的 userId 不得来自畸形 sub', fixture(async () => {
  const bad = jwt({ sub: { a: 1 } })
  const v = await verifyWebToken(bad, { fetchImpl: async () => res({ code: 0 }), light: true })
  assert.equal(v.ok, true)
  assert.equal(v.userId, '', '畸形 sub 判不了归属，必须回空串让上层归属闸拒绝')
}))

test('缺陷7 subjectOf 与 jwtSubject 定型矩阵', () => {
  assert.equal(subjectOf('111111'), '111111')
  assert.equal(subjectOf(111111), '111111')
  assert.equal(subjectOf('  111111  '), '111111')
  for (const bad of [false, true, {}, { a: 1 }, [], [1], null, undefined]) {
    assert.equal(subjectOf(bad), '', `subjectOf(${JSON.stringify(bad)})`)
  }
  assert.equal(jwtSubject(jwt({ sub: '111111' })), '111111')
  assert.equal(jwtSubject(jwt({ sub: 111111 })), '111111')
  assert.equal(jwtSubject(jwt({ sub: {} })), '')
  assert.equal(jwtSubject(jwt({ sub: false })), '')
  assert.equal(jwtSubject('not-a-jwt'), '')
})

// ---------------------------------------------------------------------------
// 既有契约行为锁（本轮核对通过，钉住防漂移）
// ---------------------------------------------------------------------------
test('契约 bizCodeOf 与 numericCode 同口径', () => {
  assert.equal(bizCodeOf(0), 0)
  assert.equal(bizCodeOf('0'), 0)
  assert.equal(bizCodeOf('412'), 412)
  assert.equal(bizCodeOf(412), 412)
  for (const bad of [[0], [412], false, true, {}, [], ' ', '', null, undefined, 'abc', Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(Number.isNaN(bizCodeOf(bad)), `bizCodeOf(${JSON.stringify(bad)}) 必须是 NaN`)
  }
})

test('契约 newerWebToken：取更大有效 exp，相等优先 a', () => {
  const older = jwt({ sub: '111111' }, 1)
  const newer = jwt({ sub: '111111' }, 9)
  assert.equal(newerWebToken(older, newer), newer)
  assert.equal(newerWebToken(newer, older), newer)
  // 固定 exp，避免跨秒生成导致「相等」前提不成立
  const tieExp = Math.floor(Date.now() / 1000) + 3600
  const sameA = jwt({ sub: '111111', exp: tieExp })
  const sameB = jwt({ sub: '222222', exp: tieExp })
  assert.equal(newerWebToken(sameA, sameB), sameA, 'exp 相等优先 a')
  assert.equal(newerWebToken('', newer), newer)
  assert.equal(newerWebToken(newer, ''), newer)
  assert.equal(newerWebToken('', ''), '')
  assert.equal(newerWebToken('opaque-key', newer), newer)
  assert.equal(newerWebToken(newer, 'opaque-key'), newer)
})

test('契约 decodeJwtShape 拒数组载荷，isJwt 与 decodeJwt 一致', () => {
  const arrayPayload = [b64({ alg: 'HS256' }), b64([1, 2, 3]), 'synthetic-signature'].join('.')
  assert.equal(decodeJwt(arrayPayload), null)
  assert.equal(isJwt(arrayPayload), false)
  const good = jwt({ sub: '111111' })
  assert.equal(isJwt(good), true)
  assert.equal(decodeJwt(good).sub, '111111')
})

test('契约 tenantOf：畸形 sub 回落令牌哈希，不同畸形令牌不碰撞', () => {
  const a = tenantOf(jwt({ sub: { a: 1 } }))
  const b = tenantOf(jwt({ sub: { b: 2 } }))
  assert.notEqual(a, b, '不同令牌不得折叠成同一租户 id')
  assert.equal(tenantOf(jwt({ sub: '111111' }, 1)), tenantOf(jwt({ sub: '111111' }, 9)), '同账号轮换后租户 id 必须稳定')
})

test('契约 persistRotatedRefresh：写盘失败无条件建 unsaved 槽，成功清 unsaved', fixture(async (dir) => {
  const current = jwt({ sub: '111111' }, 4)
  const blocked = join(dir, 'vibex-session-111111.json')
  mkdirSync(blocked) // 让 writeSession 的 rename 失败
  await ensureFreshWeb(dir, {
    webToken: current, refreshToken: 'synthetic-old-R', userId: '111111', fp: '111111', force: true,
    fetchImpl: async () => res({ code: 0, data: { access_token: jwt({ sub: '111111' }, 1), refresh_token: 'synthetic-R1' } })
  })
  const slot = recent().get(`111111|${dir}`)
  assert.equal(slot.unsaved, true)
  assert.equal(slot.refresh, 'synthetic-R1')
  assert.equal(slot.userId, '111111')
  assert.ok(Number.isFinite(slot.at))

  rmSync(blocked, { recursive: true })
  let seed
  await ensureFreshWeb(dir, {
    webToken: current, refreshToken: 'synthetic-old-R', userId: '111111', fp: '111111', force: true,
    fetchImpl: async (_u, init) => {
      seed = init.headers.Authorization
      return res({ code: 0, data: { access_token: jwt({ sub: '111111' }, 9), refresh_token: 'synthetic-R2' } })
    }
  })
  assert.equal(seed, 'Bearer synthetic-R1', 'seed 必须优先 unsaved 槽里已轮换的 refresh')
  assert.equal(readSession(dir, '111111').refreshToken, 'synthetic-R2')
  assert.notEqual(recent().get(`111111|${dir}`).unsaved, true)
}))

test('契约 rotatedRefreshOf：无作用域/他人 userId/超 48h/畸形 at 一律不借', fixture(async (dir) => {
  const current = jwt({ sub: '111111' }, 4)
  const cases = [
    ['unscoped', '', '111111', Date.now()],
    ['wrong-user', '111111', '222222', Date.now()],
    ['over-48h', '111111', '111111', Date.now() - 49 * 3600 * 1000],
    ['malformed-at', '111111', '111111', 'not-a-number']
  ]
  for (const [label, scope, slotUser, at] of cases) {
    recent().clear()
    recent().set(`${scope}|${dir}`, { refresh: 'synthetic-other', userId: slotUser, at, unsaved: true })
    let seed
    await seedRefreshToken(dir, {
      webToken: current, fp: scope, userId: '111111', refreshToken: 'synthetic-own',
      fetchImpl: async (_u, init) => { seed = init.headers.Authorization; return res({ code: 412 }) }
    })
    assert.equal(seed, 'Bearer synthetic-own', `${label} 不得借用槽里的 refresh`)
  }
}))

test('契约 48h TTL 边界：恰好 48h 不借，47h59m 仍借', fixture(async (dir) => {
  const current = jwt({ sub: '111111' }, 4)
  for (const [age, expectOwn] of [[48 * 3600 * 1000, true], [48 * 3600 * 1000 - 60_000, false]]) {
    recent().clear()
    recent().set(`111111|${dir}`, { refresh: 'synthetic-slot', userId: '111111', at: Date.now() - age, unsaved: true })
    let seed
    await seedRefreshToken(dir, {
      webToken: current, fp: '111111', userId: '111111', refreshToken: 'synthetic-own',
      fetchImpl: async (_u, init) => { seed = init.headers.Authorization; return res({ code: 412 }) }
    })
    assert.equal(seed, expectOwn ? 'Bearer synthetic-own' : 'Bearer synthetic-slot')
  }
}))

test('契约 空凭据具名账号绝不借全局会话', fixture(async (dir) => {
  writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({ 'vibex#empty': { key: '', metadata: {} } }))
  writeSession(dir, { webToken: jwt({ sub: '222222' }), userId: '222222', apiKey: 'synthetic-other-key' })
  const cred = currentCredential(dir, 'vibex#empty')
  assert.equal(cred.webToken, '')
  assert.equal(cred.apiKey, '')
  assert.equal(cred.userId, '')
  assert.equal(cred.fingerprint, '')
}))

test('契约 readCredential：两枚皆 web 按 exp 择优，空串 key 不压掉 access', () => {
  const older = jwt({ sub: '111111' }, 1)
  const newer = jwt({ sub: '111111' }, 9)
  assert.equal(readCredential({ key: older, metadata: { vibexToken: newer } }).webToken, newer)
  assert.equal(readCredential({ key: newer, metadata: { vibexToken: older } }).webToken, newer)
  assert.equal(readCredential({ key: '', access: newer, metadata: {} }).webToken, newer)
  assert.equal(readCredential({ key: 'synthetic-api-key-not-jwt', metadata: {} }).apiKey, 'synthetic-api-key-not-jwt')
})

test('契约 accountSession：共享 apiKey 不得认领他人网页令牌', fixture(async (dir) => {
  writeSession(dir, { webToken: jwt({ sub: '222222' }), userId: '222222', apiKey: 'synthetic-shared' }, '222222')
  const { session } = accountSession(dir, { webToken: '', apiKey: 'synthetic-shared', userId: '' })
  assert.equal(session.webToken ?? '', '', '共享 apiKey 不得把 B 的网页令牌串进 A')
}))

test('契约 usage 与 store 对同一记录取到同一枚网页令牌', fixture(async (dir) => {
  const older = jwt({ sub: '111111' }, 1)
  const newer = jwt({ sub: '111111' }, 9)
  writeFileSync(join(dir, 'plugin-auth.json'), JSON.stringify({ vibex: { key: older, metadata: { vibexToken: newer, userId: '111111' } } }))
  assert.equal(currentCredential(dir, 'vibex').webToken, newer)
  let used
  const hook = usageHook({
    directory: dir,
    fetchImpl: async (_u, init) => {
      used = init.headers?.Authorization ?? init.headers?.get?.('Authorization')
      return res({ code: 0 })
    }
  })
  await hook(async () => ({ key: older, metadata: { vibexToken: newer, userId: '111111' } }))
  assert.equal(used, `Bearer ${newer}`, 'usage 探针必须用择优后的新令牌')
}))