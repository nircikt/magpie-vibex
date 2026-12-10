# KNOWN_ISSUES — magpie-vibex 已知限制

如实记录，按影响排序。每条注明验证方式与绕行办法。

## ① 网页令牌不能调 LLM 网关

- **现象**：用 VibeX 网页令牌（Rh-Accesstoken，JWT）请求 `llm.runninghub.cn/v1/chat/completions` 返回 `APIKEY_USER_NOT_FOUND`；站点接口 `/vc/api` 同一令牌 200。
- **实测**：2026-12-10 登录态实测；插件在 loader 里对 JWT 形状凭据直接返回 401 + `vibex_web_token_is_not_api_key`，并保留登录态（`X-Magpie-Sign-In: kept`），不把账号打死。
- **绕行**：模型对话用 RunningHub 企业级-共享 API Key（https://www.runninghub.cn/user-center/api-key）。

## ② chat completions 未用真实 RH API Key 验证过

- **现状**：目录接口 `/v1/models` 实测 200，但 `/chat/completions`（流式/非流式）尚未用真实企业级-共享 API Key 跑通验证；loader 只做透传（加 Bearer、不动 body），错误由上游状态码表达。
- **影响**：对话路径的行为（错误信封、限流、计费提示）未实测，文档不宣称已验证。
- **计划**：拿到可用 API Key 后补实测并更新本文档。

## ③ 应用沙箱域名对未发布应用 404；AIGC 走 OpenAPI v2

- **现象**：应用内沙箱中转（`POST /vc/api/sandbox-token/exchange` 换 sandbox token、`/api/aigc` 系列调用）只对运行中的发布应用有效；对未发布/未运行应用沙箱域名 404。
- **插件取舍**：`vibex_generate` 不走应用内 AIGC 通道，直接走 RunningHub OpenAPI v2（`https://www.runninghub.cn/openapi/v2`，submit→query），稳定且不依赖项目状态。sandbox-token/exchange 仅封装在客户端（`vibex.mjs`），未暴露为工具。
- **绕行**：生图生视频一律用 `vibex_generate`；应用内模型调用请在 VibeX 网页或已发布应用里做。

## ④ gallery 服务端忽略过滤参数

- **现象**：`GET /vc/api/gallery` 实测传 `q/search/page/limit` 均无效，匿名一次返回全量 3765 条 / 4.7MB。
- **插件实现**：拉一次缓存 5 分钟，本地过滤/排序，输出裁剪 ≤50 条。首次调用需 90 秒超时预算，偏慢；缓存过期后再次慢一次。
- **影响**：数据最多滞后 5 分钟；无分页（全量已在本地）。

## ⑤ announcements 响应字段名未证实

- **现象**：`/vc/api/announcements/active` 与 `/announcements/surface` 匿名可访问（实测有数据），但响应 JSON 的字段名未证实（公告组件在懒加载 chunk，CONTRACT.md §8.2）。
- **插件实现**：`vibex_activities` 对字段做多候选兜底读取（`level|kind`、`link|url|cta_url`、`start_at|starts_at`、`end_at|ends_at`），读不到的省略；`body` 截断 400 字符。若站点改字段名，可能显示缺项但不会报错。

## ⑥ 新装插件的 provider 卡片要 magpie 重启才注册（宿主行为，非插件缺陷）

- **现象**：`magpie plugin add github:nircikt/magpie-vibex` 后 16 个工具立刻可用，但 `magpie providers` / `magpie provider vibex` 报 `no provider "vibex"`；`plugin off` + `plugin on`、`plugin rm` + `plugin add` 都不解决。
- **实测**：2026-12-10，重启前 `providers.json` 无 `vibex` 条目；重启后 `magpie plugin list` 出现 `vibex (VibeX, 30 models)`，`magpie provider vibex` 正常。重启前后 `plugin-auth.json` 条目 124 → 125（只多 vibex），`providers.json` pluginLeft 39 → 39，无掉号。
- **绕行**：装完插件后重启一次 magpie（**先备份 `plugin-auth.json` / `providers.json` / `plugins.json`**，遵守工作区"不许随意重启"约定，需用户同意）。

## ⑦ api 型登录无法用管道喂值（CLI 限制）

- **现象**：`"3`n<token>" | magpie plugin login vibex --no-open` 与 `<token> | magpie plugin login vibex 3` 都返回 `请粘贴 Rh-Accesstoken 的值`——CLI 的粘贴提示只读交互终端，管道里的值拿不到。
- **绕行**：在 magpie GUI 的 VibeX 卡片里点登录 → 粘贴令牌；或用「一键导入本机登录态」（浏览器需登录过 vibex.runninghub.cn，且不是自定义数据目录）。

## ⑧ 编码模型目录里有脏 id（上游数据问题）

- **现象**：`GET /vc/api/llm-providers` 返回 17 条，其中两条 `id` 是 `"0"`（Free-Doubao2.1 Pro，lite）与 `"2"`（test，custom），不是可读 slug。
- **插件实现**：原样透传（不猜测、不重命名），`vibex_code_models` 输出里可直接看到；切模型时把这两个 id 原样传给 `vibex_app_action action=llm-provider`。
