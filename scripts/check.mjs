import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const url4 = (path) => pathToFileURL(path).href

// 自检必须与本机登录态隔离：loader 会读 store/session，指向空临时文件才能断言「未登录」分支
const isolate = mkdtempSync(join(tmpdir(), "vibex-check-"))
writeFileSync(join(isolate, "plugin-auth.json"), "{}")
writeFileSync(join(isolate, "vibex-session.json"), "{}")
process.env.VIBEX_AUTH_STORE = join(isolate, "plugin-auth.json")
process.env.VIBEX_SESSION_FILE = join(isolate, "vibex-session.json")

// 上线前自检：动态 import 真源码 + 断言契约，避免「能跑但静默失效」。
// 注意：本文件与测试一律用「形状正确的合成令牌」，绝不写真实凭据。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const notes = []

// 合成凭据（非真实）：三段 JWT 形状 / 普通 key 形状
const FAKE_WEB_TOKEN = "eyJGYWtlSGVhZGVyMQ.eyJmYWtlIjoxfQ.c2lnFakeSignature1"
const FAKE_API_KEY = "rh-check-fake-key-1234567890"

function check(condition, message) {
  if (!condition) problems.push(message)
}

const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
check(pkg.type === "module", "package.json 必须 type=module")
check(pkg.main === "./index.mjs", "package.json main 必须是 ./index.mjs")
check(pkg.magpie?.name === "VibeX", "magpie.name 必须是 VibeX")
check(Boolean(pkg.magpie?.providers?.vibex), "magpie.providers.vibex 缺失")
check(String(pkg.magpie?.icon ?? "").startsWith("data:image/svg+xml;base64,"), "magpie.icon 必须是 base64 SVG data URL")
check(Number(pkg.magpie?.maxConcurrency) >= 1, "maxConcurrency 未设置")

const { VibexPlugin } = await import(url4(join(ROOT, "index.mjs")))
check(typeof VibexPlugin === "function", "index.mjs 必须导出唯一工厂 VibexPlugin")

const plugin = await VibexPlugin({}, { fetch: globalThis.fetch })
check(typeof plugin.config === "function", "缺少 config()")
check(plugin.auth?.provider === "vibex", "auth.provider 必须是 vibex")
check(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length >= 4, "auth.methods 至少 4 条快速登录路径")
check(typeof plugin.auth?.loader === "function", "缺少 auth.loader")
check(typeof plugin.auth?.usage === "function", "缺少 auth.usage")
check(plugin.provider?.id === "vibex", "provider.id 必须是 vibex")
check(typeof plugin.provider?.models === "function", "缺少 provider.models")
check(Object.keys(plugin.tool ?? {}).length >= 12, "工具数量不足 12 个")

for (const [name, tool] of Object.entries(plugin.tool ?? {})) {
  check(/^[A-Za-z0-9_-]{1,48}$/u.test(name), `工具名不合法：${name}`)
  check(typeof tool.description === "string" && tool.description.length > 10, `${name} 描述太短`)
  check(tool.args?.type === "object", `${name} 的 args 必须是 JSON Schema object`)
  check("required" in (tool.args ?? {}) ? Array.isArray(tool.args.required) : true, `${name} required 必须是数组`)
  check(typeof tool.execute === "function", `${name} 缺少 execute`)
}

// 登录项契约：api 型 authorize 必须快（不允许长网络等待）
const methods = plugin.auth.methods
for (const method of methods) {
  check(["api", "oauth"].includes(method.type), `未知登录方式 ${method.type}`)
  check(typeof method.label === "string" && method.label.length > 0, "登录方式缺 label")
}
const paste = methods.find((method) => method.type === "api" && /网页令牌/u.test(method.label))
check(Boolean(paste), "缺少「粘贴网页令牌」这种登录方式")
if (paste) {
  const started = Date.now()
  const result = await paste.authorize("")
  check(result.type === "failed", "空令牌必须返回 failed")
  check(Date.now() - started < 2_000, "空令牌失败必须秒回")
}

// config() 契约：即使目录拉不到也要给静态模型
const providerConfig = {}
await plugin.config(providerConfig)
const table = providerConfig.provider?.vibex?.models ?? {}
check(Object.keys(table).length >= 20, `config() 静态模型不足（当前 ${Object.keys(table).length}）`)
for (const [id, model] of Object.entries(table)) {
  check(Boolean(model.name), `${id} 缺 name`)
  check(model.limit?.context > 0, `${id} 缺 limit.context`)
  check(Array.isArray(model.modalities?.input) && Array.isArray(model.modalities?.output), `${id} 的 modalities 写全了输入输出`)
  check(model.free === undefined || model.free === true, `${id} 的 free 只能在厂商明示免费时为 true，禁止 rate=0 推断`)
}

// loader 契约：没有 key 时给 401，不能假装成功
const noKeyLoader = await plugin.auth.loader(async () => ({ key: "" }))
const noKeyResponse = await noKeyLoader.fetch("https://llm.runninghub.cn/v1/models")
check(noKeyResponse.status === 401, "未登录时 loader.fetch 必须返回 401（不能吞成 200）")
const webTokenLoader = await plugin.auth.loader(async () => ({ key: FAKE_WEB_TOKEN }))
const webTokenResponse = await webTokenLoader.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: "{}" })
check(webTokenResponse.status === 401, "网页令牌不能当 API Key 用（必须 401）")
check(webTokenResponse.headers.get("x-magpie-sign-in") === "kept", "网页令牌误用时必须带 X-Magpie-Sign-In: kept，避免把账号打死")

const apiKeyLoader = await plugin.auth.loader(async () => ({ key: FAKE_API_KEY }))
check(apiKeyLoader.baseURL === "https://llm.runninghub.cn/v1", "CN 网关地址不对")
check(apiKeyLoader.apiKey === FAKE_API_KEY, "API Key 没透传")

// 工具 execute 必须接收宿主 ctx（abort 透传）
let capturedCtx = null
const probeTool = { ...plugin.tool.account }
probeTool.execute = plugin.tool.account.execute
const probePlugin = await VibexPlugin({}, { fetch: globalThis.fetch })
const probe = probePlugin.tool.account
const probeArgs = {}
// 包装层内部约定：definition.execute({ ...ctx, ...hostCtx }, args)，这里验证 signal 能进来
let sawSignal = false
{
  const { TOOL_DEFINITIONS } = await import(url4(join(ROOT, "src/tools.mjs")))
  const original = TOOL_DEFINITIONS.account.execute
  TOOL_DEFINITIONS.account.execute = async (ctx) => {
    sawSignal = "abort" in (ctx ?? {}) || "directory" in (ctx ?? {})
    return { ok: true }
  }
  const { buildTools } = await import(url4(join(ROOT, "src/tools.mjs")))
  const tools = buildTools()
  await tools.account.execute(probeArgs, { abort: new AbortController().signal, directory: "X" })
  TOOL_DEFINITIONS.account.execute = original
  check(sawSignal, "buildTools 的 execute 包装必须把宿主 ctx（abort/directory）传进去")
}

// 全源码不许出现真实凭据形状 / 本机路径 / 内网 IP
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue
    const path = join(dir, name)
    const stat = statSync(path)
    if (stat.isDirectory()) walk(path, out)
    else if (/\.(?:mjs|json|md)$/u.test(name)) out.push(path)
  }
  return out
}
for (const file of walk(ROOT)) {
  const text = readFileSync(file, "utf8")
  const where = relative(ROOT, file)
  check(!/C:\\\\Users\\\\[a-z]/iu.test(text), `${where} 里写死了本机路径`)
  // 真实 RH 令牌：固定 JOSE 头 + 长签名
  check(!/eyJhbGciOiJIUzUxMiJ9\.[A-Za-z0-9_-]{40,}/u.test(text), `${where} 里粘了真令牌`)
  check(!/\{\{[A-Za-z]+_[0-9A-Za-z]{5,16}\}\}/u.test(text), `${where} 里残留了宿主占位符（会被填成真实值）`)
  check(!/10\.132\.\d+\.\d+/u.test(text), `${where} 里出现了内网 IP`)
}

notes.push(`模型静态表：${Object.keys(table).length} 个`)
notes.push(`工具：${Object.keys(plugin.tool ?? {}).length} 个`)
notes.push(`登录方式：${methods.length} 条`)

if (problems.length > 0) {
  console.error("❌ 自检失败：")
  for (const problem of problems) console.error("  -", problem)
  process.exit(1)
}
console.log("✅ 自检通过")
for (const note of notes) console.log("  ·", note)
