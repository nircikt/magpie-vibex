import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureFreshWeb, seedRefreshToken } from '../src/renew.mjs'
import { readSession } from '../src/session.mjs'
import { scanLocalTokens } from '../src/local-import.mjs'

const jwt = (sub, hours) => [
  Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now()/1000) + hours*3600, username: 'synthetic', epoch: hours })).toString('base64url'),
  'synthetic-signature'
].join('.')
const response = (data) => new Response(JSON.stringify({ code: 0, data }))
const recent = () => globalThis['magpie.vibex.renewRecent'] ??= new Map()
const fixture = (fn) => async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vibex-r17-cred-'))
  try { await fn(dir) } finally { rmSync(dir, { recursive: true, force: true }); recent().clear() }
}

for (const method of ['ensure', 'seed']) {
  test(`${method}: 首次拒收 access 写盘失败保留 R1，后续 seed 使用 R1 并落盘恢复`, fixture(async (dir) => {
    const current = jwt('111111', 4)
    const blocked = join(dir, 'vibex-session-111111.json')
    mkdirSync(blocked)
    await ensureFreshWeb(dir, { webToken: current, refreshToken: 'synthetic-R0', userId: '111111', fp: '111111', force: true,
      fetchImpl: async () => response({ access_token: jwt('111111', 1), refresh_token: 'synthetic-R1' }) })
    assert.equal(recent().get(`111111|${dir}`)?.refresh, 'synthetic-R1')
    assert.equal(recent().get(`111111|${dir}`)?.userId, '111111')
    assert.equal(recent().get(`111111|${dir}`)?.unsaved, true)
    rmSync(blocked, { recursive: true })
    let seed
    const invoke = method === 'seed' ? seedRefreshToken : ensureFreshWeb
    const result = await invoke(dir, { webToken: current, refreshToken: 'synthetic-R0', userId: '111111', fp: '111111', force: true,
      fetchImpl: async (_url, init) => { seed = init.headers.Authorization; return response({ access_token: jwt('111111', 8), refresh_token: 'synthetic-R2' }) } })
    assert.equal(seed, 'Bearer synthetic-R1')
    assert.notEqual(result, current)
    assert.equal(readSession(dir, '111111').refreshToken, 'synthetic-R2')
    assert.notEqual(recent().get(`111111|${dir}`).unsaved, true)
  }))
}

test('unsaved 恢复：access 尚新早退前仍补存 refresh；过 60s 的 R1 仍在 48h 窗口内可用', fixture(async (dir) => {
  recent().set(`111111|${dir}`, { refresh: 'synthetic-R1', userId: '111111', at: Date.now()-120000, unsaved: true })
  const current = jwt('111111', 8)
  assert.equal(await ensureFreshWeb(dir, { webToken: current, fp: '111111', userId: '111111', fetchImpl: () => { throw Error('unexpected network') } }), current)
  assert.equal(readSession(dir, '111111').refreshToken, 'synthetic-R1')
  assert.equal(recent().get(`111111|${dir}`).unsaved, false)
}))

for (const kind of ['wrong-user', 'expired', 'unscoped']) {
  test(`unsaved ${kind} 隔离：不借他人/超48h/无作用域槽`, fixture(async (dir) => {
    const scope = kind === 'unscoped' ? '' : '111111'
    recent().set(`${scope}|${dir}`, { refresh: 'synthetic-other-R', userId: kind === 'wrong-user' ? '222222' : '111111', at: Date.now()-(kind === 'expired' ? 49*3600000 : 0), unsaved: true })
    let seed
    await seedRefreshToken(dir, { webToken: jwt('111111', 4), fp: scope, userId: '111111', refreshToken: 'synthetic-own-R',
      fetchImpl: async (_url, init) => { seed = init.headers.Authorization; return new Response(JSON.stringify({code:412})) } })
    assert.equal(seed, 'Bearer synthetic-own-R')
  }))
}

test('拒收他人 access 不保留其 refresh；无作用域拒收不建立目录共享槽', fixture(async (dir) => {
  await ensureFreshWeb(dir, { webToken: jwt('111111',4), fp:'111111', userId:'111111', force:true,
    fetchImpl: async () => response({access_token:jwt('222222',8), refresh_token:'synthetic-other'}) })
  assert.equal(recent().has(`111111|${dir}`), false)
  mkdirSync(join(dir,'vibex-session.json'))
  await ensureFreshWeb(dir, { webToken:jwt('111111',4), userId:'111111', force:true,
    fetchImpl:async()=>response({access_token:jwt('111111',1),refresh_token:'synthetic-unscoped'}) })
  assert.equal(recent().has(`|${dir}`), false)
}))

test('dedup 强证据升级保留最新mtime/source，多账号排序不回退；后遇weak不降级', fixture(async (dir) => {
  const a=jwt('111111',4), b=jwt('222222',4)
  const roots=[['Chrome',join(dir,'chrome')],['Edge',join(dir,'edge')]]
  function file(root,name,text,time){ const d=join(root,'Default','Local Storage','leveldb');mkdirSync(d,{recursive:true});const p=join(d,name);writeFileSync(p,text);utimesSync(p,new Date(time),new Date(time));return p }
  const latest=file(roots[0][1],'a.ldb',a,900000000)
  file(roots[0][1],'b.ldb',`https://www.runninghub.cn\0Rh-Accesstoken\0${b}`,700000000)
  file(roots[1][1],'a.ldb',`https://www.runninghub.cn\0Rh-Accesstoken\0${a}`,500000000)
  let out=scanLocalTokens({roots})
  assert.equal(out[0].userId,'111111')
  assert.equal(out[0].mtime,900000000)
  assert.equal(out[0].file,latest)
  assert.equal(out[0].browser,'Chrome')
  assert.equal(out[0].weak,false)
  // 同强度/弱证据更新 source 时也保留已收集的 host/强度。
  const newest=file(roots[1][1],'new.ldb',a,1100000000)
  out=scanLocalTokens({roots})
  assert.equal(out[0].file,newest)
  assert.equal(out[0].browser,'Edge')
  assert.equal(out[0].weak,false)
  assert.equal(out[0].host,'https://www.runninghub.cn')
}))
