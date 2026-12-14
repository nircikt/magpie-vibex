// 1.3.3 第三轮自检修复的回归（每条对应一个真实缺陷，全部离线 stub fetch）：
//   ① flattenMessages 最后一条 user 被过滤后回退到上一轮问题
//   ② usage 契约：used 只能是百分比，raw token 走 amount/limit/unit
import { strict as assert } from "node:assert"
import test from "node:test"

import { flattenMessages } from "../src/ws-bridge.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 })}.c2lnSig01`
const json = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

test("flattenMessages：本轮 user 被注入过滤时不得回退到上一轮问题", () => {
  const prompt = flattenMessages([
    { role: "user", content: "上一轮的问题：写一个贪吃蛇" },
    { role: "assistant", content: "好的" },
    { role: "user", content: "Time sampled while preparing turn 9, step 3: 2026-12-11T17:00:00+08:00[Asia/Singapore]" }
  ])
  // 旧行为会把「上一轮的问题」当成本轮问题发给模型（答非所问且毫无提示）。
  // 它仍可出现在「对话历史」段里，但绝不能再被当成末尾的「用户：<本轮问题>」（该段前面固定有两换行）。
  assert.doesNotMatch(prompt, /\n\n用户：上一轮的问题/u)
  assert.doesNotMatch(prompt, /用户：Time sampled/u)

  // 正常情况仍然取本轮问题
  const ok = flattenMessages([
    { role: "user", content: "旧问题" },
    { role: "assistant", content: "旧答案" },
    { role: "user", content: "本轮问题" }
  ])
  assert.match(ok, /用户：本轮问题$/u)
  assert.match(ok, /对话历史：\n用户：旧问题\n助手：旧答案/u)
})

test("usage：积分窗口的单位固定 point，不把上游的池分组键 balanceUnit 当单位印出来", async () => {
  const { usageHook } = await import("../src/usage.mjs")
  const token = jwt("321")
  // 上游 /uc/point/summary 实测形状：balanceUnit/activityUnit 是「积分池分组键」（值形如 "30000"），
  // 不是单位名。旧实现把它当单位 → 卡片显示「30 30000」。
  const fetchImpl = async (url) => {
    const target = String(url)
    if (target.includes("/point/summary")) {
      return json({
        code: 0,
        data: {
          billingVersion: "NEW",
          balancePoint: 30,
          balanceUnit: "30000",
          activityUnit: "30000",
          nearestExpireTime: "2026-12-11T16:00:00.000+00:00"
        }
      })
    }
    return json({ code: 0 })
  }
  const value = await usageHook({ fetchImpl })(async () => ({ key: token, metadata: { vibexToken: token } }))
  const points = value.windows.find((item) => item.id === "vibex-points")
  assert.equal(points.balance, 30)
  assert.equal(points.unit, "point")
  assert.equal(points.display, "30 point")
  assert.equal(points.used, undefined, "预付费钱包不给 used（0 会被读成已用尽）")
  // 最近过期时间是用户真正需要的信息（48h 到期积分）；接受毫秒数字或可解析 ISO，两者宿主都认
  assert.equal(new Date(points.resetsAt).toISOString(), "2026-12-11T16:00:00.000Z")
})