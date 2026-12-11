// Round 16 (1.3.16) lead-thread regression: residual same-family defects the
// cred auditor flagged as out-of-path. All local synthetic fixtures + stub fetch.
// Covers: rh-key bare Number(code) fail-open, JWT sub adoption gate in
// methods/plugin/llm, and llm gateway envelope bizCode coercion.
import test from 'node:test'
import assert from 'node:assert/strict'
import { apiKeyStatus, createConsumerKey, resetOpenapiKey, resolveChatKey } from '../src/rh-key.mjs'
import { jwtSubject, subjectOf, bizCodeOf } from '../src/auth.mjs'

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
let seq = 0
const jwt = (claims = {}, hours = 8) => [
  b64({ alg: 'HS256', typ: 'JWT' }),
  b64({ exp: Math.floor(Date.now() / 1000) + hours * 3600, username: 'synthetic', epoch: 1, nonce: (seq += 1), ...claims }),
  'synthetic-signature'
].join('.')
const res = (obj, status = 200) => new Response(JSON.stringify(obj), { status })
// A syntactically valid 32-hex API key that isFullKey accepts.
const FULLKEY = 'a'.repeat(32)

// ---- rh-key: malformed success/auth codes must not be coerced (fail-closed) ----

test('R16-L1 apiKeyStatus: code=[0] must NOT be treated as success', async () => {
  const fetchImpl = async () => res({ code: [0], data: { normalApiKey: 'masked****key' } })
  const r = await apiKeyStatus('tok', { fetchImpl })
  assert.equal(r.ok, false, 'array-wrapped 0 must not coerce to success')
})

test('R16-L2 apiKeyStatus: code=" " must NOT be treated as success', async () => {
  const fetchImpl = async () => res({ code: '   ', data: { normalApiKey: 'masked****key' } })
  const r = await apiKeyStatus('tok', { fetchImpl })
  assert.equal(r.ok, false)
})

test('R16-L3 apiKeyStatus: real code=0 still succeeds (baseline)', async () => {
  const fetchImpl = async () => res({ code: 0, data: { normalApiKey: 'masked****key' } })
  const r = await apiKeyStatus('tok', { fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.hasPersonal, true)
})

test('R16-L4 apiKeyStatus: code=[412] must NOT be misjudged as auth', async () => {
  const fetchImpl = async () => res({ code: [412], msg: 'weird' }, 200)
  const r = await apiKeyStatus('tok', { fetchImpl })
  assert.equal(r.ok, false)
  // array-wrapped 412 is NaN via bizCodeOf -> not a real auth code
  assert.notEqual(r.reason, 'auth')
})

test('R16-L5 apiKeyStatus: real code=412 still auth (baseline)', async () => {
  const fetchImpl = async () => res({ code: 412, msg: 'TOKEN_INVALID' }, 200)
  const r = await apiKeyStatus('tok', { fetchImpl })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'auth')
  assert.equal(r.authRejected, true)
})

test('R16-L6 createConsumerKey: code=[0] with full key must NOT succeed', async () => {
  const fetchImpl = async () => res({ code: [0], data: FULLKEY })
  const r = await createConsumerKey('tok', { fetchImpl })
  assert.equal(r.ok, false, 'malformed success code must not adopt the key')
})

test('R16-L7 createConsumerKey: real code=0 with full key succeeds (baseline)', async () => {
  const fetchImpl = async () => res({ code: 0, data: FULLKEY })
  const r = await createConsumerKey('tok', { fetchImpl })
  assert.equal(r.ok, true)
  assert.equal(r.key, FULLKEY)
})

test('R16-L8 createConsumerKey: code=[301] must NOT report exists', async () => {
  const fetchImpl = async () => res({ code: [301], msg: 'weird' })
  const r = await createConsumerKey('tok', { fetchImpl })
  assert.equal(r.ok, false)
  assert.notEqual(r.exists, true)
})

test('R16-L9 resetOpenapiKey: code=false with full key must NOT succeed', async () => {
  const fetchImpl = async () => res({ code: false, data: FULLKEY })
  const r = await resetOpenapiKey('tok', { fetchImpl })
  assert.equal(r.ok, false)
  // destructive reset must never auto-retry even on real auth failure
  assert.equal(r.authRejected, undefined)
})

test('R16-L10 resolveChatKey: propagates fail-closed on malformed code', async () => {
  const fetchImpl = async () => res({ code: [0], data: FULLKEY })
  const r = await resolveChatKey('tok', { fetchImpl })
  assert.equal(r.ok, false)
})

// ---- JWT subject adoption gate (shared guard used by methods/plugin/llm) ----

test('R16-L11 jwtSubject rejects object sub', () => {
  assert.equal(jwtSubject(jwt({ sub: { a: 1 } })), '')
})

test('R16-L12 jwtSubject rejects boolean sub', () => {
  assert.equal(jwtSubject(jwt({ sub: false })), '')
  assert.equal(jwtSubject(jwt({ sub: true })), '')
})

test('R16-L13 jwtSubject rejects array sub', () => {
  assert.equal(jwtSubject(jwt({ sub: ['123'] })), '')
})

test('R16-L14 jwtSubject accepts numeric and string sub (baseline)', () => {
  assert.equal(jwtSubject(jwt({ sub: 111111 })), '111111')
  assert.equal(jwtSubject(jwt({ sub: '222222' })), '222222')
})

test('R16-L15 subjectOf trims string, rejects non-scalar', () => {
  assert.equal(subjectOf('  333333  '), '333333')
  assert.equal(subjectOf({}), '')
  assert.equal(subjectOf(null), '')
  assert.equal(subjectOf(444444), '444444')
})

// ---- bizCodeOf single source (used by llm gateway envelope + rh-key) ----

test('R16-L16 bizCodeOf: malformed values are NaN, real codes preserved', () => {
  assert.ok(Number.isNaN(bizCodeOf([0])))
  assert.ok(Number.isNaN(bizCodeOf('   ')))
  assert.ok(Number.isNaN(bizCodeOf(false)))
  assert.ok(Number.isNaN(bizCodeOf({})))
  assert.ok(Number.isNaN(bizCodeOf(undefined)))
  assert.ok(Number.isNaN(bizCodeOf(null)))
  assert.equal(bizCodeOf(0), 0)
  assert.equal(bizCodeOf(200), 200)
  assert.equal(bizCodeOf('412'), 412)
})