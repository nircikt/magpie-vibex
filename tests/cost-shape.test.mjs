import test from "node:test"
import assert from "node:assert/strict"
import { modelEntries } from "../src/models.mjs"

// 陷阱 #128 回归锁：上游 pricing.input/output 是 {amount,unit} 对象时，
// cost.input/output 必须归一成 number——对象直传会让宿主 Go 侧整份插件配置
// 解析失败（Cost.models.cost.input of type float64），波及所有插件的 login。
test("cost 形状：pricing 为 {amount,unit} 对象时 cost.input/output 必须是 number", () => {
  const entries = modelEntries({
    models: [{
      id: "qwen/test-model",
      name: "Test",
      context: 131072,
      pricing: { input: { amount: 0.0008, unit: "CNY/1K" }, output: { amount: 0.002, unit: "CNY/1K" } }
    }]
  })
  const cost = entries["qwen/test-model"].cost
  assert.equal(typeof cost.input, "number")
  assert.equal(typeof cost.output, "number")
  assert.equal(cost.input, 0.0008)
  assert.equal(cost.output, 0.002)
})

test("cost 形状：pricing 为纯数字时原样保留；无 pricing 不输出 cost", () => {
  const entries = modelEntries({
    models: [
      { id: "a/num", name: "A", pricing: { input: 0.5, output: 1.5 } },
      { id: "b/none", name: "B", pricing: null }
    ]
  })
  assert.equal(entries["a/num"].cost.input, 0.5)
  assert.equal(entries["a/num"].cost.output, 1.5)
  assert.equal("cost" in entries["b/none"], false)
})

// 1.3.18：本测试旧版断言畸形 pricing 仍产出有限 cost（实为锁住了 `Number(...) || 0` 编造 0 的缺陷）。
// 契约6：未报/畸形数值一律省略不编造——两侧都不可解析时整个 cost 省略；
// 陷阱 #128 的宿主守卫仍成立：cost 只可能是有限 number 或不存在，绝不出现对象/NaN。
test("cost 形状：pricing 字段缺失/畸形 → 省略 cost（不编造 0，不产生 NaN/对象）", () => {
  const entries = modelEntries({
    models: [{ id: "c/weird", name: "C", pricing: { input: {}, output: "abc" } }]
  })
  assert.equal("cost" in entries["c/weird"], false)
  // 单侧畸形只省略该侧，另一侧真实值照报
  const half = modelEntries({
    models: [{ id: "c/half", name: "C", pricing: { input: { amount: 0.002 }, output: "abc" } }]
  })
  assert.deepEqual(half["c/half"].cost, { input: 0.002 })
})