// 第十八轮（1.3.18）回归：模型目录 rate/cost 的 fail-closed 数值守卫。
// 缺陷 A：toModelEntry 的 discountRate 旧版只挡 null/""，Number([])/Number(false)/Number(" ")
//         强转 0 → 畸形倍率被画成「0× 免费」；Number([0.5])=0.5 把畸形数组当有效倍率。
// 缺陷 B：modelEntries 的 cost 旧版 `Number(...) || 0`——pricing 存在但缺/畸形 input/output
//         金额时编造 cost:{input:0,output:0}，宿主把「未报单价」读成「免费」（契约6）。
// 修法：两处统一走 auth.bizCodeOf（只认有限数字/非空白数字串，其余 NaN）；cost 逐侧省略。
import { test } from "node:test"
import assert from "node:assert/strict"
import { toModelEntry } from "../src/llm.mjs"
import { modelEntries } from "../src/models.mjs"

const entry = (pricing, extra = {}) =>
  toModelEntry({ id: "x/test", context_length: 8192, capabilities: {}, pricing, ...extra }, "cn")
const costOf = (e) => modelEntries({ models: [e], region: "cn" })["x/test"].cost

// ---- A：rate 畸形一律省略（修前 []/false/" " → 0，[0.5] → 0.5）----
for (const bad of [[], false, " ", {}, [0.5], null, "", undefined, NaN, Infinity, "abc"]) {
  test(`rate 畸形 ${JSON.stringify(bad) ?? String(bad)} 省略不编造`, () => {
    const e = entry({ discountRate: bad })
    assert.equal("rate" in e, false)
  })
}
// 顶层 discountRate 兜底路径同守
test("rate 顶层 discountRate 畸形同样省略", () => {
  const e = toModelEntry({ id: "x/test", context_length: 8192, capabilities: {}, discountRate: [] }, "cn")
  assert.equal("rate" in e, false)
})
// ---- A：真实值照报（不矫枉过正）----
for (const [v, want] of [[0, 0], ["0", 0], [0.5, 0.5], ["2", 2], [1, 1]]) {
  test(`rate 真实 ${JSON.stringify(v)} 照报 ${want}`, () => {
    assert.equal(entry({ discountRate: v }).rate, want)
  })
}
test("rate pricing 优先于顶层", () => {
  const e = toModelEntry({ id: "x/test", context_length: 8192, capabilities: {}, discountRate: 9, pricing: { discountRate: 0.5 } }, "cn")
  assert.equal(e.rate, 0.5)
})

// ---- B：cost 缺额/畸形省略（修前 {input:0,output:0}）----
test("cost pricing 存在但缺 input/output 金额 → 整个省略", () => {
  assert.equal(costOf(entry({ discountRate: 0.5 })), undefined)
})
for (const bad of [[], false, " ", {}, "abc"]) {
  test(`cost 畸形金额 ${JSON.stringify(bad)} 省略`, () => {
    assert.equal(costOf(entry({ input: { amount: bad }, output: { amount: bad } })), undefined)
  })
}
test("cost pricing:null → 省略", () => {
  assert.equal(costOf(entry(null)), undefined)
})
// ---- B：真实值照报 ----
test("cost 双侧真实金额照报", () => {
  assert.deepEqual(costOf(entry({ input: { amount: 0.002 }, output: { amount: 0.006 } })), { input: 0.002, output: 0.006 })
})
test("cost 仅 input 真实 → 只报 input 侧", () => {
  assert.deepEqual(costOf(entry({ input: 0.002 })), { input: 0.002 })
})
test("cost 仅 output 真实 → 只报 output 侧", () => {
  assert.deepEqual(costOf(entry({ output: { amount: 0.006 } })), { output: 0.006 })
})
test("cost 真实 0 单价照报（0 是已报 不是未报）", () => {
  assert.deepEqual(costOf(entry({ input: { amount: 0 }, output: { amount: 0 } })), { input: 0, output: 0 })
})
test("cost 数字串金额照报", () => {
  assert.deepEqual(costOf(entry({ input: { amount: "0.002" }, output: { amount: "0.006" } })), { input: 0.002, output: 0.006 })
})