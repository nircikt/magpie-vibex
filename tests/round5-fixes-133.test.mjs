// 1.3.3 第三轮自检修复的回归（每条对应一个真实缺陷，全部离线 stub fetch）：
//   ① generate 未知 action 掉进付费 submit 分支
//   ② activities 公告 interfaces 鉴权失败被吞成 ok:true
//   ③ flattenMessages 最后一条 user 被过滤后回退到上一轮问题
//   ④ usage 契约：used 只能是百分比，raw token 走 amount/limit/unit
//   ⑤ api_key reset 失败要标 reason:"auth"，但绝不标 authRejected（重跑会作废用户刚拿到的 key）
//   ⑥ favorites 只能看前 50 条
//   ⑦ raceSignal 遇到假 signal 不能炸
import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildTools } from "../src/tools.mjs"
import { flattenMessages } from "../src/ws-bridge.mjs"
import { resetOpenapiKey } from "../src/rh-key.mjs"

const payloadOf = (claims) => Buffer.from(JSON.stringify(claims)).toString("base64url")
const HEADER = "eyJGYWtlSGVhZGVyMQ"
const jwt = (sub) => `${HEADER}.${payloadOf({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 })}.c2lnSig01`
const json = (payload, status = 200) =>
  new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } })

function webStore(sub = "733") {
  const dir = mkdtempSync(join(tmpdir(), "vibex-133-"))
  const token = jwt(sub)
  writeFileSync(
    join(dir, "plugin-auth.json"),
    JSON.stringify({ vibex: { key: token, metadata: { vibexToken: token, userId: sub } } })
  )
  return dir
}

test("generate：未知 action 直接被拒，绝不落进付费 submit 分支", async () => {
  const dir = webStore()
  const seen = []
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        seen.push(String(url))
        return json({ code: 0 })
      }
    })
    for (const action of ["qurey", "poll", "cancel", "SUBMITX"]) {
      const out = await tools.generate.execute({ action, endpoint: "rhart-image-n-pro/text-to-image", input: { prompt: "猫" } })
      assert.equal(out.ok, false, `action=${action} 必须被拒`)
      assert.match(out.error, /不支持的 action/u)
    }
    assert.equal(seen.length, 0, "未知 action 不得发出任何上游请求（更不得提交付费任务）")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("activities：公告接口 412（令牌失效）必须整条失败并带 reason:auth，不能吞成 ok:true", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async (url) => {
        const target = String(url)
        if (target.includes("/announcements/active")) return json({ code: 412, msg: "TOKEN_INVALID" }, 412)
        if (target.includes("/announcements/surface")) return json({ feed: [], banner: null })
        // gallery 给一条真实作品，确保「空广场」的既有守卫不会先一步拦住
        return json({ items: [{ app_id: "app-1", title: "作品", showcase_group: "recommended" }] })
      }
    })
    // galleryItems 缓存挂 globalThis，先清掉，避免上一条用例的缓存命中
    delete globalThis.__magpieVibexGalleryCache
    const out = await tools.activities.execute({})
    assert.equal(out.ok, false)
    assert.equal(out.reason, "auth")
  } finally {
    delete globalThis.__magpieVibexGalleryCache
    rmSync(dir, { recursive: true, force: true })
  }
})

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

test("api_key reset 失败：标 reason:auth，但不标 authRejected（自动重跑会作废刚给出的 key）", async () => {
  const out = await resetOpenapiKey(jwt("900"), {
    fetchImpl: async () => json({ code: 412, msg: "TOKEN_INVALID" }, 412)
  })
  assert.equal(out.ok, false)
  assert.equal(out.reason, "auth")
  assert.notEqual(out.authRejected, true)
})

test("favorites：limit/offset 可翻页，不再只能看到前 50 条", async () => {
  const dir = webStore()
  const items = Array.from({ length: 60 }, (_, index) => ({ app_id: `app-${index}`, title: `收藏 ${index}` }))
  try {
    const tools = buildTools({ directory: dir, fetchImpl: async () => json({ items }) })
    const first = await tools.favorites.execute({})
    assert.equal(first.total, 60)
    assert.equal(first.items.length, 50)
    assert.equal(first.hasMore, true)

    const page2 = await tools.favorites.execute({ offset: 50, limit: 20 })
    assert.equal(page2.items.length, 10)
    assert.equal(page2.items[0].id, "app-50")
    assert.equal(page2.hasMore, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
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

test("raceSignal：取消句柄没有事件接口时当不可取消处理，不抛错", async () => {
  const dir = webStore()
  try {
    const tools = buildTools({
      directory: dir,
      fetchImpl: async () => json({ items: [{ app_id: "app-1", title: "x" }] })
    })
    delete globalThis.__magpieVibexGalleryCache
    const out = await tools.gallery.execute({}, { signal: { aborted: false } })
    assert.equal(out.ok, true)
  } finally {
    delete globalThis.__magpieVibexGalleryCache
    rmSync(dir, { recursive: true, force: true })
  }
})
