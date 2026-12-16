// test/unit/team-mode.test.mjs — teamMode 能力位接线单测（契约 3.2）
// ZCode 无 agentTeams/团队协作会话开关：恒 supported:false，路由必须存在且形状稳定。
import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

async function createSession(h, extra = {}) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, ...extra } })
  assert.equal(res.status, 201)
  return res.json.data
}

test('GET /models 的 data.teamModeSupported 恒为 false（3.2）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/models')
    assert.equal(res.status, 200)
    assert.equal(res.json.data.teamModeSupported, false)
  } finally { await h.close() }
})

test('GET /sessions/:id 恒带 teamMode {supported:false}（未提供入参也出现）', async () => {
  const h = await startHarness()
  try {
    const { sessionId } = await createSession(h)
    const res = await h.call('GET', `/sessions/${sessionId}`)
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.data.teamMode, { supported: false })
  } finally { await h.close() }
})

test('PUT /sessions/:id teamMode:true → {supported:false, applied:false, reason:host-not-supported}', async () => {
  const h = await startHarness()
  try {
    const { sessionId } = await createSession(h)
    const res = await h.call('PUT', `/sessions/${sessionId}`, { body: { teamMode: true } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.data.teamMode, { supported: false, applied: false, reason: 'host-not-supported' })
  } finally { await h.close() }
})

test('POST /sessions 提供 teamMode 时回 {supported:false}；未提供时不出现该字段', async () => {
  const h = await startHarness()
  try {
    const withTm = await createSession(h, { teamMode: true })
    assert.deepEqual(withTm.teamMode, { supported: false })
    const without = await createSession(h)
    assert.equal(without.teamMode, undefined)
  } finally { await h.close() }
})

test('/system/status capabilities.teamMode 恒 false', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/system/status')
    assert.equal(res.json.data.capabilities.teamMode, false)
  } finally { await h.close() }
})
