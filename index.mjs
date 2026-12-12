import { createVibexPlugin } from "./src/plugin.mjs"

// 只导出一个工厂：多导出会被 magpie 当成第二个插件，导致同 id 互相覆盖。
export const VibexPlugin = async (input, options) =>
  createVibexPlugin(
    // 1.3.19：宿主把会话工作目录放在 input.directory；旧写法只转发 options，
    // 于是工具侧 relative filePath 全部落到 process.cwd()（插件目录），
    // 上传/读本地凭据都用错目录。
    { ...(options ?? {}), directory: options?.directory ?? input?.directory },
    options?.fetch ?? input?.fetch
  )
