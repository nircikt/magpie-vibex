import { readFileSync, readdirSync, statSync, mkdtempSync, writeFileSync, rmSync } from "node:fs"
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
// 完全离线：注入 stub fetch 并临时替换 globalThis.fetch，任何真实上游请求（含写端点
// createConsumer/reset）都不可能发出；所有网络意图只进 networkLog。
// 注意：本文件与测试一律用「形状正确的合成令牌」（拼接构造），绝不写真实凭据/宿主占位符。
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")
const problems = []
const notes = []

// 合成凭据（非真实）：三段 JWT 形状 / 普通 key 形状。签名刻意短于 40 字符，
// 不会命中下方「真令牌」扫描；也不使用任何会被宿主填成真值的占位符写法。
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url")
const FAKE_WEB_TOKEN = [
  b64u({ alg: "HS512", typ: "JWT" }),
  b64u({ sub: "1", exp: Math.floor(Date.now() / 1000) + 3600 }),
  "c2lnbmF0dXJl"
].join(".")
const FAKE_API_KEY = "rh-" + "synthetic-check-key"

function check(condition, message) {
  if (!condition) problems.push(message)
}

// ---- 离线 stub fetch -------------------------------------------------------
const networkLog = []
function syntheticResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })
}
const { FALLBACK_MODELS } = await import(url4(join(ROOT, "src/context.mjs")))
const stubFetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : String(input?.url ?? input ?? "")
  networkLog.push({ url, method: String(init.method ?? "GET") })
  // 合成目录：30 条静态兜底 id（与真实目录同形状），保证 config() 静态表断言在离线条件下成立
  if (/\/v1\/models/u.test(url)) {
    return syntheticResponse({
      object: "list",
      data: FALLBACK_MODELS.map((id) => ({ id, owned_by: "runninghub", context_length: 131072 }))
    })
  }
  // 写端点一律给「已存在/拒绝」信封：即使走到这里也绝不模拟创建成功
  if (/createConsumer/u.test(url)) return syntheticResponse({ code: 301, msg: "PARAMS_INVALID" })
  if (/openapi\/reset/u.test(url)) return syntheticResponse({ code: 301, msg: "synthetic: reset disabled in check" })
  if (/apiKey\/get/u.test(url)) return syntheticResponse({ code: 0, data: {} })
  return syntheticResponse({ code: 0, data: {} })
}
const realFetch = globalThis.fetch
globalThis.fetch = stubFetch

try {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"))
  check(pkg.type === "module", "package.json 必须 type=module")
  check(pkg.main === "./index.mjs", "package.json main 必须是 ./index.mjs")
  check(pkg.magpie?.name === "VibeX", "magpie.name 必须是 VibeX")
  check(Boolean(pkg.magpie?.providers?.vibex), "magpie.providers.vibex 缺失")
  check(String(pkg.magpie?.icon ?? "").startsWith("data:image/svg+xml;base64,"), "magpie.icon 必须是 base64 SVG data URL")
  check(Number(pkg.magpie?.maxConcurrency) >= 1, "maxConcurrency 未设置")

  // icon：base64 解码后必须是合法 XML（标签配对、属性成对、无裸尖括号）
  function xmlWellFormed(xml) {
    const text = String(xml).trim()
    if (!text.startsWith("<svg") || !text.endsWith("</svg>")) return false
    const stack = []
    const re = /<(\/?)([A-Za-z][\w:.-]*)([^<>]*?)(\/?)>/gu
    let last = 0
    let match
    while ((match = re.exec(text))) {
      const between = text.slice(last, match.index)
      if (between.includes("<") || between.includes(">")) return false
      const [, closing, name, attrs, selfClose] = match
      if (closing) {
        if (stack.pop() !== name) return false
      } else if (!selfClose) {
        const attrText = attrs.trim()
        if (attrText && !/^(?:[\w:.-]+\s*=\s*"[^"]*"\s*)+$/u.test(`${attrText} `)) return false
        stack.push(name)
      }
      last = re.lastIndex
    }
    const tail = text.slice(last)
    if (tail.includes("<") || tail.includes(">")) return false
    return stack.length === 0
  }
  const iconData = String(pkg.magpie?.icon ?? "")
  const iconXml = Buffer.from(iconData.replace(/^data:image\/svg\+xml;base64,/u, ""), "base64").toString("utf8")
  check(xmlWellFormed(iconXml), "magpie.icon base64 解码后不是合法 SVG/XML")
  check(iconXml.includes("xmlns="), "magpie.icon 缺少 xmlns 声明")

  const { VibexPlugin } = await import(url4(join(ROOT, "index.mjs")))
  check(typeof VibexPlugin === "function", "index.mjs 必须导出唯一工厂 VibexPlugin")

  const plugin = await VibexPlugin({}, { fetch: stubFetch })
  check(typeof plugin.config === "function", "缺少 config()")
  check(plugin.auth?.provider === "vibex", "auth.provider 必须是 vibex")
  check(Array.isArray(plugin.auth?.methods) && plugin.auth.methods.length >= 4, "auth.methods 至少 4 条快速登录路径")
  check(typeof plugin.auth?.loader === "function", "缺少 auth.loader")
  check(typeof plugin.auth?.usage === "function", "缺少 auth.usage")
  check(plugin.provider?.id === "vibex", "provider.id 必须是 vibex")
  check(typeof plugin.provider?.models === "function", "缺少 provider.models")
  const toolNames = Object.keys(plugin.tool ?? {})
  check(toolNames.length === 17, `工具数必须精确 17（当前 ${toolNames.length}）`)
  check(!toolNames.some((name) => name.startsWith("vibex_")), "工具名不许自带 vibex_ 前缀（宿主会再加 magpie-vibex_，双前缀反模式）")

  for (const [name, tool] of Object.entries(plugin.tool ?? {})) {
    check(/^[a-z][a-z0-9_]{0,47}$/u.test(name), `工具名不合法：${name}`)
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
  check(noKeyResponse.status === 401, "未登录时 loader.fetch 一定要返回 401（不能吞成 200）")
  const webTokenLoader = await plugin.auth.loader(async () => ({ key: FAKE_WEB_TOKEN }))
  const webTokenResponse = await webTokenLoader.fetch("https://llm.runninghub.cn/v1/chat/completions", { method: "POST", body: "{}" })
  check(webTokenResponse.status === 401, "网页令牌不能当 API Key 用（必须 401）")
  check(webTokenResponse.headers.get("x-magpie-sign-in") === "kept", "网页令牌误用时必须带 X-Magpie-Sign-In: kept，避免把账号打死")

  const apiKeyLoader = await plugin.auth.loader(async () => ({ key: FAKE_API_KEY }))
  check(apiKeyLoader.baseURL === "https://llm.runninghub.cn/v1", "CN 网关地址不对")
  check(apiKeyLoader.apiKey === FAKE_API_KEY, "API Key 没透传")

  // 工具 execute 必须接收宿主 ctx（abort 透传）
  let sawSignal = false
  {
    const { TOOL_DEFINITIONS, buildTools } = await import(url4(join(ROOT, "src/tools.mjs")))
    const original = TOOL_DEFINITIONS.account.execute
    TOOL_DEFINITIONS.account.execute = async (ctx) => {
      sawSignal = "abort" in (ctx ?? {}) || "directory" in (ctx ?? {})
      return { ok: true }
    }
    const tools = buildTools()
    await tools.account.execute({}, { abort: new AbortController().signal, directory: "X" })
    TOOL_DEFINITIONS.account.execute = original
    check(sawSignal, "buildTools 的 execute 包装必须把宿主 ctx（abort/directory）传进去")
  }

  // 1.3.12：工具 schema 静态闸——顶层 args 必须 additionalProperties:false（宿主按声明裁剪入参，
  // 漏声明的字段会被静默丢掉）；嵌套对象 schema 必须显式声明 additionalProperties（布尔）；
  // enum 必须是非空字符串数组。防「schema 与 execute 漂移」类缺陷（1.3.5 limit/offset 同款）复发。
  {
    const { TOOL_DEFINITIONS } = await import(url4(join(ROOT, "src/tools.mjs")))
    const problems = []
    const walkSchema = (node, path) => {
      if (!node || typeof node !== "object") return
      if (node.type === "object" || node.properties) {
        if (typeof node.additionalProperties !== "boolean") problems.push(`${path} 缺显式 additionalProperties`)
        for (const [key, sub] of Object.entries(node.properties ?? {})) walkSchema(sub, `${path}.${key}`)
      }
      if (node.enum !== undefined) {
        if (!Array.isArray(node.enum) || node.enum.length === 0 || node.enum.some((x) => typeof x !== "string")) {
          problems.push(`${path}.enum 必须是非空字符串数组`)
        }
      }
      if (node.items) walkSchema(node.items, `${path}[]`)
    }
    for (const [name, def] of Object.entries(TOOL_DEFINITIONS)) {
      if (def.args?.additionalProperties !== false) problems.push(`${name}.args 必须 additionalProperties:false`)
      walkSchema(def.args, name)
    }
    check(problems.length === 0, `工具 schema 闸：${problems.slice(0, 6).join("；")}`)
  }

  // 零真实网络断言：整个自检期间 globalThis.fetch 已被 stub 替换，
  // 所有网络意图都只进 networkLog；这里如实列出供人工复核。
  check(networkLog.every((entry) => typeof entry.url === "string"), "networkLog 形状异常")
  notes.push(`离线 stub 拦下的网络意图：${networkLog.length} 次${networkLog.length ? `（${[...new Set(networkLog.map((e) => `${e.method} ${e.url}`))].join("；")}）` : ""}`)

  // ---- 全源码扫描：真实凭据形状 / 本机路径 / 内网 IP / 宿主占位符 -------------
  // 模式一律拼接构造：扫描器自身的模式字面量不会自匹配（也不用排除自己）。
  const SCANNERS = [
    { re: new RegExp("[A-Za-z]:" + "[\\\\/]{1,2}" + "Users" + "[\\\\/]{1,2}" + "[a-z]", "iu"), msg: "写死了本机路径（单/双反斜杠或正斜杠）" },
    { re: new RegExp("eyJ" + "[A-Za-z0-9_-]{7,}" + "\\." + "eyJ" + "[A-Za-z0-9_-]{10,}" + "\\." + "[A-Za-z0-9_-]{40,}", "u"), msg: "粘了真 JWT 令牌（任意 alg，长签名）" },
    { re: new RegExp("\\{\\{" + "[A-Za-z]+_[0-9A-Za-z]{5,16}" + "\\}\\}", "u"), msg: "残留了宿主占位符（会被填成真实值）" },
    { re: new RegExp("10" + "\\.132\\." + "\\d+\\.\\d+", "u"), msg: "出现了内网 IP" }
  ]
  // 32 位 hex key 单独按行判：明确声明的合成夹具（FAKE_/mock/stub/synthetic）与
  // username 类 JWT 声明不是凭据，跳过；其余一律按真 key 报。
  const HEX32 = new RegExp("\\b" + "[0-9a-f]{32}" + "\\b", "gu")
  const SYNTHETIC_LINE = /fake|mock|stub|synthetic|username|user_name|displayname/iu
  // 上游 app id 就是 app-<32hex>（示例/错误文案里必然出现），它不是凭据，按行放行。
  const APP_ID_LINE = /app-[0-9a-f]{32}/iu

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
    for (const scanner of SCANNERS) {
      check(!scanner.re.test(text), `${where} ${scanner.msg}`)
    }
    for (const line of text.split("\n")) {
      HEX32.lastIndex = 0
      if (HEX32.test(line) && !SYNTHETIC_LINE.test(line) && !APP_ID_LINE.test(line)) {
        check(false, `${where} 疑似粘了真 32 位 hex API Key`)
        break
      }
    }
  }

  notes.push(`模型静态表：${Object.keys(table).length} 个`)
  notes.push(`工具：${toolNames.length} 个`)
  notes.push(`登录方式：${methods.length} 条`)
} finally {
  globalThis.fetch = realFetch
  rmSync(isolate, { recursive: true, force: true })
}

if (problems.length > 0) {
  console.error("❌ 自检失败：")
  for (const problem of problems) console.error("  -", problem)
  process.exit(1)
}
console.log("✅ 自检通过（完全离线，零真实网络）")
for (const note of notes) console.log("  ·", note)
