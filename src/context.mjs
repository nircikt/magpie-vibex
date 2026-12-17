// 常量集中在这里：改站点/网关地址只改这一处。
// 所有地址都来自实测（见 README「逆向依据」），不要凭印象改。

export const PROVIDER = "vibex"
export const PROVIDER_NAME = "VibeX"
export const PROVIDER_WEBSITE = "https://vibex.runninghub.cn"
export const PROVIDER_ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMwZjE3MjYiLz48cGF0aCBkPSJNMTQgMTlsMTAgMjZoN2wxMC0yNmgtOGwtNS41IDE2LjJMMjIgMTl6IiBmaWxsPSIjNDVlMGIwIi8+PHBhdGggZD0iTTM4IDQwaDEydi01SDQweiIgZmlsbD0iI2ZmZiIgb3BhY2l0eT0iLjg1Ii8+PC9zdmc+"
export const MAX_CONCURRENCY = 2
export const PROVIDER_SDK = "@ai-sdk/openai-compatible"

// VibeX 前端：base = origin + "/vc"，接口前缀 /vc/api（实测 401 信封 {"code":403,"msg":"TOKEN_MISSION"}）
export const WEB_ORIGIN = "https://vibex.runninghub.cn"
export const VC = `${WEB_ORIGIN}/vc`
export const API = `${VC}/api`

// RunningHub 用户中心（同一个 Rh-Accesstoken，两个域名都能用；实测 200 code:0）
export const UC_HOST = "https://www.runninghub.cn"
export const UC = `${UC_HOST}/uc`

// RunningHub LLM 网关：OpenAI 兼容，模型目录公开可读，对话用个人 API Key 即可（登录后可自动创建；企业级-共享 key 也可）
export const LLM_REGIONS = {
  cn: "https://llm.runninghub.cn/v1",
  hk: "https://llm.runninghub.ai/v1"
}
export const DEFAULT_REGION = "cn"

// RunningHub OpenAPI v2（模型/AI应用/工作流，任务型：submit -> query）
export const OPENAPI = "https://www.runninghub.cn/openapi/v2"

// 快速登录入口：VibeX 未登录时前端就是跳这里（源码 Wf 常量）
export const SSO_LOGIN = "https://www.runninghub.cn/sso-login"
export const API_KEY_PAGE = "https://www.runninghub.cn/user-center/api-key"
export const VIBEX_HOME = WEB_ORIGIN

// 目录请求失败时的兜底（实测 llm.runninghub.cn/v1/models 的 30 个 id，2026-12-10）
export const FALLBACK_MODELS = [
  "qwen/qwen3.8-flash-next",
  "qwen/qwen4-35b-a3b",
  "deepseek/deepseek-v4.1-flash",
  "glm/glm-5.4",
  "glm/glm-5.3-flash",
  "deepseek/deepseek-v4-flash-vision-exp",
  "glm/glm-5.3",
  "glm/glm-5.2",
  "qwen/qwen3.8-max",
  "qwen/qwen3.7-max",
  "qwen/qwen3.8-omni-flash",
  "qwen/qwen3.7-plus",
  "deepseek/deepseek-v4-pro",
  "qwen/qwen3.6-plus",
  "moonshotai/kimi-k3.1-pro",
  "moonshotai/kimi-k3",
  "bytedance/doubao-seed-evolving",
  "bytedance/doubao-seed-2.1-pro",
  "bytedance/doubao-seed-2.1-turbo",
  "bytedance/doubao-seed-2.1-lite",
  "bytedance/doubao-seed-2.0-pro",
  "bytedance/doubao-seed-2.0-code",
  "deepseek/deepseek-v4-flash",
  "qwen/qwen3.6-flash",
  "bytedance/doubao-seed-2.0-lite",
  "bytedance/doubao-seed-character",
  "minimax/minimax-m4",
  "minimax/minimax-m3.1-flash",
  "minimax/minimax-m2.7",
  "qwen/qwen3.6-max-preview"
]

// config()/provider.models() 里没写全五类模态时，宿主会回退 models.dev 投票——必须写全。
export const TEXT_ONLY = { text: true, image: false, audio: false, video: false, pdf: false }

// 余额类错误（429 insufficient_quota 等）的统一文案：免费额度与按量计费是两条账（实测 2026-12-10）。
export const BALANCE_HINT =
  "LLM 网关/OpenAPI 按量计费，账户余额不足；每日免费百亿 Token 额度只覆盖 VibeX 站内编码模型（lite 档），不含 OpenAPI"

// 免费额度耗尽的统一文案（N5/A3）：必须同时命中网关 creditWords（余额/充值）与 brokeWords（余额不足），
// 否则 429 会被网关按 failRate 指数重试放大。「额度」「重置」都不在网关词表里，别只写它们。
export const FREE_QUOTA_HINT = "今日免费额度已用完（账户余额不足），明天 0 点重置，或切 pro 档充值继续使用"

// 免费 app-ws 通道的 prompt 硬上限（ws-bridge 实测超长会断连/报错）。
// 对外 limit.context 必须由这个字符预算反推，不能直接照抄上游网关的 1M token 目录值：
// 宿主按 limit.context 决定何时压缩，声明 1M 会让 agent 永不压缩，实际 60k 字符就撞墙。
export const FREE_PROMPT_CHAR_BUDGET = 60_000
// 保守系数：中文约 1.5 字符/token，英文约 4；取 2 保证声明值不会被实际 token 数反超。
export const FREE_CONTEXT_CHARS_PER_TOKEN = 2
export const FREE_CONTEXT_TOKENS = Math.floor(FREE_PROMPT_CHAR_BUDGET / FREE_CONTEXT_CHARS_PER_TOKEN)
