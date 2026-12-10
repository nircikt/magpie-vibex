import { createVibexPlugin } from "./src/plugin.mjs"

// 只导出一个工厂：多导出会被 magpie 当成第二个插件，导致同 id 互相覆盖。
export const VibexPlugin = async (input, options) =>
  createVibexPlugin(options ?? {}, options?.fetch ?? input?.fetch)
