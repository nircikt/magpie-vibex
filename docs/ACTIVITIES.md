# VibeX 功能与活动速览（插件用户视角）

> 本文档是 `vibex-re/ACTIVITIES.md` 的蒸馏版（2026-12-10 调研）。**完整逆向证据见仓库 vibex-re 会话产物**（CONTRACT.md、ACTIVITIES.md 与 `vibex-re/data/gallery.json`）。

## 功能面 → 插件工具对照

| 站点功能 | 插件覆盖 | 说明 |
|---|---|---|
| 项目管理（建/删/启/切模型） | `vibex_app_create` / `vibex_app_action` / `vibex_apps` | app_type：web / mini_program / custom；删除=容器+镜像+代码+数据，需 confirm |
| 项目详情/能力/检查点 | `vibex_app_detail` / `vibex_capabilities` | 检查点可对照回滚；回滚本身未封装（`POST /apps/{id}/rollback`） |
| 源码 | `vibex_app_source` | 只读（tree/file）；写文件、上传、下载 zip 未封装 |
| 发布 | `vibex_publish` | 策略/就绪度/slug 建议+检查；执行发布（`POST /apps/{id}/publish`）未封装 |
| 灵感广场 | `vibex_gallery` | 匿名全量 3765 条，插件本地过滤排序（服务端忽略过滤参数，实测） |
| 活动/公告 | `vibex_activities` | announcements active/surface + 官方推荐位 + 标题匹配 |
| 收藏/评论 | `vibex_favorites` / `vibex_comments` | add/remove + list；评论只读 |
| 创作者数据 | `vibex_stats` | 收益（pv/激励/加价分成）+ 创作者资料；改资料/徽章未封装 |
| 图像/视频任务 | `vibex_generate` | RunningHub OpenAPI v2 submit/query |
| AI 编码对话（WS）、小程序发布链路、Agent/渠道/Skills、markup 定价、Remix、附件、内存升级 | **未封装** | 编码对话走 `/app-ws/{app_id}/ws`；其余请在 VibeX 网页操作 |

## 灵感广场枚举（n=3765，实测统计）

- **showcase_group**：None 3755 / `recommended` 10（官方推荐位）
- **gallery_category**（7 类）：other 1562、creative_design 1284、practical_tools 490、games 149、business_website 109、learning_education 104、marketing_promotion 67
- **gallery_subcategory** 前 5：video_creation 703、image_creation 364、office_productivity 277、other_tools 213、other_design 72
- **gallery_industry**（13 类）：other 1566、short_drama 443、culture_entertainment 439、design 386、ecommerce 320、games 129、advertising 107、lifestyle 92、office 80、education 75、social 66、sports 56、iot 6
- **author_badge_key**：creator 3657、worldcup_creator_2026 104、recommended_creator 4
- 站点排序枚举：recommended / hot / updated / created / title（插件 `sort` 另支持 favorite）

## 官方活动盘点（22 条，节选）

| 代表活动 | 链接 | 类型 |
|---|---|---|
| 第二期社媒创作激励活动（一等奖 9,000 元创作额度） | creator-challenge.apps.vibex.cn | 官方活动·recommended（2026-11-30） |
| 社媒创作激励活动第一期 | runninghubcncreator.apps.vibex.cn | 官方活动（2026-09-21） |
| RunningHub 吉祥物投票 | mascotvoting.apps.vibex.cn | 官方活动（2026-11-23） |
| Seedance2.5 导演台（75折） | seedance.apps.vibex.cn | 官方推荐 showcase |
| 全能MinMaxH3视频生成 | minmax-h3.apps.vibex.cn | 官方推荐 showcase |
| SCAIL2 动作迁移&角色替换 | app-06e7d7df…apps.vibex.cn | 官方推荐 showcase |
| 世界杯创作者活动 | 徽章 worldcup_creator_2026，涉及 104 个 app | 徽章活动（2026-07 前后） |
| 历史达人挑战赛 / 世界杯 VAR 挑战 / 每日大赛 | 见原表 | 社区活动 |
| 官方推荐榜单 | 灵感广场首页 | 榜单（official_recommend_score 动态） |

活动机制：排序分 = base_score + freshness_score + official_recommend_score；官方活动由 RunningHub 官方账号发布（author_id=2043535708110725121），allow_remix=false。榜单头部示例：全能生图洗图+动作迁移（1303）、商图策AI（1241）。

## 权限一览

- **匿名可访问**：`/vc/api/gallery`（全量）、announcements active/surface、LLM 网关 `/v1/models`、站点 robots/sitemap。
- **需登录**：项目 CRUD、源码、发布、收藏、评论、钱包/额度、编码模型目录、能力配置、sandbox-token。
- 需企业级-共享 API Key：LLM 网关对话、OpenAPI v2 模型任务。
