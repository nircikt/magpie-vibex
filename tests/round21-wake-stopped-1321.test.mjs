// 1.3.21 回归：平台停机旧容器（全 not_created 且 created_at 已久）→ 主动 /start 自愈，
// 不再永久卡死 503「都在部署中」。新建冷启动（created_at 新）保持原瞬时文案、不重复 /start。
// 全部注入 fetchImpl，零真实网络。
import test from "node:test"
import assert from "node:assert/strict"
import { fetchAppMetas, wakeStoppedApps, resetAppWake, invalidateAppsCache } from "../src/ws-bridge.mjs"

const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const mkToken = (sub) => `eyJhbGciOiJIUzI1NiJ9.${b64u({ sub, exp: 9999999999 })}.c2lnbmF0dXJlMTIz`
const DAY = 24 * 3600 * 1000
const mkApps = (n, { status = "not_created", ageMs = 2 * DAY } = {}) =>
  Array.from({ length: n }, (_, i) => ({
    app_id: `app-${i}`,
    name: "magpie-vibex",
    status_cached: status,
    created_at: new Date(Date.now() - ageMs).toISOString(),
    host_ip: "1.2.3.4",
    host_ports: {}
  }))
const jsonRes = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } })

// 记录 /start 调用；GET /apps 回给定列表。startStatus/startJson 控制 /start 回包。
function stub({ apps, startStatus = 200, startJson = { ok: true } }) {
  const startCalls = []
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || "GET"
    if (/\/apps\/[^/]+\/start$/u.test(url) && method === "POST") {
      startCalls.push(url.split("/apps/")[1].replace("/start", ""))
      return jsonRes(startJson, startStatus)
    }
    if (/\/apps$/u.test(url) && method === "GET") return jsonRes({ apps })
    return jsonRes({ code: 0 }, 200)
  }
  return { fetchImpl, startCalls }
}
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms))

test("停机旧容器：全 not_created 且 created_at 已久 → busy 新文案 + 触发 /start", async () => {
  resetAppWake()
  const token = mkToken("stale-user-1")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({ apps: mkApps(3) })
  const res = await fetchAppMetas({ token, fetchImpl })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "busy")
  assert.match(res.error, /已停机/u)
  assert.match(res.error, /已自动触发启动/u)
  await tick()
  assert.deepEqual(startCalls.sort(), ["app-0", "app-1", "app-2"])
})

test("冷却：90s 内第二次探测不再重复 /start", async () => {
  resetAppWake()
  const token = mkToken("cooldown-user")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({ apps: mkApps(2) })
  await fetchAppMetas({ token, fetchImpl })
  await tick()
  const first = startCalls.length
  assert.equal(first, 2)
  const again = await fetchAppMetas({ token, fetchImpl })
  assert.equal(again.reason, "busy")
  await tick()
  assert.equal(startCalls.length, first, "冷却期内不得再打 /start")
})

test("新建冷启动：created_at 很新 → 原瞬时文案，不 /start（createDefaultApp 已启动）", async () => {
  resetAppWake()
  const token = mkToken("fresh-user")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({ apps: mkApps(2, { ageMs: 60_000 }) })
  const res = await fetchAppMetas({ token, fetchImpl })
  assert.equal(res.reason, "busy")
  assert.match(res.error, /都在部署中/u)
  await tick()
  assert.equal(startCalls.length, 0)
})

test("/start 回 409 APP_LIFECYCLE_BUSY 视为已触发，不抛错", async () => {
  resetAppWake()
  const token = mkToken("busy409-user")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({
    apps: mkApps(1),
    startStatus: 409,
    startJson: { ok: false, error: { code: "APP_LIFECYCLE_BUSY", status: 409 } }
  })
  const res = await fetchAppMetas({ token, fetchImpl })
  assert.equal(res.reason, "busy")
  await tick()
  assert.equal(startCalls.length, 1)
})

test("wakeStoppedApps：/start 回 412 信封 → reason:auth（接自愈），不吞成成功", async () => {
  resetAppWake()
  const token = mkToken("auth-user")
  const { fetchImpl } = stub({ apps: [], startStatus: 200, startJson: { code: 412, msg: "TOKEN_INVALID" } })
  const res = await wakeStoppedApps({ token, fetchImpl, appIds: ["app-x"] })
  assert.equal(res.ok, false)
  assert.equal(res.reason, "auth")
})

test("单飞：并发探测同一账号只触发一批 /start（≤5）", async () => {
  resetAppWake()
  const token = mkToken("singleflight-user")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({ apps: mkApps(8) })
  await Promise.all([fetchAppMetas({ token, fetchImpl }), fetchAppMetas({ token, fetchImpl }), fetchAppMetas({ token, fetchImpl })])
  await tick()
  assert.ok(startCalls.length <= 5, `应封顶 5，实际 ${startCalls.length}`)
  assert.equal(new Set(startCalls).size, startCalls.length, "不得重复 /start 同一 app")
})

test("上限：8 个停机容器只唤醒前 5 个（MAX_PARALLEL_APPS）", async () => {
  resetAppWake()
  const token = mkToken("cap-user")
  invalidateAppsCache(token)
  const { fetchImpl, startCalls } = stub({ apps: mkApps(8) })
  await fetchAppMetas({ token, fetchImpl })
  await tick()
  assert.equal(startCalls.length, 5)
})

test("有 running 容器：正常 ok 路径，不触发 /start", async () => {
  resetAppWake()
  const token = mkToken("running-user")
  invalidateAppsCache(token)
  const apps = mkApps(2)
  apps[0].status_cached = "running"
  const { fetchImpl, startCalls } = stub({ apps })
  const res = await fetchAppMetas({ token, fetchImpl })
  assert.equal(res.ok, true)
  assert.equal(res.metas.length, 1)
  await tick()
  assert.equal(startCalls.length, 0)
})

test("wakeStoppedApps：空 appIds → reason:input，不发请求", async () => {
  resetAppWake()
  const token = mkToken("empty-user")
  const { fetchImpl, startCalls } = stub({ apps: [] })
  const res = await wakeStoppedApps({ token, fetchImpl, appIds: [] })
  assert.equal(res.reason, "input")
  assert.equal(startCalls.length, 0)
})