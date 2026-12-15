const DEFAULT_MAX_TOOLS = 60
const DEFAULT_MAX_CHARS = 14_000

function toolName(tool) {
  return tool?.type === "function" ? tool.function?.name : tool?.name
}

function toolDefinition(tool) {
  return tool?.type === "function" ? tool.function : tool
}

function toolIndex(tools) {
  const byName = new Map()
  for (const tool of Array.isArray(tools) ? tools : []) {
    const definition = toolDefinition(tool)
    const name = String(definition?.name ?? "").trim()
    if (!name || byName.has(name)) continue
    const properties = definition?.parameters?.properties
    byName.set(name, {
      tool,
      properties: properties && typeof properties === "object" && !Array.isArray(properties) ? Object.keys(properties) : []
    })
  }
  return byName
}

function toolLines(names, index, maxChars) {
  const lines = []
  let used = 0
  for (const name of names) {
    const item = index.get(name)
    const definition = toolDefinition(item?.tool)
    const description = String(definition?.description ?? "").replace(/\s+/gu, " ").trim()
    const parameters = JSON.stringify(definition?.parameters ?? {})
    const line = `- ${name}${parameters && parameters !== "{}" ? ` 参数 schema：${parameters}` : ""}${description ? ` 说明：${description}` : ""}`
    if (used + line.length + 1 > maxChars) break
    lines.push(line)
    used += line.length + 1
  }
  return lines
}

export function bridgeSystemSection(tools, { maxTools = DEFAULT_MAX_TOOLS, maxChars = DEFAULT_MAX_CHARS } = {}) {
  const index = toolIndex(tools)
  const names = [...index.keys()].slice(0, maxTools)
  const head = [
    "# 本地工具桥（必须遵守）",
    "下面是客户端提供的真实本机工具。需要读取、列出、修改文件或执行本机操作时，必须调用工具，不要声称没有权限，也不要编造文件内容。",
    "规则：",
    "1. 需要工具时，只输出一个 JSON 对象，不要输出其它文字：{\"tool\":\"工具名\",\"arguments\":{参数}}。",
    "2. 工具名和参数名必须与下面 schema 完全一致；不确定时不要编造。",
    "3. 客户端会执行工具并把结果回传；收到结果后继续下一步，任务完成时用普通文本总结。",
    "4. 普通问答不需要工具时，直接用普通文本回答。"
  ].join("\n")
  const omitted = Math.max(0, index.size - names.length)
  const marker = omitted ? `\n（其余 ${omitted} 个工具未列出）` : ""
  const lines = toolLines(names, index, Math.max(0, maxChars - head.length - marker.length - 24))
  const omittedAfterLines = Math.max(0, index.size - lines.length)
  const finalMarker = omittedAfterLines ? `\n（其余 ${omittedAfterLines} 个工具未列出）` : ""
  return `${head}\n\n可用工具：\n${lines.length ? lines.join("\n") : "（本次没有可用工具）"}${finalMarker}`
}

export function bridgeMessages(messages, tools) {
  const list = Array.isArray(messages) ? messages : []
  if (!Array.isArray(tools) || tools.length === 0) return list
  return [...list, { role: "system", content: bridgeSystemSection(tools) }]
}

function balancedJsonObject(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === "\\") escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === "{") depth += 1
    else if (char === "}") {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return ""
}

function normalizedAction(value, index) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const rawName = value.tool ?? value.name
  const rawArgs = value.arguments ?? value.args
  const name = String(rawName ?? "").trim()
  if (!name || !index.has(name)) return null
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {}
  const properties = index.get(name).properties
  const mapped = {}
  for (const [key, arg] of Object.entries(args)) {
    if (properties.includes(key)) {
      mapped[key] = arg
      continue
    }
    const keyGroups = [
      ["path", "file_path", "filepath", "filename", "target"],
      ["directory", "folder", "location", "path", "file_path"],
      ["command", "cmd", "shell", "script", "execute"],
      ["content", "text", "data", "body", "value", "new_content"],
      ["query", "search", "pattern", "keyword"]
    ]
    const group = keyGroups.find((names) => names.includes(key))
    const target = group ? properties.find((property) => group.includes(property)) : null
    if (target && !(target in mapped)) mapped[target] = arg
    else mapped[key] = arg
  }
  return { tool: name, arguments: mapped }
}

export function parseToolAction(text, tools) {
  const index = toolIndex(tools)
  if (index.size === 0) return null
  const source = String(text ?? "")
  const candidates = []
  const trimmed = source.trim()
  if (trimmed) candidates.push(trimmed)
  for (const match of source.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)) {
    const fenced = match[1]?.trim()
    if (fenced) candidates.push(fenced)
  }
  let position = 0
  while (candidates.length < 40) {
    const start = source.indexOf("{", position)
    if (start < 0) break
    const object = balancedJsonObject(source, start)
    if (object) {
      candidates.push(object)
      position = start + object.length
    } else position = start + 1
  }
  for (const candidate of candidates) {
    try {
      const action = normalizedAction(JSON.parse(candidate), index)
      if (action) return action
    } catch {}
  }
  return null
}

function toolCallsFrom(actions) {
  return actions.map((action, callIndex) => ({
    id: `call_vibex_${Date.now().toString(36)}_${callIndex}`,
    type: "function",
    function: {
      name: action.tool,
      arguments: JSON.stringify(action.arguments ?? {})
    }
  }))
}

export function toolCallJsonResponse({ model, actions, usage, id }) {
  const calls = toolCallsFrom(actions)
  return new Response(JSON.stringify({
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{
      index: 0,
      message: { role: "assistant", content: null, tool_calls: calls },
      finish_reason: "tool_calls"
    }],
    ...(usage ? { usage } : {})
  }), { status: 200, headers: { "content-type": "application/json" } })
}

export function toolCallSseResponse({ model, actions, usage, id }) {
  const encoder = new TextEncoder()
  const created = Math.floor(Date.now() / 1000)
  const calls = toolCallsFrom(actions)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }]
      })}\n\n`))
      for (const [callIndex, call] of calls.entries()) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { tool_calls: [{ index: callIndex, id: call.id, type: call.type, function: { name: call.function.name, arguments: "" } }] }, finish_reason: null }]
        })}\n\n`))
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          id,
          object: "chat.completion.chunk",
          created,
          model,
          choices: [{ index: 0, delta: { tool_calls: [{ index: callIndex, function: { arguments: call.function.arguments } }] }, finish_reason: null }]
        })}\n\n`))
      }
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({
        id,
        object: "chat.completion.chunk",
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        ...(usage ? { usage } : {})
      })}\n\n`))
      controller.enqueue(encoder.encode("data: [DONE]\n\n"))
      controller.close()
    }
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" }
  })
}
