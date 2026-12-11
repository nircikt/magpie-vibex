// 1.3.10 功能自检修复回归：deletion-status 兜底 + verifyWebToken light 模式（全离线，零真实网络）。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildTools } from "../src/tools.mjs"
import { verifyWebToken } from "../src/auth.mjs"

const b64url = (obj) => Buffer.from(JSON.stringify(obj), "utf8").toString("base64url")
const fakeJwt = (payload) => `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.synthetic-signature`
const FUTURE = Math.floor(Date.now() / 1000) + 86400
const jsonRes = (payload, status = 200, headers = {}) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } })
const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix))

function webStore(sub) {
  const dir = tempDir("vibex-r12-tools-")
  const token = fakeJwt({ sub, exp: FUTURE })
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } }))
  return dir
}

// 按 URL 路由的 stub：DELETE 失败、deletion-status 返回指定 state
function routedFetch({ deleteStatus = 502, state } = {}) {
  const seen = []
  const impl = async (input, init = {}) => {
    const url = String(input?.url ?? input)
    const method = String(init?.method ?? "GET").toUpperCase()
    seen.push(`${method} ${url}`)
    if (url.includes("/deletion-status")) return jsonRes({ app_id: "app-1", job_id: "job-9", state })
    if (method === "DELETE") return jsonRes({ code: deleteStatus, msg: "bad gateway" }, deleteStatus)
    return jsonRes({})
  }
  impl.seen = seen
  return impl
}

test("app_action delete：502 + deletion-status=deleted → 判定已删除（ok:true, verified）", async () => {
  const dir = webStore("7")
  try {
    const fetchImpl = routedFetch({ deleteStatus: 502, state: "deleted" })
    const tools = buildTools({ directory: dir, fetchImpl })
    const out = await tools.app_action.execute({ action: "delete", appId: "app-1", confirm: true })
    assert.equal(out.ok, true, "deletion-status 证实删除已执行，不该报失败")
    assert.equal(out.verified, true)
    assert.equal(out.deletionState, "deleted")
    assert.equal(out.jobId, "job-9")
    assert.ok(!out.ambiguous, "已证实执行成功就不再 ambiguous")
    assert.ok(fetchImpl.seen.some((line) => line.includes("/deletion-status")), "必须真的查 deletion-status")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_action delete：502 + deletion-status=deleting → 保留 ambiguous 并回上游 state", async () => {
  const dir = webStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: routedFetch({ deleteStatus: 503, state: "deleting" }) })
    const out = await tools.app_action.execute({ action: "delete", appId: "app-1", confirm: true })
    assert.equal(out.ok, false)
    assert.equal(out.ambiguous, true)
    assert.equal(out.deletionState, "deleting")
    assert.match(String(out.hint), /不要重试/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_action delete：非 ambiguous 失败（401）不查 deletion-status", async () => {
  const dir = webStore("7")
  try {
    const seen = []
    const fetchImpl = async (input, init = {}) => {
      seen.push(`${String(init?.method ?? "GET").toUpperCase()} ${String(input?.url ?? input)}`)
      return jsonRes({ code: 401, msg: "TOKEN_INVALID" }, 401)
    }
    const tools = buildTools({ directory: dir, fetchImpl })
    const out = await tools.app_action.execute({ action: "delete", appId: "app-1", confirm: true })
    assert.equal(out.ok, false)
    assert.ok(!seen.some((line) => line.includes("/deletion-status")), "鉴权拒绝不可能已执行，别白付一次 RTT")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("verifyWebToken light：只打 capabilities 一条请求", async () => {
  const seen = []
  const token = fakeJwt({ sub: "7", nickName: "tester", exp: FUTURE })
  const fetchImpl = async (input) => {
    seen.push(String(input?.url ?? input))
    return jsonRes({ ok: true })
  }
  const out = await verifyWebToken(token, { fetchImpl, light: true })
  assert.equal(out.ok, true)
  assert.equal(out.light, true)
  assert.equal(out.userId, "7")
  assert.equal(out.name, "tester", "light 也要保留 JWT 里的显示名（调用方写会话要用）")
  assert.equal(seen.length, 1, `light 只应有 1 次请求，实际 ${seen.length}: ${seen.join(" | ")}`)
  assert.ok(seen[0].includes("/capabilities"))
})

test("verifyWebToken 全量：仍取 wallet + profile（登录主流程不退化）", async () => {
  const seen = []
  const token = fakeJwt({ sub: "7", exp: FUTURE })
  const fetchImpl = async (input) => {
    const url = String(input?.url ?? input)
    seen.push(url)
    if (url.includes("/capabilities")) return jsonRes({ mini_program: true })
    if (url.includes("/wallet-balance")) return jsonRes({ point_balance: 30 })
    return jsonRes({ nickName: "full" })
  }
  const out = await verifyWebToken(token, { fetchImpl })
  assert.equal(out.ok, true)
  assert.equal(out.light, undefined)
  assert.ok(out.wallet, "全量必须带 wallet")
  assert.ok(seen.length >= 3, `全量应有 capabilities+wallet+profile，实际 ${seen.length}`)
})

// ---------------- generate action=upload（1.3.10 新增） ----------------
function rhStore(sub) {
  const dir = tempDir("vibex-r12-rh-")
  // 顶层非 JWT → store 归类为 apiKey（OpenAPI 用）
  writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: "rh shared synthetic value", metadata: { userId: sub } } }))
  return dir
}

test("generate upload：multipart 原样透传（不 JSON.stringify、不写死 content-type）+ 回 downloadUrl", async () => {
  const dir = rhStore("7")
  const media = join(dir, "sample.png")
  writeFileSync(media, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))
  try {
    let seenBody = null
    let seenHeaders = null
    let seenUrl = ""
    const fetchImpl = async (input, init = {}) => {
      seenUrl = String(input?.url ?? input)
      seenBody = init?.body
      seenHeaders = init?.headers
      return jsonRes({ code: 0, data: { download_url: "https://cdn.example/up/sample.png", fileName: "sample.png", size: "6", type: "image" } })
    }
    const tools = buildTools({ directory: dir, fetchImpl })
    const out = await tools.generate.execute({ action: "upload", filePath: "sample.png" })
    assert.equal(out.ok, true, JSON.stringify(out))
    assert.equal(out.downloadUrl, "https://cdn.example/up/sample.png")
    assert.equal(out.type, "image")
    assert.match(seenUrl, /\/openapi\/v2\/media\/upload\/binary$/u)
    assert.ok(seenBody instanceof FormData, "FormData 必须原样传给 fetch（旧版会被 JSON.stringify 成 \"{}\"）")
    assert.equal(seenBody.get("apiKey"), "rh shared synthetic value")
    assert.equal(seenBody.get("fileType"), "image")
    assert.ok(seenBody.get("file") instanceof Blob)
    const headerMap = new Headers(seenHeaders ?? {})
    assert.ok(!headerMap.has("content-type"), "不能手写 content-type，boundary 要由 fetch 生成")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate upload：缺 filePath / 文件不存在 / 类型非法 → 明确报错且不发请求", async () => {
  const dir = rhStore("7")
  try {
    let calls = 0
    const tools = buildTools({ directory: dir, fetchImpl: async () => { calls++; return jsonRes({}) } })
    const missing = await tools.generate.execute({ action: "upload" })
    assert.equal(missing.ok, false)
    assert.match(String(missing.error), /filePath/u)
    const absent = await tools.generate.execute({ action: "upload", filePath: "no-such-file.png" })
    assert.equal(absent.ok, false)
    assert.match(String(absent.error), /读不到文件/u)
    writeFileSync(join(dir, "a.png"), Buffer.from([1, 2, 3]))
    const badType = await tools.generate.execute({ action: "upload", filePath: "a.png", fileType: "hologram" })
    assert.equal(badType.ok, false)
    assert.match(String(badType.error), /fileType/u)
    assert.equal(calls, 0, "校验失败不该发任何请求")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate upload：上游 200 但没 download_url → ok:false 且不算成功", async () => {
  const dir = rhStore("7")
  writeFileSync(join(dir, "b.png"), Buffer.from([1, 2, 3]))
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: 0, data: {} }) })
    const out = await tools.generate.execute({ action: "upload", filePath: "b.png" })
    assert.equal(out.ok, false)
    assert.match(String(out.error), /download_url/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate submit：code 421（并发上限）→ 429 + retryAfter + 不许重提的提示", async () => {
  const dir = rhStore("7")
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => jsonRes({ code: 421, msg: "TASK_QUEUE_MAXED" }) })
    const out = await tools.generate.execute({ endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(out.ok, false)
    assert.equal(out.status, 429)
    assert.equal(out.retryAfter, "60")
    assert.match(String(out.hint), /并发上限/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("generate submit：HTTP 429 Concurrency limit reached → 同样按并发上限解释", async () => {
  const dir = rhStore("7")
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => jsonRes({ errorMessage: "Concurrency limit reached" }, 429, { "retry-after": "30" })
    })
    const out = await tools.generate.execute({ endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "cat" } })
    assert.equal(out.ok, false)
    assert.equal(out.status, 429)
    assert.equal(out.retryAfter, "30", "上游 Retry-After 优先，别被写死的 60 盖掉")
    assert.match(String(out.hint), /并发上限/u)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------- app_create 创建体透传（1.3.10） ----------------
test("app_create：enabled_capabilities + pinnedHostIp 一次写进创建体（不再建完再 PATCH）", async () => {
  const dir = webStore("7")
  try {
    const seen = []
    const fetchImpl = async (input, init = {}) => {
      seen.push({ url: String(input?.url ?? input), method: String(init?.method ?? "GET").toUpperCase(), body: init?.body ? JSON.parse(init.body) : undefined })
      return jsonRes({ app: { app_id: "app-1", name: "n" } }, 200)
    }
    const tools = buildTools({ directory: dir, fetchImpl })
    const out = await tools.app_create.execute({
      name: "n",
      enabled_capabilities: ["data_storage", " user_login ", ""],
      pinnedHostIp: "203.0.113.7"
    })
    assert.equal(out.ok, true, JSON.stringify(out))
    const post = seen.find((entry) => entry.method === "POST")
    assert.ok(post, "应当有创建请求")
    assert.deepEqual(post.body.enabled_capabilities, ["data_storage", "user_login"])
    assert.equal(post.body.pinned_host_ip, "203.0.113.7")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("app_create：pinnedHostIp 非 IP 字面量 → 拒绝且不发请求", async () => {
  const dir = webStore("7")
  try {
    let calls = 0
    const tools = buildTools({ directory: dir, fetchImpl: async () => { calls++; return jsonRes({ app: { app_id: "app-1", name: "n" } }) } })
    const out = await tools.app_create.execute({ name: "n", pinnedHostIp: "not-an-ip.example.com" })
    assert.equal(out.ok, false)
    assert.match(String(out.error), /IP 字面量/u)
    assert.equal(calls, 0)
    const bare = await tools.app_create.execute({ name: "n" })
    assert.equal(bare.ok, true, "不传这两个字段时行为不变")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

