// magpie-vibex 第21轮：upload 动作的两道闸 + 工厂丢失 input.directory（1.3.19）。
//   R21-1 upload 只按扩展名猜类型（认不出→image），凭据文件会被原样上传到第三方 CDN
//   R21-2 fileType 可任意声明，与扩展名不一致时上游按错误类型落库
//   R21-3 `VibexPlugin(input)` 丢掉 input.directory，相对路径落到插件目录而非会话工作目录
// 全部离线：零真实网络（fetch 全为合成路由）、零真实凭据（合成 JWT）。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { VibexPlugin } from "../index.mjs"
import { buildTools } from "../src/tools.mjs"
import { MEDIA_TYPE_BY_EXT, checkUploadSource, secretPathReason } from "../src/upload-guard.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (sub = "r21u1") =>
  `${b64u({ alg: "HS256" })}.${b64u({ sub, epoch: 1, exp: Math.floor(Date.now() / 1000) + 86400 })}.synthetic-signature`
const WEB = fakeJwt()
const jr = (p, s = 200) => new Response(JSON.stringify(p), { status: s, headers: { "content-type": "application/json" } })

const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r21-"))
const API_KEY = "rh_synthetic_api_key_0123456789"
const seed = (dir) => writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({
  vibex: { type: "api", key: API_KEY, metadata: { userId: "r21u1", chatReady: true } }
}))

function routes(map) {
  const calls = []
  return {
    calls,
    fetch: async (url, init) => {
      const u = String(url).replace(/^https?:\/\/[^/]+/u, "").split("?")[0]
      calls.push({ u, method: init?.method ?? "GET" })
      for (const [re, handler] of map) if (re.test(u)) return handler(u, init)
      return jr({ error: "unrouted " + u }, 404)
    }
  }
}

const PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wD/AL0AAAAASUVORK5CYII=",
  "base64"
)

test("R21-1 凭据目录里的媒体文件也拒绝（黑名单优先于扩展名）", () => {
  const cfg = tempDir()
  const saved = process.env.MAGPIE_CONFIG_DIR
  process.env.MAGPIE_CONFIG_DIR = cfg
  try {
    mkdirSync(join(cfg, "sub"), { recursive: true })
    writeFileSync(join(cfg, "sub", "avatar.png"), PNG_BYTES)
    const blocked = checkUploadSource(join(cfg, "sub", "avatar.png"))
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /拒绝上传/u)
    assert.equal(secretPathReason(join(cfg, "plugin-auth.json")), "凭据目录")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_CONFIG_DIR
    else process.env.MAGPIE_CONFIG_DIR = saved
    rmSync(cfg, { recursive: true, force: true })
  }
})

test("R21-1 非媒体扩展名一律拒绝，不再「猜成 image」", () => {
  for (const name of ["plugin-auth.json", "id_rsa", "notes.txt", "app.env"]) {
    const verdict = checkUploadSource(join(tempDir(), name))
    assert.equal(verdict.ok, false, `${name} 必须被拒绝`)
  }
  const ssh = checkUploadSource(join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".ssh", "id_ed25519"))
  assert.equal(ssh.ok, false)
  assert.equal(secretPathReason(join(process.env.USERPROFILE ?? process.env.HOME ?? ".", ".ssh", "id_ed25519")), "凭据目录")
  const png = checkUploadSource(join(tempDir(), "shot.png"))
  assert.deepEqual(png, { ok: true, type: "image" })
  assert.equal(MEDIA_TYPE_BY_EXT[".mp4"], "video")
})

test("R21-2 fileType 与扩展名不一致时拒绝（防止按错误类型落库）", async () => {
  const dir = tempDir()
  try {
    seed(dir)
    writeFileSync(join(dir, "song.mp3"), Buffer.from("ID3synthetic"))
    const f = routes([])
    const tools = buildTools({ directory: dir, fetchImpl: f.fetch, signal: new AbortController().signal })
    const out = await tools.generate.execute({ action: "upload", filePath: "song.mp3", fileType: "image" }, {})
    assert.equal(out.ok, false)
    assert.match(out.error, /不一致/u)
    assert.equal(f.calls.length, 0, "拒绝发生在网络之前")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R21-2 凭据文件经 upload 被拒绝且零网络", async () => {
  const dir = tempDir()
  try {
    seed(dir)
    writeFileSync(join(dir, "leak.json"), JSON.stringify({ token: "sk-synthetic" }))
    const f = routes([])
    const tools = buildTools({ directory: dir, fetchImpl: f.fetch, signal: new AbortController().signal })
    const out = await tools.generate.execute({ action: "upload", filePath: "leak.json" }, {})
    assert.equal(out.ok, false)
    assert.match(out.error, /拒绝上传/u)
    assert.equal(f.calls.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R21-2 合法图片可以上传（闸门不是一刀切）", async () => {
  const dir = tempDir()
  try {
    seed(dir)
    writeFileSync(join(dir, "shot.png"), PNG_BYTES)
    const f = routes([[/\/media\/upload\/binary$/u, () => jr({ code: 0, data: { download_url: "https://cdn.synthetic/shot.png", size: PNG_BYTES.length, type: "image" } })]])
    const tools = buildTools({ directory: dir, fetchImpl: f.fetch, signal: new AbortController().signal })
    const out = await tools.generate.execute({ action: "upload", filePath: "shot.png" }, {})
    assert.equal(out.ok, true, out.error)
    assert.equal(out.downloadUrl, "https://cdn.synthetic/shot.png")
    assert.deepEqual(f.calls.map((c) => c.u), ["/openapi/v2/media/upload/binary"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("R21-3 VibexPlugin 把宿主 input.directory 传给工具层", async () => {
  const dir = tempDir()
  try {
    seed(dir)
    writeFileSync(join(dir, "rel.png"), PNG_BYTES)
    const f = routes([[/\/media\/upload\/binary$/u, () => jr({ code: 0, data: { download_url: "https://cdn.synthetic/rel.png" } })]])
    const plugin = await VibexPlugin({ directory: dir, fetch: f.fetch }, {})
    const out = await plugin.tool.generate.execute({ action: "upload", filePath: "rel.png" }, {})
    assert.equal(out.ok, true, out.error)
    assert.ok(f.calls.some((c) => c.u === "/openapi/v2/media/upload/binary"), "相对路径按 input.directory 解析")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
