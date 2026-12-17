// test/unit/questions.test.mjs — 提问/答复桥接线单测（契约 3.3，pi extension_ui 桥）
import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

const QUESTION = { id: 'q1', question: '选一项', header: 'Unit', options: ['a', 'b'], multiSelect: false }

async function createSession(h) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
  assert.equal(res.status, 201)
  return res.json.data.sessionId
}

test('GET questions 恒带 source: rest-bridge（挂起与无挂起两种状态）', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    const empty = await h.call('GET', `/sessions/${sid}/questions`)
    assert.equal(empty.status, 200)
    assert.equal(empty.json.data.source, 'rest-bridge')
    assert.equal(empty.json.data.count, 0)
    assert.deepEqual(empty.json.data.batches, [])

    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-1', at: 123, questions: [QUESTION] }])
    const pending = await h.call('GET', `/sessions/${sid}/questions`)
    assert.equal(pending.json.data.source, 'rest-bridge')
    assert.equal(pending.json.data.count, 1)
    assert.equal(pending.json.data.batches[0].batchId, 'b-unit-1')
  } finally { await h.close() }
})

test('POST answers 的 data.answered 是答复条数（number），不再是引擎对象', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-2', at: 1, questions: [QUESTION, { id: 'q2', question: 'x', options: [], multiSelect: false }] }])
    const res = await h.call('POST', `/sessions/${sid}/answers`, {
      body: { batchId: 'b-unit-2', answers: [{ id: 'q1', selected: ['a'] }, { id: 'q2', selected: [] }] },
    })
    assert.equal(res.status, 200)
    assert.equal(typeof res.json.data.answered, 'number')
    assert.equal(res.json.data.answered, 2)
    assert.equal(res.json.data.batchId, 'b-unit-2')
  } finally { await h.close() }
})

test('action 形状答复 answered 记为 1（一次交互）', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-3', at: 1, questions: [QUESTION] }])
    const res = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'b-unit-3', action: 'accept' } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.answered, 1)
  } finally { await h.close() }
})

test('错误路径：无挂起 409 / 空 answers 400 / 未知 batchId 404', async () => {
  const h = await startHarness()
  try {
    const sid = await createSession(h)
    const none = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [{ id: 'q1', selected: ['a'] }] } })
    assert.equal(none.status, 409)
    assert.equal(none.json.code, 'NO_PENDING_QUESTION')

    h.engine.fake.questions.set(sid, [{ batchId: 'b-unit-4', at: 1, questions: [QUESTION] }])
    const empty = await h.call('POST', `/sessions/${sid}/answers`, { body: { answers: [] } })
    assert.equal(empty.status, 400)
    const unknown = await h.call('POST', `/sessions/${sid}/answers`, { body: { batchId: 'nope', answers: [{ id: 'q1', selected: ['a'] }] } })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.json.code, 'NOT_FOUND')
  } finally { await h.close() }
})
