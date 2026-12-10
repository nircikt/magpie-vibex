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

test("cost 形状：pricing 字段缺失/畸形不产生 NaN", () => {
  const entries = modelEntries({
    models: [{ id: "c/weird", name: "C", pricing: { input: {}, output: "abc" } }]
  })
  const cost = entries["c/weird"].cost
  assert.equal(Number.isFinite(cost.input), true)
  assert.equal(Number.isFinite(cost.output), true)
})