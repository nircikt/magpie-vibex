# CHANGELOG

## 1.0.0 — 2026-12-10

首发。

- provider：RunningHub LLM 网关（OpenAI 兼容）对话模型。CN（`llm.runninghub.cn/v1`）/ HK（`llm.runninghub.ai/v1`）双网关，`region` options 切换；目录运行时拉 `/v1/models`（成功缓存 10 分钟，失败 30 秒短缓存 + 30 条静态兜底），能力位含 vision/tools/reasoning/context/价格。
- 登录：4 条路径——一键导入本机登录态（扫 Chromium 系浏览器 Local Storage LevelDB）、打开 RunningHub SSO 登录页并轮询新令牌（2s 间隔、3 分钟预算）、粘贴 VibeX 网页令牌（自动剥离 Bearer/引号/整条 Cookie）、粘贴 RunningHub API Key（企业级-共享）。网页令牌用 `/vc/api/capabilities` 验真并解码 JWT `exp` 判过期。
- usage 额度卡片：VibeX 每日 Lite 额度（`/vc/api/me/lite-usage`）+ RunningHub 积分余额（`/uc/point/summary`），缓存 60 秒；只报厂商实报数字，不填 0。
- 工具 16 个：account、vibex_models、vibex_code_models、vibex_capabilities、vibex_apps、vibex_app_create、vibex_app_action（start/delete/llm-provider，删除需 confirm）、vibex_app_detail（含检查点）、vibex_app_source（树+文件，自动截断）、vibex_publish（策略/就绪度/slug）、vibex_gallery（全量拉取缓存 5 分钟 + 本地过滤排序）、vibex_activities、vibex_favorites、vibex_comments、vibex_stats、vibex_generate（RunningHub OpenAPI v2 submit/query）。
- 站点客户端 `/vc/api` 统一信封 `{ok, data, status, reason, error}`，auth 类失败（TOKEN_MISSION/TOKEN_INVALID/401/403/412）统一提示重登。
- 已知限制见 docs/KNOWN_ISSUES.md（网页令牌不能调 LLM 网关、announcements 响应字段名未证实等 5 条）。
