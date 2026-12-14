// 缓存回归：json-cache 挂 globalThis 跨模块实例共享。全部离线。
import { strict as assert } from "node:assert"
import { mkdtempSync, statSync, writeFileSync, rmSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { readJsonCached, invalidateJsonCache } from "../src/json-cache.mjs"

test("json-cache 挂 globalThis：两个模块实例共享同一份读缓存（invalidate 互通）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vibex-jsoncache-"))
  const file = join(dir, "data.json")
  const fixedTime = 1_700_000_000
  try {
    writeFileSync(file, '{"v":1}')
    utimesSync(file, fixedTime, fixedTime)
    const a = readJsonCached(file)
    assert.deepEqual(a, { v: 1 })
    assert.ok(globalThis.__magpieVibexJsonCache instanceof Map, "json-cache 必须挂 globalThis")
    // 1.3.2 说明：命中判定已加 ctimeMs/ino 并把 TTL 收到 2s，但「同一毫秒内的等长覆盖」在
    // 任何 stat-only 方案下都发现不了（NTFS 的 mtime/ctime 粒度就是 1ms）。这里不再断言那个
    // 不可能保证的行为，只验证本条测试真正要验的东西：两个模块实例共用同一张表。
    const dup = await import("../src/json-cache.mjs?dup=json-cache-test")
    // 改内容但保持 size+mtime 不变（同毫秒等长覆盖），只为下面 invalidate 后能验证「确实重读了盘」
    writeFileSync(file, '{"v":2}')
    utimesSync(file, fixedTime, fixedTime)
    // 共享性用「手动塞一条与磁盘不符的缓存条目」直接验证：能读到它即证明两个实例用同一张表
    const stat = statSync(file)
    globalThis.__magpieVibexJsonCache.set(file, {
      data: { shared: true },
      found: true,
      at: Date.now(),
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ctimeMs: stat.ctimeMs,
      ino: stat.ino
    })
    assert.deepEqual(dup.readJsonCached(file), { shared: true }, "第二实例应命中第一实例写入的共享缓存")
    dup.invalidateJsonCache(file)
    assert.deepEqual(readJsonCached(file), { v: 2 }, "第二实例 invalidate 后第一实例必须重读")
    invalidateJsonCache(file)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})