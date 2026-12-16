// questions-goal-status.test.mjs — questions（契约 3.3）/ goal 降级（degraded）/ system/status（3.6）单测。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

async function createSession(h) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
  assert.equal(res.status, 201)
  return res.json.data.sessionId
}

// ---------- questions（3.3） ----------

test("GET questions → source 恒 'rest-bridge'；POST answers → answered 为答复条数（answers 形状按长度）", async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    const empty = await h.call('GET', `/sessions/${sid}/questions`)
    assert.equal(empty.json.data.source, 'rest-bridge')
    assert.equal(empty.json.data.count, 0)
    assert.deepEqual(empty.json.data.batches, [])
    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-1', at: Date.now(), questions: [{ id: 'q1' }, { id: 'q2' }] }])
    const res = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'b-unit-1', answers: [{ id: 'q1', selected: ['a'] }, { id: 'q2', selected: ['b'] }] } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.answered, 2, 'answered 应为答复条数 2')
    assert.equal(res.json.data.batchId, 'b-unit-1')
  } finally { await h.close() }
})

test('POST answers action 形状 → answered 为 1；错误码 409/400/404', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    const none = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [{ id: 'q', selected: ['a'] }] } })
    assert.equal(none.status, 409)
    assert.equal(none.json.code, 'NO_PENDING_QUESTION')
    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-2', at: Date.now(), questions: [{ id: 'q' }] }])
    const empty = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [] } })
    assert.equal(empty.status, 400)
    assert.equal(empty.json.code, 'BAD_REQUEST')
    const unknown = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'nope', answers: [{ id: 'q', selected: ['a'] }] } })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, 'NOT_FOUND')
    const okAction = await h.call('POST', `/sessions/${sid}/answers`, { body: { action: 'accept' } })
    assert.equal(okAction.status, 200)
    assert.equal(okAction.json.data.answered, 1, 'action 形状按 1 条答复计')
  } finally { await h.close() }
})

// ---------- goal 降级（degraded：501 SERVICE_UNAVAILABLE，与 dsh 宿主无 goals 服务同形） ----------

test('POST/PUT goal 有参 → 501 SERVICE_UNAVAILABLE（dsh 文案）；缺参 → 400 INVALID_INPUT', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    const post = await h.call('POST', `/sessions/${sid}/goal`, { body: { objective: 'unit goal' } })
    assert.equal(post.status, 501)
    assert.equal(post.json.code, 'SERVICE_UNAVAILABLE')
    assert.equal(post.json.error, 'goals service unavailable on this host')
    const put = await h.call('PUT', `/sessions/${sid}/goal`, { body: { action: 'pause' } })
    assert.equal(put.status, 501)
    assert.equal(put.json.code, 'SERVICE_UNAVAILABLE')
    assert.equal(put.json.error, 'goals service unavailable on this host')
    const noObjective = await h.call('POST', `/sessions/${sid}/goal`, { body: {} })
    assert.equal(noObjective.status, 400)
    assert.equal(noObjective.json.code, 'INVALID_INPUT')
    const badAction = await h.call('PUT', `/sessions/${sid}/goal`, { body: { action: 'definitely-bogus' } })
    assert.equal(badAction.status, 400)
    assert.equal(badAction.json.code, 'INVALID_INPUT')
    // GET goal 恒 200 { goal: null }
    const get = await h.call('GET', `/sessions/${sid}/goal`)
    assert.equal(get.status, 200)
    assert.equal(get.json.data.goal, null)
  } finally { await h.close() }
})

// ---------- /system/status（3.6） ----------

test('/system/status → workspacesCount number / providers 数组 / capabilities 家族扩展位', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/system/status')
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(typeof d.workspacesCount, 'number')
    assert.ok(Array.isArray(d.providers) && d.providers.every(p => typeof p === 'string'))
    assert.ok(d.providers.includes('anthropic'), 'claude 宿主 provider 恒 anthropic')
    const caps = d.capabilities
    assert.equal(typeof caps.sessionSystemPrompt, 'boolean')
    assert.equal(caps.teamMode, false)
    assert.equal(caps.onenatRelay, true)
    assert.deepEqual(caps.modelConfig, { inspect: true, native: false, node: false })
  } finally { await h.close() }
})

test('/system/status workspacesCount 随 POST /workspaces 登记 +1（数据目录本身被派生列表过滤，用独立目录登记）', async (t) => {
  const wsDir = await mkdtemp(path.join(tmpdir(), 'ccwsp-wsreg-'))
  t.after(() => rm(wsDir, { recursive: true, force: true }).catch(() => {}))
  const h = await startHarness()
  try {
    const before = (await h.call('GET', '/system/status')).json.data.workspacesCount
    const reg = await h.call('POST', '/workspaces', { body: { path: wsDir } })
    assert.ok([200, 201].includes(reg.status))
    const after = (await h.call('GET', '/system/status')).json.data.workspacesCount
    assert.equal(after, before + 1, '登记工作区后计数 +1（与 GET /workspaces 同源）')
  } finally { await h.close() }
})
