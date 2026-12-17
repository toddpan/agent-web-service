// test/unit/system-status.test.mjs — /system/status 契约 3.6 字段单测（pi 版）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

test('workspacesCount 为 number 且随登记增长（数据目录自身不算工作区）', async () => {
  const h = await startHarness()
  // 工作区须在数据目录之外（deriveWorkspaces 过滤数据目录子树）
  const proj = await mkdtemp(path.join(tmpdir(), 'pi-ws-unit-proj-'))
  try {
    const base = await h.call('GET', '/system/status')
    assert.equal(base.status, 200)
    assert.equal(typeof base.json.data.workspacesCount, 'number')
    const count0 = base.json.data.workspacesCount

    const reg = await h.call('POST', '/workspaces', { body: { path: proj } })
    assert.ok([200, 201].includes(reg.status))
    const after = await h.call('GET', '/system/status')
    assert.equal(after.json.data.workspacesCount, count0 + 1)
  } finally {
    await h.close()
    await rm(proj, { recursive: true, force: true })
  }
})

test('providers 为 string[]（来自模型目录去重）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/system/status')
    assert.ok(Array.isArray(res.json.data.providers))
    assert.deepEqual(res.json.data.providers, ['fake-provider'])
  } finally { await h.close() }
})

test('providers 目录失败时降级为 []（status 永不 5xx）', async () => {
  const h = await startHarness()
  try {
    h.engine.modelCatalog = async () => { throw new Error('catalog unavailable') }
    const res = await h.call('GET', '/system/status')
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.data.providers, [])
  } finally { await h.close() }
})

test('capabilities 家族扩展位形状（3.6）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/system/status')
    const caps = res.json.data.capabilities
    assert.deepEqual(caps, {
      sessionSystemPrompt: false, // FakeEngine 缺省关掉原生注入面（真实 pi 引擎为 true）
      teamMode: false,
      onenatRelay: true, // 中继已接线：夹具注入 FakeOnenatRelay / 生产构造真实 OnenatRelay
      modelConfig: { inspect: true, native: false, node: false },
    })
  } finally { await h.close() }
})
