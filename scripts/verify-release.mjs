#!/usr/bin/env node
// 发布验收（无外部依赖）：版本一致、文档同步、工具桥不复活、工作区干净、远端 SHA 一致。
// 用法：node scripts/verify-release.mjs [--offline] [--allow-dirty] [--installed]
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const args = new Set(process.argv.slice(2))
const offline = args.has("--offline")
const allowDirty = args.has("--allow-dirty")
const checkInstalled = args.has("--installed")

const failures = []
const pass = (name, fn) => {
  try {
    const detail = fn()
    console.log(`✅ ${name}${detail ? ` · ${detail}` : ""}`)
  } catch (error) {
    failures.push(`${name}: ${error.message}`)
    console.log(`❌ ${name}: ${error.message}`)
  }
}

const read = (file) => readFileSync(join(ROOT, file), "utf8")
const pkg = JSON.parse(read("package.json"))
const registry = JSON.parse(read("registry-entry.json"))
const readme = read("README.md")
const changelog = read("CHANGELOG.md")

pass("package 版本与 registry-entry 一致", () => {
  if (pkg.version !== registry.version) throw new Error(`${pkg.version} ≠ ${registry.version}`)
  return pkg.version
})

pass("README/CHANGELOG 已同步当前版本", () => {
  if (!readme.includes(pkg.version)) throw new Error(`README 缺少 ${pkg.version}`)
  if (!changelog.includes(`## ${pkg.version}`)) throw new Error(`CHANGELOG 缺少 ${pkg.version} 段`)
  return pkg.version
})

pass("免费通道工具桥不得复活", () => {
  if (existsSync(join(ROOT, "src/tool-bridge.mjs"))) throw new Error("src/tool-bridge.mjs 仍存在")
  const files = ["src/llm.mjs", "src/ws-bridge.mjs"].map(read).join("\n")
  if (/parseToolAction|toolCallSseResponse|bridgeMessages/u.test(files)) throw new Error("仍引用文本工具桥")
  return "无 tool-bridge"
})

pass("免费模型能力位与 README 边界一致", () => {
  const models = read("src/models.mjs")
  if (!/toolcall:\s*false/u.test(models)) throw new Error("freeCodingEntries 缺 toolcall:false")
  if (!/携带 `tools` 会返回 400|不支持 OpenAI 工具调用/u.test(readme)) throw new Error("README 未写工具边界")
  return "toolcall:false"
})

if (!offline) {
  pass("工作区干净", () => {
    const out = execFileSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" }).trim()
    if (out && !allowDirty) throw new Error(`有未提交改动：\n${out}`)
    return out ? "allow-dirty" : "clean"
  })
  pass("远端 main 与本地 HEAD 一致", () => {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()
    const remote = execFileSync("git", ["ls-remote", "origin", "refs/heads/main"], { cwd: ROOT, encoding: "utf8" }).trim().split(/\s+/)[0]
    if (!remote) throw new Error("读不到 origin/main")
    if (head !== remote) throw new Error(`本地 ${head.slice(0, 7)} ≠ 远端 ${remote.slice(0, 7)}`)
    return head.slice(0, 7)
  })
}

if (checkInstalled) {
  pass("Magpie 已安装同一版本", () => {
    const out = execFileSync("magpie", ["plugin", "list"], { cwd: ROOT, encoding: "utf8" })
    const line = out.split(/\r?\n/u).find((item) => item.includes("magpie-vibex")) ?? ""
    if (!line.includes(pkg.version)) throw new Error(`已安装列表未出现 ${pkg.version}`)
    return line.trim()
  })
}

if (failures.length) {
  console.error(`\nverify-release 失败 ${failures.length} 项`)
  process.exit(1)
}
console.log("\n✅ verify-release 通过")
