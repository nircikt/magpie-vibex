import { strict as assert } from "node:assert"
import test from "node:test"

import { flattenMessages } from "../src/ws-bridge.mjs"
import { bridgeMessages, bridgeSystemSection, parseToolAction, toolCallJsonResponse } from "../src/tool-bridge.mjs"

const tool = (name, properties = {}, description = "") => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties }
  }
})

test("免费通道注入客户端真实工具，并解析模型工具意图", () => {
  const tools = [tool("read", { file_path: { type: "string" } }, "读取本机文件")]
  const messages = [
    { role: "system", content: "用户问题" },
    { role: "user", content: "读取 D:\\a.txt" }
  ]
  const bridged = bridgeMessages(messages, tools)
  assert.equal(bridged.length, 3)
  assert.match(bridged.at(-1).content, /# 本地工具桥/u)
  assert.match(bridged.at(-1).content, /read/u)
  assert.match(bridged.at(-1).content, /file_path/u)

  const action = parseToolAction('{"tool":"read","arguments":{"path":"D:\\\\a.txt"}}', tools)
  assert.deepEqual(action, { tool: "read", arguments: { file_path: "D:\\a.txt" } })
})

test("未知工具和错误参数对象被拒绝，普通文本仍返回", () => {
  const tools = [tool("read", { file_path: {} })]
  assert.equal(parseToolAction('{"tool":"write","arguments":{}}', tools), null)
  assert.equal(parseToolAction("没有需要执行的操作", tools), null)
  const response = toolCallJsonResponse({ model: "free-test", actions: [{ tool: "read", arguments: { file_path: "a" } }] })
  assert.equal(response.status, 200)
})

test("工具桥清单有长度预算，不会把长 schema 无限展开", () => {
  const tools = Array.from({ length: 120 }, (_, index) => tool(`tool_${index}`, { data: { type: "string" } }, "x".repeat(500)))
  const section = bridgeSystemSection(tools)
  assert.ok(section.length < 20_000)
  assert.match(section, /其余 \d+ 个工具未列出/u)
})

test("工具结果进入免费通道上下文", () => {
  const prompt = flattenMessages([
    { role: "user", content: "读取文件" },
    { role: "assistant", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call_1", name: "read", content: "文件内容" },
    { role: "user", content: "总结结果" }
  ])
  assert.match(prompt, /\[read 工具结果\]/u)
  assert.match(prompt, /文件内容/u)
  assert.match(prompt, /总结结果/u)
})
