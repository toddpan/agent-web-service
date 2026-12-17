// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/questions.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/questions.check.mjs — ask_user_question 答复桥（契约 3.3）
//
// dsh 0.9.0 起 batches 全由 REST 桥持有 → source 恒为 'rest-bridge'。
// 答复错误码：409 NO_PENDING_QUESTION / 400 BAD_REQUEST / 404 NOT_FOUND；
// 成功 data: { sessionId, batchId, answered }。
const QUESTION = { id: 'q1', question: '契约测试：选择一项', header: 'Contract', options: ['a', 'b'], multiSelect: false }

export const checks = [
  {
    name: "GET /sessions/:id/questions → source:'rest-bridge' + count + batches（3.3）",
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}/questions`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.sessionId, sid, 'data.sessionId 应回显')
      t.eq(d?.source, 'rest-bridge', "data.source 应恒为 'rest-bridge'（3.3）")
      t.type(d?.count, 'number', 'data.count 应为 number')
      t.eq(d?.count, 0, '初始 count 应为 0')
      t.type(d?.batches, 'array', 'data.batches 应为 array')
    },
  },
  {
    name: '挂起批次出现 → batches[{batchId, at, questions}]；答复后消失',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      h.engine.fake.questions.set(sid, [{ batchId: 'batch-contract-1', at: Date.now(), questions: [QUESTION] }])
      const res = await h.call('GET', `/sessions/${sid}/questions`)
      t.eq(res.json?.data?.count, 1, 'count 应为 1')
      const batch = res.json?.data?.batches?.[0]
      t.type(batch?.batchId, 'string', 'batches[].batchId 应为 string')
      t.type(batch?.at, 'number', 'batches[].at 应为 number')
      t.type(batch?.questions, 'array', 'batches[].questions 应为 array')
      t.eq(batch?.questions?.[0]?.id, 'q1', 'questions[0].id 应回显')
      t.ok('multiSelect' in (batch?.questions?.[0] || {}), 'questions[].multiSelect 字段应出现')
      // 答复成功
      const ans = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'batch-contract-1', answers: [{ id: 'q1', selected: ['a'] }] } })
      t.eq(ans.status, 200, '答复应 200')
      const ad = ans.json?.data
      t.eq(ad?.sessionId, sid, 'data.sessionId 应回显')
      t.eq(ad?.batchId, 'batch-contract-1', 'data.batchId 应回显')
      t.eq(ad?.answered, 1, 'data.answered 应为答复条数')
      // 答复后批次消失
      const after = await h.call('GET', `/sessions/${sid}/questions`)
      t.eq(after.json?.data?.count, 0, '答复后 count 应为 0')
    },
  },
  {
    name: 'POST answers 无挂起 → 409 NO_PENDING_QUESTION',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [{ id: 'q1', selected: ['a'] }] } })
      t.eq(res.status, 409, '应 409')
      t.eq(res.json?.code, 'NO_PENDING_QUESTION', 'code 应为 NO_PENDING_QUESTION')
    },
  },
  {
    name: 'POST answers 空 answers → 400 BAD_REQUEST',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      h.engine.fake.questions.set(sid, [{ batchId: 'batch-contract-2', at: Date.now(), questions: [QUESTION] }])
      const res = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [] } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      h.engine.fake.questions.delete(sid)
    },
  },
  {
    name: 'POST answers 未知 batchId → 404 NOT_FOUND',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      h.engine.fake.questions.set(sid, [{ batchId: 'batch-contract-3', at: Date.now(), questions: [QUESTION] }])
      const res = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'batch-not-exist', answers: [{ id: 'q1', selected: ['a'] }] } })
      t.eq(res.status, 404, '应 404')
      t.eq(res.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
      h.engine.fake.questions.delete(sid)
    },
  },
]
