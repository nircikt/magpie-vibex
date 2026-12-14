import { createVibexPlugin } from "./src/plugin.mjs"

// 只导出一个工厂：多导出会被 magpie 当成第二个插件，导致同 id 互相覆盖。
export const VibexPlugin = async (input, options) =>
  createVibexPlugin(
    // 宿主把会话工作目录放在 input.directory；透传下去，usage/auth 读写的会话缓存
    // 才不会落到 process.cwd()（插件目录）。
    { ...(options ?? {}), directory: options?.directory ?? input?.directory },
    options?.fetch ?? input?.fetch
  )
