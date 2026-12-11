// 1.3.14 第十四轮全面自检回归（全离线合成夹具，零真实网络）。
import { strict as assert } from "node:assert"
import test from "node:test"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { modelEntries, configureProvider } from "../src/models.mjs"
import { createLoader, toModelEntry } from "../src/llm.mjs"
import { buildTools, clearGalleryCache } from "../src/tools.mjs"
import { usageHook } from "../src/usage.mjs"
import { runCodingPrompt } from "../src/ws-bridge.mjs"

const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const fakeJwt = (payload) => `${b64u({ alg: "HS256" })}.${b64u(payload)}.synthetic-signature`
const WEB = fakeJwt({ sub: "1234567", exp: Math.floor(Date.now() / 1000) + 86400 })
const jr = (p, s = 200) => new Response(JSON.stringify(p), { status: s, headers: { "content-type": "application/json" } })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const API_KEY = "rh-fake-synthetic-key-0123456789abcdef"
const URL_CHAT = "https://llm.runninghub.cn/v1/chat/completions"
const tempDir = () => mkdtempSync(join(tmpdir(), "vibex-r16-"))
const enc = new TextEncoder()

function sseLoader(chunks) {
  const dir = tempDir()
  writeFileSync(join(dir, "plugin-auth.json"), "{}")
  const loader = createLoader({
    directory: dir,
    fetchImpl: async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const chunk of chunks) c.enqueue(enc.encode(chunk))
            c.close()
          }
        }),
        { status: 200, headers: { "content-type": "text/event-stream" } }
      )
  })
  return { dir, loader }
}

async function streamText(loader) {
  const auth = await loader(async () => ({ key: API_KEY }))
  const res = await auth.fetch(URL_CHAT, { method: "POST", body: JSON.stringify({ model: "glm-5.2", stream: true, messages: [{ role: "user", content: "hi" }] }) })
  return res.text()
}

// lead 自审发现：1.3.13 hostModalities 把 file/document 归一成 pdf 后，boolBits 的 attachment
// 判据不认 pdf → 纯 PDF 输入模型 attachment:false 静默关附件（回归）；上游直接报 pdf 的模型
// 在 1.3.13 前同样漏判。修前实测：["text","file"] → dynAttach:false/statAttach:false。
test("attachment 判据认 pdf：纯 PDF 输入模型附件能力不静默关闭（file/document/pdf 三形态）", () => {
  for (const mods of [["text", "file"], ["text", "document"], ["text", "pdf"], ["text", "image", "video", "file"]]) {
    const entry = toModelEntry({ id: "m", context_length: 131_072, input_modalities: mods, capabilities: { tools: true, streaming: true } }, "cn")
    const dyn = modelEntries({ models: [entry], region: "cn" })["m"]
    assert.equal(dyn.capabilities.input.pdf, true, `${mods} pdf 位必须 true`)
    assert.equal(dyn.capabilities.attachment, true, `${mods} 归一后 attachment 不得 false`)
    const cfg = {}
    configureProvider(cfg, { models: [entry], region: "cn" })
    const stat = cfg.provider.vibex.models["m"]
    assert.equal(stat.attachment, true, `${mods} 静态表 attachment 不得 false`)
    assert.ok(stat.modalities.input.includes("pdf"), `${mods} 契约面词表含 pdf`)
    assert.ok(!stat.modalities.input.includes("file") && !stat.modalities.input.includes("document"))
  }
  // 纯文本模型不得误开附件
  const textOnly = toModelEntry({ id: "t", context_length: 131_072, input_modalities: ["text"], capabilities: { tools: true, streaming: true } }, "cn")
  const dynT = modelEntries({ models: [textOnly], region: "cn" })["t"]
  assert.equal(dynT.capabilities.attachment, false)
  assert.equal(dynT.capabilities.input.pdf, false)
})

// lead 自审发现：DONE 子串匹配在整块文本里跑——模型正文回显 "data:[DONE]" 被误判终止符，
// 提前 cancel、半截答案静默记 200（修前实测 MORE 段丢失）。整行锚定后正文回显不再误判。
test("SSE 正文回显 data:[DONE] / data: [DONE] 不得误判终止符（整行锚定）", async () => {
  const { dir, loader } = sseLoader([
    'data: {"choices":[{"delta":{"content":"echo data:[DONE] and data: [DONE] end"}}]}\n\n',
    'data: {"choices":[{"delta":{"content":" MORE"}}]}\n\n',
    "data: [DONE]\n\n"
  ])
  try {
    const text = await streamText(loader)
    assert.ok(text.includes(" MORE"), `正文回显不得截断后续帧：${text.slice(-300)}`)
    assert.ok(!text.includes("vibex_gateway_truncated"), "正常完成不得误报截断")
    assert.ok(text.includes("[DONE]"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("SSE 紧凑/CRLF/无尾换行 DONE 均正常收尾，不误报 truncated", async () => {
  for (const done of ["data:[DONE]\n\n", "data: [DONE]\r\n\r\n", "data:\t[DONE]\n\n", "data: [DONE]"]) {
    const { dir, loader } = sseLoader(['data: {"choices":[{"delta":{"content":"ok"}}]}\n\n', done])
    try {
      const text = await streamText(loader)
      assert.ok(!text.includes("vibex_gateway_truncated"), `DONE 形态 ${JSON.stringify(done)} 不得误报截断`)
      assert.ok(text.includes("ok"))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("SSE 跨块半行 DONE 由 tail 缓冲拼回识别", async () => {
  const { dir, loader } = sseLoader([
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
    "data: [DO",
    "NE]\n\n"
  ])
  try {
    const text = await streamText(loader)
    assert.ok(!text.includes("vibex_gateway_truncated"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// lead 自审发现：raceSignal 的 removeEventListener 非可选调用——鸭子 signal（只有
// addEventListener）在 promise resolve 清理时抛 TypeError → 永不 settle（同 ws-bridge 1.3.13 挂死类）。
test("raceSignal 鸭子 signal（缺 removeEventListener）不得挂死工具调用", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), JSON.stringify({ vibex: { key: WEB, metadata: { vibexToken: WEB, userId: "1234567" } } }))
    clearGalleryCache()
    const tools = buildTools({ directory: dir, fetchImpl: async () => { await sleep(20); return jr({ items: [{ id: "g1", title: "t" }] }) } })
    const duck = { aborted: false, addEventListener() {} } // 无 removeEventListener
    const r = await tools.gallery.execute({}, { signal: duck })
    assert.equal(r.ok, true, `鸭子 signal 不得挂死：${JSON.stringify(r).slice(0, 200)}`)
  } finally {
    clearGalleryCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

// lead 自审发现：usage.raceCancel 无 typeof 守卫（只有 aborted 字段的鸭子同步抛）+
// removeEventListener 非可选（缺 remove 的鸭子永不 settle）——额度卡报错/挂死。
test("usage 鸭子 signal：只有 aborted 字段不抛、缺 removeEventListener 不挂死", async () => {
  const dir = tempDir()
  try {
    writeFileSync(join(dir, "plugin-auth.json"), "{}")
    const token = fakeJwt({ sub: "r16-usage-duck", exp: Math.floor(Date.now() / 1000) + 86400 })
    const usage = usageHook({ directory: dir, fetchImpl: async () => jr({}) })
    const getAuth = async () => ({ key: token, metadata: { vibexToken: token, userId: "1234567" } })
    const r1 = await usage(getAuth, null, { signal: { aborted: false } })
    assert.equal(r1.plan, "VibeX", `只有 aborted 字段不得同步抛：${JSON.stringify(r1)}`)
    const token2 = fakeJwt({ sub: "r16-usage-duck2", exp: Math.floor(Date.now() / 1000) + 86400 })
    const getAuth2 = async () => ({ key: token2, metadata: { vibexToken: token2, userId: "1234567" } })
    const r2 = await usage(getAuth2, null, { signal: { aborted: false, addEventListener() {} } })
    assert.equal(r2.plan, "VibeX", `缺 removeEventListener 不得挂死：${JSON.stringify(r2)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// lead 自审发现：runOnce 两条路径（复用/新建）的 addEventListener 无 typeof 守卫——
// 只有 aborted 字段的鸭子 signal 同步抛，整轮免费对话被归成 internal。
class R16SuccessWS {
  constructor() { this.readyState = 1; this.sent = []; setTimeout(() => this.onopen && this.onopen(), 0) }
  emit(f) { setTimeout(() => this.onmessage && this.onmessage({ data: JSON.stringify(f) }), 0) }
  send(raw) {
    const f = JSON.parse(raw); this.sent.push(f)
    if (f.type === "init_root") this.emit({ type: "ready" })
    else if (f.type === "new_session") this.emit({ type: "session_info", session_id: "s" })
    else if (f.type === "prompt") this.emit({ type: "claude_event", event: { type: "result", subtype: "success", is_error: false, result: "答案", session_id: "s" } })
  }
  close() { this.readyState = 3 }
}

test("runCodingPrompt 鸭子 signal（只有 aborted 字段）不得同步抛成 internal", async () => {
  const r = await runCodingPrompt({
    token: "r16-duck-synthetic-token", meta: { app_id: "app-r16", host_ip: "10.1.2.3", host_ports: "8080" },
    text: "hi", timeoutMs: 5_000, signal: { aborted: false }, WebSocketImpl: R16SuccessWS
  })
  assert.equal(r.ok, true, `鸭子 signal 不得崩：${JSON.stringify(r).slice(0, 200)}`)
  assert.equal(r.text, "答案")
})