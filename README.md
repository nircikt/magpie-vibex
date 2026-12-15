# magpie-vibex

VibeX（RunningHub）provider 插件：LLM 网关模型、免费编码模型、本机工具桥、浏览器登录与额度卡片。1.4.1 修复免费通道上下文与工具桥；项目、源码、发布、生图生视频等站点功能请在 VibeX 网页操作。

安装：

```powershell
magpie plugin add github:nircikt/magpie-vibex
magpie provider on vibex
```

登录方式：

- 一键导入本机浏览器里的 VibeX 登录态
- 打开 RunningHub 登录页并自动完成登录
- 粘贴 VibeX 网页令牌
- 粘贴 RunningHub API Key

模型：

- `https://llm.runninghub.cn/v1` 提供 30 个 OpenAI 兼容网关模型
- `free-*` 提供 5 个免费编码模型，使用 VibeX 每日免费额度，不需要 API Key；保留多轮上下文、工具结果和宿主本机工具调用
- `region: "hk"` 可切换到香港网关

插件会展示 VibeX 每日 Lite 额度与 RunningHub 积分余额。网页令牌和自动续期状态由插件与 Magpie 管理，API Key 只用于网关请求。

验证安装：

```powershell
magpie plugin list
magpie providers
magpie provider test vibex
magpie models
```

开发检查：`node scripts/check.mjs && node --test`

插件选项：`region`、`rhApiKey`、`timeoutMs`、`idleTimeoutMs`、`firstByteMs`。需要完整站点功能时，请直接使用 [VibeX](https://vibex.runninghub.cn/) / [RunningHub](https://www.runninghub.cn/) 网页。
