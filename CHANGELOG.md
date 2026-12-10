# CHANGELOG

## 1.0.1 — 2026-12-10

文档与实测数据更新（代码行为不变）。

- `docs/MODELS.md`：补 30 个网关对话模型全表（上下文 / 输入输出原价 / `discountRate` 折扣倍率 / 折后价 / 能力位），并写明免费口径——网关无 free 模型，免费只有站内 `lite` 档编码模型（倍率 0.01 / 0.5 / 0.5 / 1 / 2）。附「把 24 个补齐到 30 个」的 `magpie provider models vibex +…` 命令。
- `docs/KNOWN_ISSUES.md`：新增 ⑥ 新装插件 provider 卡片需重启 magpie 才注册（含重启前后 124→125 条目、pluginLeft 39→39 的无掉号实测）、⑦ api 型登录不能用管道喂值（CLI 只读交互终端）、⑧ 编码模型目录存在脏 id `"0"` / `"2"`（原样透传）。
- 本机实测：`node --test` 18/18 通过，`node scripts/check.mjs` 通过（静态模型 30 / 工具 16 / 登录方式 4）；真账号 account / activities / gallery 联调 ok，今日加权额度 111721 / 14000000（0.8%）。

## 1.0.0 — 2026-12-10

首发。

- provider：RunningHub LLM 网关（OpenAI 兼容）对话模型。CN（`llm.runninghub.cn/v1`）/ HK（`llm.runninghub.ai/v1`）双网关，`region` options 切换；目录运行时拉 `/v1/models`（成功缓存 10 分钟，失败 30 秒短缓存 + 30 条静态兜底），能力位含 vision/tools/reasoning/context/价格。
- 登录：4 条路径——一键导入本机登录态（扫 Chromium 系浏览器 Local Storage LevelDB）、打开 RunningHub SSO 登录页并轮询新令牌（2s 间隔、3 分钟预算）、粘贴 VibeX 网页令牌（自动剥离 Bearer/引号/整条 Cookie）、粘贴 RunningHub API Key（企业级-共享）。网页令牌用 `/vc/api/capabilities` 验真并解码 JWT `exp` 判过期。
- usage 额度卡片：VibeX 每日 Lite 额度（`/vc/api/me/lite-usage`）+ RunningHub 积分余额（`/uc/point/summary`），缓存 60 秒；只报厂商实报数字，不填 0。
- 工具 16 个：account、vibex_models、vibex_code_models、vibex_capabilities、vibex_apps、vibex_app_create、vibex_app_action（start/delete/llm-provider，删除需 confirm）、vibex_app_detail（含检查点）、vibex_app_source（树+文件，自动截断）、vibex_publish（策略/就绪度/slug）、vibex_gallery（全量拉取缓存 5 分钟 + 本地过滤排序）、vibex_activities、vibex_favorites、vibex_comments、vibex_stats、vibex_generate（RunningHub OpenAPI v2 submit/query）。
- 站点客户端 `/vc/api` 统一信封 `{ok, data, status, reason, error}`，auth 类失败（TOKEN_MISSION/TOKEN_INVALID/401/403/412）统一提示重登。
- 已知限制见 docs/KNOWN_ISSUES.md（网页令牌不能调 LLM 网关、announcements 响应字段名未证实等 5 条）。
