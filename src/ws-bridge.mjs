// VibeX 站内「AI 写代码」WebSocket 桥：吃每日免费加权额度（lite 档），不花钱。
// 协议全部来自 2026-12-10 本机实测（wss://vibex.runninghub.cn/app-ws/<app_id>/ws）：
//   init_root -> ready -> new_session -> (约1.2s 或 session_info) -> prompt
//   输出 claude_event(stream_event/content_block_delta/text_delta)，结束认 result（done 不是结束）。
// 铁律：token 绝不进日志/返回值；WebSocketImpl 可注入供测试。

import { API, WEB_ORIGIN } from "./context.mjs"
import { vibexHeaders } from "./auth.mjs"
import { describeError, num, request, str } from "./http.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const WS_BASE = `${WEB_ORIGIN.replace(/^http/u, "ws")}/app-ws`
const CWD = "/workspace/app"
const PING_INTERVAL_MS = 20_000
const SESSION_SETTLE_MS = 1_200
const FREE_QUOTA_HINT = "今日免费额度已用完，明天 0 点重置或切 pro 档"

/**
 * GET /vc/api/apps 取第一个 app，组装 init_root 需要的 meta。
 * 返回 { ok:true, meta } 或 { ok:false, error, reason? }。
 */
export async function fetchAppMeta({ token, fetchImpl, signal } = {}) {
  const result = await request({
    url: `${API}/apps`,
    headers: vibexHeaders(token),
    fetchImpl,
    signal
  })
  if (!result.ok) {
    return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  }
  const json = result.json
  const apps = Array.isArray(json?.apps)
    ? json.apps
    : Array.isArray(json?.data?.apps)
      ? json.data.apps
      : Array.isArray(json)
        ? json
        : []
  // status_cached 实测会翻转：running=容器在跑，created=刚建待部署，not_created=容器没起来（坏）。
  // 优先 running，其次 created；deleting / not_created 一律跳过——选中 not_created 会连吃 DEPLOY_ERROR。
  const usable = apps.filter(
    (entry) => entry && typeof entry === "object" && !/delet|not_created/iu.test(str(entry.status_cached || entry.status))
  )
  const app = usable.find((entry) => str(entry.status_cached || entry.status) === "running") || usable[0]
  if (apps.length > 0 && usable.length === 0) {
    // 有 app 但全没起来（not_created/deleting）：不要自动再建新的（会越建越多），交给 DEPLOY_ERROR 退避重试
    return { ok: false, error: "VibeX 项目容器都在部署中（not_created），稍后重试" }
  }
  if (!app || typeof app !== "object") {
    return { ok: false, error: "账号下没有 VibeX 项目，请先用 vibex_app_create 建一个" }
  }
  return {
    ok: true,
    meta: {
      app_id: str(app.app_id),
      name: str(app.name),
      app_type: str(app.app_type),
      image: str(app.image),
      host_ip: str(app.host_ip),
      // 服务端要的是「容器端口 -> 宿主端口」的对象映射（实测缺了/给数组都报 meta.host_ports required）
      host_ports: app.host_ports && typeof app.host_ports === "object" ? app.host_ports : {},
      created_at: str(app.created_at),
      pocketbase_url: str(app.pocketbase_url)
    }
  }
}

/**
 * PATCH /vc/api/apps/<app_id>/llm-provider 切编码模型。
 * 免费档实测 provider_id：free-qwen-3.8-flash-next / free-deepseek-v4.1-flash /
 * free-glm-5.2 / free-qwen-3.8-max / "0"（Free-Doubao2.1 Pro）。
 */
export async function switchCodingModel({ token, appId, providerId, llmTest = false, fetchImpl, signal } = {}) {
  const id = str(appId)
  if (!id) return { ok: false, error: "appId is required", reason: "input" }
  const result = await request({
    url: `${API}/apps/${encodeURIComponent(id)}/llm-provider`,
    method: "PATCH",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    // llm_test:true 会让服务端校验并激活该模型的代理路由（实测 free-qwen-3.8-max
    // 未激活时 prompt 报 VIBEX_CODING_PROXY_MODEL_UNSUPPORTED，激活一次后 false 也通）。
    body: { provider_id: str(providerId), llm_test: Boolean(llmTest) },
    fetchImpl,
    signal
  })
  if (!result.ok) {
    return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  }
  // 上游 200 也可能藏业务错误信封（code/msg），必须解 body 归一。
  const code = result.json?.code
  if (code !== undefined && code !== null && Number(code) !== 0 && Number(code) !== 200) {
    return { ok: false, error: describeError(result), reason: "http", status: result.status }
  }
  return { ok: true }
}

/**
 * 账号下没有 app 时自动建一个默认 web 项目（免费通道的载体）。
 * 实测 POST /vc/api/apps {name, app_type:"web"} 即返回完整 app（含 host_ip/host_ports）。
 */
export async function createDefaultApp({ token, fetchImpl, signal } = {}) {
  const result = await request({
    url: `${API}/apps`,
    method: "POST",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    body: { name: "magpie-vibex", app_type: "web" },
    fetchImpl,
    signal
  })
  if (!result.ok) return { ok: false, error: describeError(result), reason: result.reason, status: result.status }
  const app = result.json?.app_id ? result.json : result.json?.app || result.json?.data
  if (!app?.app_id) return { ok: false, error: "自动创建项目失败：响应里没有 app_id", reason: "meta" }
  // 建完顺手 start 容器（失败不致命：平台可能已自动拉起）
  await request({
    url: `${API}/apps/${encodeURIComponent(str(app.app_id))}/start`,
    method: "POST",
    headers: vibexHeaders(token, { "content-type": "application/json" }),
    body: {},
    fetchImpl,
    signal
  })
  return { ok: true, appId: str(app.app_id) }
}

// OpenAI 风格 content：字符串或 [{type:"text",text}] 数组，其他块（图片等）忽略。
function contentText(content) {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part && typeof part === "object" && part.type === "text") return str(part.text)
        return ""
      })
      .join("")
  }
  return ""
}

/**
 * 把 OpenAI 风格 messages 拍平成一段 prompt：
 *   system 最前（「系统要求：」前缀）→ 历史按「用户：/助手：」交替 → 最后一条 user 是本轮问题。
 */
export function flattenMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  const systems = []
  const turns = []
  for (const message of list) {
    const role = str(message?.role)
    const text = contentText(message?.content).trim()
    if (!text) continue
    if (role === "system" || role === "developer") systems.push(text)
    else if (role === "assistant") turns.push({ role: "assistant", text })
    else if (role === "user") turns.push({ role: "user", text })
    // tool / function 等角色没有可拍平的文本语义，跳过。
  }
  let lastUser = -1
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index].role === "user") {
      lastUser = index
      break
    }
  }
  const parts = []
  if (systems.length > 0) parts.push(`系统要求：\n${systems.join("\n")}`)
  const history = lastUser >= 0 ? turns.slice(0, lastUser) : turns
  if (history.length > 0) {
    parts.push(`对话历史：\n${history.map((turn) => `${turn.role === "user" ? "用户" : "助手"}：${turn.text}`).join("\n")}`)
  }
  if (lastUser >= 0) parts.push(`用户：${turns[lastUser].text}`)
  if (parts.length === 0) return ""
  // 上游是「AI 写代码」智能体：不加指令会对寒暄类问题生成超长回答/拒绝回答（实测 "hi" 142 秒）
  const STYLE = "回答风格：直接、简洁地回答用户的问题（能用一句话就不写两句）；与编程无关的问题也照常回答，不要推销建站、不要反问。"
  return `${STYLE}\n\n${parts.join("\n\n")}`
}

/**
 * 完整编码对话：可选切模型 → 连接 → init_root → ready → new_session → prompt → 收集 → result。
 * 成功 { ok:true, text, usage, sessionId, costUsd, durationMs }；
 * 失败 { ok:false, error, reason, hint? }。
 */
export async function runCodingPrompt(options = {}) {
  const deployWaitMs = num(options.deployWaitMs, 150_000)
  const deadline = Date.now() + deployWaitMs
  let first = await runOnce(options)
  // 新建 app 的容器要几分钟才部署好：这段窗口里 init_root 会被拒 DEPLOY_ERROR / WS 直接 1002。
  // 官方客户端就是不断重连等容器起来，这里退避重试直到容器就绪或超时。
  while (
    !first.ok &&
    !first.deltasEmitted &&
    Date.now() < deadline &&
    !(options.signal?.aborted) &&
    options.reuse !== false &&
    typeof options.WebSocketImpl !== "function" &&
    (first.reason === "closed" || first.reason === "network" || first.reason === "server") &&
    /DEPLOY_ERROR|code 1002/iu.test(str(first.error))
  ) {
    await sleep(num(options.deployBackoffMs, 8000))
    first = await runOnce(options)
  }
  // 连接复用被服务端掐掉（closed/network）时，整条回退到全新连接再试一次；
  // 但本轮已吐过 delta 就不能整条重跑（会把完整答案再吐一遍），如实返回失败。
  if (!first.ok && !first.deltasEmitted && (first.reason === "closed" || first.reason === "network") && options.reuse !== false && typeof options.WebSocketImpl !== "function") {
    return await runOnce({ ...options, reuse: false })
  }
  return first
}

// —— 连接池：把跑完一轮的健康 WS 留着复用，省掉 TLS+init_root+new_session 的 ~3-5 秒 ——
const POOL_TTL_MS = 4 * 60_000
const connectionPool = new Map()
const lastSwitch = new Map()
const poolKey = (token, meta) => `${str(meta?.app_id)}:${str(token).slice(-24)}`

function takePooled(token, meta) {
  const key = poolKey(token, meta)
  const entry = connectionPool.get(key)
  if (!entry) return null
  connectionPool.delete(key)
  const stale = Date.now() - entry.bornAt > POOL_TTL_MS || entry.ws?.readyState !== 1
  if (stale) {
    clearInterval(entry.pingTimer)
    try {
      if (entry.ws?.readyState !== 3) entry.ws.close()
    } catch {
      // 已断开
    }
    return null
  }
  return entry
}

async function runOnce({
  token,
  meta,
  text,
  providerId,
  signal,
  timeoutMs = 120_000,
  onDelta,
  WebSocketImpl,
  fetchImpl,
  reuse
} = {}) {
  // 测试注入假 WebSocket 时不启用连接池，保持用例确定性
  const poolable = Boolean(reuse) && typeof WebSocketImpl !== "function"
  if (!str(meta?.app_id)) return { ok: false, error: "meta.app_id is required", reason: "meta" }
  if (!str(meta?.host_ip)) return { ok: false, error: "meta.host_ip required (non-empty string)", reason: "meta" }
  const prompt = str(text)
  if (!prompt) return { ok: false, error: "prompt text is required", reason: "input" }
  if (signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }

  if (providerId) {
    // 同 app 同模型 60s 内不重复 PATCH（省一次 RTT + 一个失败面）；模型变了或过期才切。
    const switchKey = `${str(meta.app_id)}:${str(token).slice(-24)}`
    const last = lastSwitch.get(switchKey)
    if (!(last && last.providerId === providerId && Date.now() - last.at < 60_000)) {
      const switched = await switchCodingModel({ token, appId: meta.app_id, providerId, fetchImpl, signal })
      if (!switched.ok) return { ok: false, error: switched.error, reason: switched.reason || "switch" }
      lastSwitch.set(switchKey, { providerId, at: Date.now() })
    }
    if (signal?.aborted) return { ok: false, error: "已取消", reason: "aborted" }
  }

  const WS = typeof WebSocketImpl === "function" ? WebSocketImpl : globalThis.WebSocket
  if (typeof WS !== "function") {
    return { ok: false, error: "当前运行时没有 WebSocket 实现", reason: "runtime" }
  }
  const url = `${WS_BASE}/${encodeURIComponent(str(meta.app_id))}/ws`

  return await new Promise((resolve) => {
    let ws = null
    let settled = false
    let reused = null
    let sawDelta = false
    let deltaText = ""
    let assistantText = ""
    let lastAssistantText = ""
    // 回合边界：只收「本轮 message_start 之后、text 块打开期间」的 delta。
    // 实测服务端会把上一回合的整段回答作为游离 delta 重放（无 content_block_start  framing），
    // 不按块过滤就会把旧答案拼在新答案前面（「好的2」「2我是你的建站小助手…」）。
    let turnStarted = false
    let textBlockOpen = false
    let sessionRequested = false
    let promptSent = false
    let settleTimer = null
    let pingTimer = null
    let timeoutTimer = null
    // 服务端 app 级回合锁：上一轮还在跑时 prompt 会被拒（SOURCE_TURN_RUNNING / SOURCE_SESSION_ACTIVE，
    // 文案「上一轮对话仍在进行中」）。官方客户端的做法是排队等 source_turn_ready/done 再重发，这里照做。
    let busyWaiting = false
    let busyTimer = null
    let cancelling = false

    const onAbort = () => cancelOut("已取消", "aborted")

    function cleanup({ keepOpen = false } = {}) {
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      if (busyTimer) {
        clearTimeout(busyTimer)
        busyTimer = null
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer)
        timeoutTimer = null
      }
      if (!keepOpen && pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      if (signal && typeof signal.removeEventListener === "function") signal.removeEventListener("abort", onAbort)
      if (!keepOpen) {
        try {
          if (ws && ws.readyState !== 3) ws.close()
        } catch {
          // close 失败不影响结果
        }
      }
    }

    function finish(value) {
      if (settled) return
      settled = true
      // 失败结果带上「本轮是否已吐过 delta」：供外层回退判断——已吐过就不能整条重跑
      // （否则回退 attempt 会把完整答案再吐一遍，流式客户端看到重复全文）。
      if (value && !value.ok && value.deltasEmitted === undefined) value.deltasEmitted = sawDelta
      // 复用连接且本轮成功：把连接连 ping 一起放回池子，供下一轮直接发 prompt
      const keepOpen = Boolean(poolable && reused && value?.ok && ws && ws.readyState === 1)
      cleanup({ keepOpen })
      if (keepOpen) {
        connectionPool.set(poolKey(token, meta), { ws, pingTimer, bornAt: Date.now() })
      }
      resolve(value)
    }

    function send(frame) {
      try {
        if (ws && ws.readyState === 1) ws.send(JSON.stringify(frame))
      } catch {
        // 发送失败由 onerror/onclose/超时兜底
      }
    }

    function cancelOut(error, reason) {
      if (settled || cancelling) return
      cancelling = true
      send({ type: "cancel" })
      // 留 400ms 让服务端真正处理 cancel 再关连接：立刻 close 会让上一轮继续跑，
      // 下一条请求撞 app 回合锁（SOURCE_TURN_RUNNING）。
      const t = setTimeout(() => finish({ ok: false, error, reason }), 400)
      if (t.unref) t.unref()
    }

    function sendPrompt() {
      if (promptSent || settled) return
      promptSent = true
      // 兜底文本只认本轮 prompt 之后到达的 assistant 帧（busy 重发后旧值必须清掉）
      assistantText = ""
      lastAssistantText = ""
      if (settleTimer) {
        clearTimeout(settleTimer)
        settleTimer = null
      }
      send({ type: "prompt", text: prompt, permission_mode: "dontAsk" })
      // 通知上层「prompt 已被服务端接收」：llm 据此在短宽限后发 role 帧，
      // 让 magpie 探测在 ~3-5s 内 ✓（不必等慢模型 15-85s 的首个 delta），
      // 而 init/prompt 阶段的早期错误（APP_DELETING/DEPLOY_ERROR/MODEL_UNSUPPORTED）仍先于宽限到达 → 如实 ✗。
      try { options.onPromptSent?.() } catch {}
    }

    // app 级回合锁被占用：等一会儿重发 prompt（官方客户端排队重发的等价实现）
    function retryPromptSoon(delayMs) {
      if (busyTimer) clearTimeout(busyTimer)
      busyTimer = setTimeout(() => {
        busyTimer = null
        if (settled) return
        busyWaiting = false
        promptSent = false
        sendPrompt()
      }, delayMs)
      if (busyTimer.unref) busyTimer.unref()
    }

    function handleEvent(event) {
      // 历史回放阶段也可能带 claude_event，prompt 发出前一律不收，防历史混进输出。
      if (!promptSent) return
      const type = str(event?.type)
      if (type === "stream_event") {
        const inner = event.event
        if (inner?.type === "message_start") {
          turnStarted = true
          textBlockOpen = false
          deltaText = ""
          sawDelta = false
          return
        }
        if (inner?.type === "content_block_start") {
          if (turnStarted && inner.content_block?.type === "text") textBlockOpen = true
          return
        }
        if (inner?.type === "content_block_stop") {
          textBlockOpen = false
          return
        }
        if (inner?.type === "content_block_delta" && inner.delta?.type === "text_delta") {
          const chunk = str(inner.delta.text)
          if (chunk && turnStarted && textBlockOpen) {
            sawDelta = true
            deltaText += chunk
            if (typeof onDelta === "function") {
              try {
                onDelta(chunk)
              } catch {
                // 回调异常不影响收集
              }
            }
          }
        }
        return
      }
      if (type === "assistant") {
        const parts = event.message?.content
        if (Array.isArray(parts)) {
          const text = parts
            .filter((part) => part?.type === "text" && typeof part.text === "string")
            .map((part) => part.text)
            .join("")
          assistantText += text
          if (text) lastAssistantText = text
        }
        return
      }
      if (type === "result") {
        // busy 等待期间到达的 result 属于还在跑的旧回合，绝不是本轮结果——直接丢弃，
        // 否则会把旧答案当本轮返回（sawDelta=false 时兜底文本还是跨回合累计的旧值）。
        if (busyWaiting) return
        if (event.is_error) {
          const errText = str(event.result) || "编码会话返回错误"
          if (errText.includes("上一轮对话仍在进行中")) {
            busyWaiting = true
            retryPromptSoon(2_500)
            return
          }
          finish({ ok: false, error: errText, reason: "result" })
          return
        }
        finish({
          ok: true,
          text: (sawDelta ? deltaText : lastAssistantText || assistantText).trim(),
          usage: event.usage ?? null,
          sessionId: str(event.session_id),
          costUsd: num(event.total_cost_usd),
          durationMs: num(event.duration_ms)
        })
      }
    }

    function handleFrame(frame) {
      if (settled) return
      const type = str(frame?.type)
      if (type === "ready") {
        sessionRequested = true
        send({ type: "new_session" })
        settleTimer = setTimeout(sendPrompt, SESSION_SETTLE_MS)
        if (settleTimer.unref) settleTimer.unref()
        return
      }
      if (type === "session_info") {
        // 只在 new_session 之后才认 session_info，历史回放的会话信息不提前触发 prompt。
        if (sessionRequested && !promptSent) sendPrompt()
        return
      }
      if (type === "error") {
        const message = str(frame?.message, "服务端错误")
        const code = str(frame?.code)
        // app 级回合锁：上一轮还在跑。不报错，排队等空闲再重发（对齐官方客户端）。
        if (code === "SOURCE_TURN_RUNNING" || code === "SOURCE_SESSION_ACTIVE" || message.includes("上一轮对话仍在进行中")) {
          busyWaiting = true
          retryPromptSoon(2_500)
          return
        }
        const isQuota = /FREE_LLM|QUOTA|TOKEN_LIMIT|BUDGET/iu.test(message) || /FREE_LLM|QUOTA|TOKEN_LIMIT|BUDGET/iu.test(code)
        const value = { ok: false, error: code && code !== message ? `${message} (${code})` : message, reason: isQuota ? "quota" : "server" }
        if (isQuota) {
          value.hint = FREE_QUOTA_HINT
          // 把额度文案拼进 error，让网关 429 体命中 creditWords+brokeWords（failCredit 立即透传，不指数重试）
          value.error = `${value.error} · ${FREE_QUOTA_HINT}`
        }
        finish(value)
        return
      }
      if (type === "source_turn_ready" || (type === "done" && busyWaiting)) {
        // 上一轮结束、app 空闲：立即重发本轮 prompt
        if (busyWaiting && !settled) {
          busyWaiting = false
          if (busyTimer) {
            clearTimeout(busyTimer)
            busyTimer = null
          }
          promptSent = false
          sendPrompt()
        }
        return
      }
      if (type === "claude_event") {
        handleEvent(frame.event)
        return
      }
      // pong / history_start / history_user / history_end / done：忽略。done 不是本轮结束标志。
    }

    function attachHandlers() {
      ws.onmessage = (event) => {
        let frame = null
        try {
          const raw = typeof event?.data === "string" ? event.data : String(event?.data ?? "")
          frame = JSON.parse(raw)
        } catch {
          return
        }
        handleFrame(frame)
      }
      ws.onerror = (event) => {
        finish({ ok: false, error: `WebSocket 错误：${str(event?.message, "连接失败")}`, reason: "network" })
      }
      ws.onclose = (event) => {
        finish({ ok: false, error: `连接已关闭（code ${num(event?.code, 0)}）`, reason: "closed" })
      }
    }

    if (poolable) reused = takePooled(token, meta)

    try {
      if (reused) {
        // 复用模式：连接已握手、ping 在跳，直接发 prompt（回合边界由 message_start/content_block framing 保证）
        ws = reused.ws
        pingTimer = reused.pingTimer
        timeoutTimer = setTimeout(() => cancelOut("超时", "timeout"), num(timeoutMs, 120_000))
        if (timeoutTimer.unref) timeoutTimer.unref()
        if (signal) {
          if (signal.aborted) {
            cancelOut("已取消", "aborted")
            return
          }
          signal.addEventListener("abort", onAbort, { once: true })
        }
        attachHandlers()
        // 复用连接也必须 new_session：跳过会让智能体带着上一轮会话状态答非所问（实测复现）
        sessionRequested = true
        send({ type: "new_session" })
        settleTimer = setTimeout(sendPrompt, SESSION_SETTLE_MS)
        if (settleTimer.unref) settleTimer.unref()
        return
      }
      ws = new WS(url, {
        headers: {
          Cookie: `Rh-Accesstoken=${str(token)}`,
          Origin: WEB_ORIGIN
        }
      })
    } catch (error) {
      resolve({ ok: false, error: `WebSocket 连接失败：${str(error?.message, String(error))}`, reason: "network" })
      return
    }

    timeoutTimer = setTimeout(() => cancelOut("超时", "timeout"), num(timeoutMs, 120_000))
    if (timeoutTimer.unref) timeoutTimer.unref()
    pingTimer = setInterval(() => send({ type: "ping" }), PING_INTERVAL_MS)
    if (pingTimer.unref) pingTimer.unref()
    if (signal) {
      if (signal.aborted) {
        cancelOut("已取消", "aborted")
        return
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
    attachHandlers()
    ws.onopen = () => {
      send({ type: "init_root", cwd: CWD, meta })
    }
  })
}

/**
 * loader 入口：meta 缺省时先 fetchAppMeta；messages 拍平后走 runCodingPrompt。
 * 返回形状与 runCodingPrompt 一致。
 */
const META_TTL_MS = 5 * 60_000
const metaCache = new Map()

// 取 app meta；账号下没有 app 时自动建一个再取（免费通道必须有载体 app）。
async function resolveAppMeta({ token, fetchImpl, signal }) {
  let fetched = await fetchAppMeta({ token, fetchImpl, signal })
  if (!fetched.ok && str(fetched.error).includes("没有 VibeX 项目")) {
    const created = await createDefaultApp({ token, fetchImpl, signal })
    if (!created.ok) return created
    fetched = await fetchAppMeta({ token, fetchImpl, signal })
  }
  return fetched
}
export async function codingChat({
  token,
  messages,
  providerId,
  meta,
  signal,
  timeoutMs,
  onDelta,
  onPromptSent,
  WebSocketImpl,
  fetchImpl
} = {}) {
  let appMeta = meta
  if (!appMeta || !str(appMeta.app_id)) {
    const key = str(token).slice(-24)
    const hit = metaCache.get(key)
    if (hit && Date.now() - hit.at < META_TTL_MS) {
      appMeta = hit.meta
    } else {
      const fetched = await resolveAppMeta({ token, fetchImpl, signal })
      if (!fetched.ok) return { ok: false, error: fetched.error, reason: fetched.reason || "meta" }
      appMeta = fetched.meta
      metaCache.set(key, { meta: appMeta, at: Date.now() })
    }
  }
  const prompt = flattenMessages(messages)
  if (!prompt) return { ok: false, error: "messages 里没有可用的文本内容", reason: "input" }
  const key = str(token).slice(-24)
  let result = await runCodingPrompt({
    token,
    meta: appMeta,
    text: prompt,
    providerId,
    signal,
    timeoutMs,
    onDelta,
    onPromptSent,
    WebSocketImpl,
    fetchImpl
  })
  // 缓存里的 app 已被删除/正在删除（APP_DELETING / APP_NOT_FOUND）：丢缓存重取 app 再试一次。
  // 实测 2026-12-10：旧 app 被删后 metaCache 仍指向它，所有免费模型红 ✗「APP_DELETING」。
  if (!result.ok && /APP_DELETING|APP_NOT_FOUND/iu.test(str(result.error))) {
    metaCache.delete(key)
    const fresh = await resolveAppMeta({ token, fetchImpl, signal })
    if (fresh.ok && str(fresh.meta.app_id) !== str(appMeta.app_id)) {
      connectionPool.delete(poolKey(token, appMeta)) // 旧 app 的池条目作废
      appMeta = fresh.meta
      metaCache.set(key, { meta: appMeta, at: Date.now() })
      result = await runCodingPrompt({
        token,
        meta: appMeta,
        text: prompt,
        providerId,
        signal,
        timeoutMs,
        onDelta,
        WebSocketImpl,
        fetchImpl
      })
    } else if (!fresh.ok) {
      result = { ok: false, error: fresh.error, reason: fresh.reason || "meta" }
    }
  }
  // 模型代理路由没激活（VIBEX_CODING_PROXY_MODEL_UNSUPPORTED）：用 llm_test:true 激活再重试。
  // 激活是异步生效的，首次重试可能仍报 unsupported → 退避 3s 再激活+重试，最多 3 轮。
  for (let attempt = 0; attempt < 3 && !result.ok && /MODEL_UNSUPPORTED/iu.test(str(result.error)) && providerId; attempt += 1) {
    if (attempt > 0) await sleep(3000)
    const act = await switchCodingModel({ token, appId: appMeta.app_id, providerId, llmTest: true, fetchImpl, signal })
    if (!act.ok) break
    result = await runCodingPrompt({
      token,
      meta: appMeta,
      text: prompt,
      providerId,
      signal,
      timeoutMs,
      onDelta,
      onPromptSent,
      WebSocketImpl,
      fetchImpl
    })
  }
  return result
}