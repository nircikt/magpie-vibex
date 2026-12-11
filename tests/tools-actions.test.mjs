// 新增动作回归（契约证据 vibex-re/CONTRACT.md + assets/controlApi-Bq39JLVG.js 逐字核对）：
//   rollback  POST /apps/{id}/rollback {commit}                 CA@312510 `jh`
//   remix     POST /apps/{id}/remix {name, llm_provider_id}     CA@309110 `uh`
//   能力保存  PUT  /apps/{id}/capabilities {enabled, expected_config_revision}  CA@305940 `Hm`
//   发评论    POST /gallery/{id}/comments {content}             CA@322341 `Fg`
// 全部离线 stub fetch。
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildTools } from "../src/tools.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2lnSig01`
const json = (payload, status = 200) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function webStore(sub = "7") {
  const dir = mkdtempSync(join(tmpdir(), "vibex-actions-"))
  const token = jwt(sub)
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}
function recorder(payload = {}) {
  const seen = []
  return {
    seen,
    fetchImpl: async (url, init = {}) => {
      seen.push({ url: String(url), method: init.method ?? "GET", body: init.body ? JSON.parse(init.body) : undefined })
      return json(payload)
    }
  }
}

test("app_action rollback：POST /apps/{id}/rollback + {commit}；缺 commit 拒绝", async () => {
  const dir = webStore()
  const rec = recorder({ ok: true })
  try {
    const tools = buildTools({ directory: dir, fetchImpl: rec.fetchImpl })
    const missing = await tools.app_action.execute({ appId: "app-1", action: "rollback" })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /commit/u)
    assert.equal(rec.seen.length, 0)
    // 1.3.7：回滚覆盖当前源码 → 缺 confirm 拒绝（破坏性写门槛）
    const noConfirm = await tools.app_action.execute({ appId: "app-1", action: "rollback", commit: "abc123def456" })
    assert.equal(noConfirm.ok, false)
    assert.equal(noConfirm.needConfirm, true)
    assert.equal(rec.seen.length, 0)
    const out = await tools.app_action.execute({ appId: "app-1", action: "rollback", commit: "abc123def456", confirm: true })
    assert.equal(out.ok, true)
    assert.equal(out.commit, "abc123def456")
    assert.equal(rec.seen.length, 1)
    assert.equal(rec.seen[0].method, "POST")
    assert.match(rec.seen[0].url, /\/vc\/api\/apps\/app-1\/rollback$/u)
    assert.deepEqual(rec.seen[0].body, { commit: "abc123def456" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_action remix：POST /apps/{id}/remix + {name, llm_provider_id}（缺省 null），返回新 app", async () => {
  const dir = webStore()
  const rec = recorder({ app: { app_id: "app-new", name: "二创项目", app_type: "web" } })
  try {
    const tools = buildTools({ directory: dir, fetchImpl: rec.fetchImpl })
    const out = await tools.app_action.execute({ appId: "app-template", action: "remix", name: "二创项目", llmProviderId: "free-deepseek-v4.1-flash" })
    assert.equal(out.ok, true)
    assert.equal(out.app.id, "app-new")
    assert.equal(rec.seen[0].method, "POST")
    assert.match(rec.seen[0].url, /\/vc\/api\/apps\/app-template\/remix$/u)
    assert.deepEqual(rec.seen[0].body, { name: "二创项目", llm_provider_id: "free-deepseek-v4.1-flash" })
    const bare = await tools.app_action.execute({ appId: "app-template", action: "remix" })
    assert.equal(bare.ok, true)
    assert.deepEqual(rec.seen[1].body, { name: null, llm_provider_id: null })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("capabilities set：PUT /apps/{id}/capabilities + {enabled, expected_config_revision}；缺参拒绝；options 默认仍可读", async () => {
  const dir = webStore()
  const rec = recorder({ required: [], optional: [], config_revision: 4 })
  try {
    const tools = buildTools({ directory: dir, fetchImpl: rec.fetchImpl })
    const noApp = await tools.capabilities.execute({ action: "set", enabled: ["rh-aigc"], expectedConfigRevision: 3 })
    assert.equal(noApp.ok, false)
    const noEnabled = await tools.capabilities.execute({ action: "set", appId: "app-1", expectedConfigRevision: 3 })
    assert.equal(noEnabled.ok, false)
    const noRevision = await tools.capabilities.execute({ action: "set", appId: "app-1", enabled: ["rh-aigc"] })
    assert.equal(noRevision.ok, false)
    assert.equal(rec.seen.length, 0, "缺参不许发请求")
    // 1.3.7：保存能力覆盖项目配置 → 缺 confirm 拒绝（破坏性写门槛）
    const noConfirm = await tools.capabilities.execute({ action: "set", appId: "app-1", enabled: ["rh-aigc"], expectedConfigRevision: 3 })
    assert.equal(noConfirm.ok, false)
    assert.equal(noConfirm.needConfirm, true)
    assert.equal(rec.seen.length, 0)
    const out = await tools.capabilities.execute({ action: "set", appId: "app-1", enabled: ["rh-aigc", "rh-login"], expectedConfigRevision: 3, confirm: true })
    assert.equal(out.ok, true)
    assert.equal(rec.seen[0].method, "PUT")
    assert.match(rec.seen[0].url, /\/vc\/api\/apps\/app-1\/capabilities$/u)
    assert.deepEqual(rec.seen[0].body, { enabled: ["rh-aigc", "rh-login"], expected_config_revision: 3 })
    const options = await tools.capabilities.execute({})
    assert.equal(options.ok, true)
    assert.match(rec.seen[1].url, /\/vc\/api\/capabilities\/options/u)
    assert.equal(rec.seen[1].method, "GET")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("comments post：POST /gallery/{id}/comments + {content}；缺 content/缺 confirm 拒绝；list 默认仍可读", async () => {
  const dir = webStore()
  const rec = recorder({ id: "c-1" })
  try {
    const tools = buildTools({ directory: dir, fetchImpl: rec.fetchImpl })
    const missing = await tools.comments.execute({ appId: "app-1", action: "post" })
    assert.equal(missing.ok, false)
    assert.match(missing.error, /content/u)
    // 1.3.2：公开评论不可撤回 → 必须显式 confirm:true（与 app_action delete 同级门槛）
    const noConfirm = await tools.comments.execute({ appId: "app-1", action: "post", content: "做得真棒" })
    assert.equal(noConfirm.ok, false)
    assert.match(noConfirm.error, /confirm/u)
    // 非字符串 content 不能被 str() 兜底成 "[object Object]" 发出去
    const badType = await tools.comments.execute({ appId: "app-1", action: "post", content: { text: "hi" }, confirm: true })
    assert.equal(badType.ok, false)
    assert.match(badType.error, /字符串/u)
    assert.equal(rec.seen.length, 0)
    const out = await tools.comments.execute({ appId: "app-1", action: "post", content: "做得真棒", confirm: true })
    assert.equal(out.ok, true)
    assert.equal(rec.seen[0].method, "POST")
    assert.match(rec.seen[0].url, /\/vc\/api\/gallery\/app-1\/comments$/u)
    assert.deepEqual(rec.seen[0].body, { content: "做得真棒" })
    const list = await tools.comments.execute({ appId: "app-1" })
    assert.equal(list.ok, true)
    assert.equal(rec.seen[1].method, "GET")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})