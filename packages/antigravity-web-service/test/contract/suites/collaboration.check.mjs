// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/collaboration.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/collaboration.check.mjs — 会话协作（goal / plan / compact，契约 2 节 degraded 语义）
//
// degraded 规则：路由必须存在；宿主无对应能力时必须返回「文档化不支持形状」——
// 501 SERVICE_UNAVAILABLE / 501 NOT_SUPPORTED，或 2xx + data.supported === false；
// 绝不能 404 Endpoint not found。400（如 GOAL_UNSUPPORTED）不属于契约认可的降级形状。
async function createSession(h, t) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
  t.eq(res.status, 201, '先建一个会话')
  return res.json?.data?.sessionId
}

/** degraded 通融：2xx 带 goal / 2xx supported:false / 501 均可；其余（400/404）记失败 */
function goalOk(t, label, res) {
  if (res.status >= 200 && res.status < 300) {
    const d = res.json?.data
    const ok = (d && 'goal' in d) || d?.supported === false
    t.ok(ok, `${label}：2xx 时 data 应含 goal 字段或 supported:false（实际 ${JSON.stringify(d)?.slice(0, 160)}）`)
    return
  }
  if (res.status === 501) {
    t.ok(['SERVICE_UNAVAILABLE', 'NOT_SUPPORTED'].includes(res.json?.code), `${label}：501 降级 code 应为 SERVICE_UNAVAILABLE|NOT_SUPPORTED（实际 ${res.json?.code}）`)
    return
  }
  t.fail(`${label}：期望 200(goal/supported:false) 或 501 降级，实际 ${res.status}（${JSON.stringify(res.json?.code)}）；契约不允许 400/404 降级`)
}

export const checks = [
  {
    name: 'GET goal → 200 data.goal 字段出现（可为 null）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('GET', `/sessions/${sid}/goal`)
      t.eq(res.status, 200, '应 200')
      t.ok(res.json?.data && 'goal' in res.json.data, 'data 应含 goal 字段（可为 null）')
    },
  },
  {
    name: 'POST goal 缺 objective → 400 INVALID_INPUT',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/goal`, { body: {} })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'INVALID_INPUT', 'code 应为 INVALID_INPUT')
    },
  },
  {
    name: 'POST goal objective → 201 goal 形状或文档化降级',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/goal`, { body: { objective: 'contract goal' } })
      goalOk(t, 'POST goal', res)
      if (res.status === 201) t.ok(res.json?.data && 'goal' in res.json.data, '201 时 data 应含 goal')
    },
  },
  {
    name: 'PUT goal 未知 action → 400 INVALID_INPUT',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('PUT', `/sessions/${sid}/goal`, { body: { action: 'definitely-bogus' } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'INVALID_INPUT', 'code 应为 INVALID_INPUT')
    },
  },
  {
    name: 'PUT goal action=pause → 200 goal 形状或文档化降级',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('PUT', `/sessions/${sid}/goal`, { body: { action: 'pause' } })
      goalOk(t, 'PUT goal pause', res)
    },
  },
  {
    name: 'GET plan → 200 {active, pending} 布尔',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('GET', `/sessions/${sid}/plan`)
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.active, 'boolean', 'data.active 应为 boolean')
      t.type(res.json?.data?.pending, 'boolean', 'data.pending 应为 boolean')
    },
  },
  {
    name: 'PUT plan {active:true} → 200 active 回显；缺 active → 400 INVALID_INPUT',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('PUT', `/sessions/${sid}/plan`, { body: { active: true } })
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.active, true, 'data.active 应回显 true')
      t.type(res.json?.data?.pending, 'boolean', 'data.pending 应为 boolean')
      const bad = await h.call('PUT', `/sessions/${sid}/plan`, { body: {} })
      t.eq(bad.status, 400, '缺 active 应 400')
      t.eq(bad.json?.code, 'INVALID_INPUT', 'code 应为 INVALID_INPUT')
    },
  },
  {
    name: 'POST compact → 200 data.compacted boolean（或 409 COMPACTION_BUSY）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/compact`)
      if (res.status === 409) {
        t.eq(res.json?.code, 'COMPACTION_BUSY', '409 时 code 应为 COMPACTION_BUSY')
        return
      }
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.compacted, 'boolean', 'data.compacted 应为 boolean')
    },
  },
]
