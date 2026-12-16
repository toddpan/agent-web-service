// teamMode.test.mjs — teamMode 契约 3.2 单测：claude-code 无稳定 agent teams 会话级开关 → 恒 supported:false。
import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

test('GET /models → teamModeSupported 恒 false（boolean）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/models')
    assert.equal(res.status, 200)
    assert.equal(res.json.data.teamModeSupported, false)
  } finally { await h.close() }
})

test('GET /sessions/:id → data.teamMode 恒出现 { supported:false }', async () => {
  const h = await startHarness()
  try {
    const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
    const sid = created.json.data.sessionId
    const res = await h.call('GET', `/sessions/${sid}`)
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.data.teamMode, { supported: false })
  } finally { await h.close() }
})

test('PUT /sessions/:id teamMode:true → { supported:false, applied:false, reason:host-not-supported }', async () => {
  const h = await startHarness()
  try {
    const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
    const sid = created.json.data.sessionId
    const res = await h.call('PUT', `/sessions/${sid}`, { body: { teamMode: true } })
    assert.equal(res.status, 200)
    const tm = res.json.data.teamMode
    assert.equal(tm.supported, false)
    assert.equal(tm.applied, false)
    assert.equal(tm.reason, 'host-not-supported')
  } finally { await h.close() }
})

test('POST /sessions teamMode:true → 201 data.teamMode { supported:false }（仅入参提供时出现）', async () => {
  const h = await startHarness()
  try {
    const withTm = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, teamMode: true } })
    assert.equal(withTm.status, 201)
    assert.deepEqual(withTm.json.data.teamMode, { supported: false })
    const without = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
    assert.equal(without.json.data.teamMode, undefined, '未提供 teamMode 时不应出现该字段')
  } finally { await h.close() }
})
