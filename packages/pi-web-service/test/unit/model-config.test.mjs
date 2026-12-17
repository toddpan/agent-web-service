// test/unit/model-config.test.mjs — /model-config/* 接线单测（契约 3.4，pi 接线）
// 覆盖：inspect 投影（默认模型/模型目录/isDefault）、runtime 不符 501、native 面 501、
// node 面 503、目录读取失败时的降级形状、instanceId 进程级稳定。
import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

test('GET /model-config/inspect → 完整巡检形状，默认模型标 isDefault', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/model-config/inspect')
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.version, 1)
    assert.equal(d.runtime, 'pi')
    assert.equal(d.supported, true)
    assert.equal(d.source, 'node-manager')
    assert.deepEqual(d.capabilities, {
      inspect: true, preview: false, apply: false, rollback: false,
      providers: false, secrets: false, routing: false, conditionalWrite: 'none',
    })
    assert.deepEqual(d.nodeDefault, { provider: 'fake-provider', model: 'fake-model-a', reasoningEffort: 'medium' })
    assert.ok(Array.isArray(d.models) && d.models.length >= 2)
    const first = d.models[0]
    assert.equal(first.provider, 'fake-provider')
    assert.equal(first.id, 'fake-model-a')
    assert.equal(first.name, 'Fake Model A')
    assert.equal(first.isDefault, true, '目录 default 应投影为 isDefault:true')
    assert.equal(d.models[1].isDefault, false)
    assert.equal(d.activation, 'future-sessions')
    // instanceId 进程级稳定
    const again = await h.call('GET', '/model-config/inspect')
    assert.equal(again.json.data.instanceId, d.instanceId)
    // 与 /system/status 的 capabilities.modelConfig 一致
    const status = await h.call('GET', '/system/status')
    assert.deepEqual(status.json.data.capabilities.modelConfig, { inspect: true, native: false, node: false })
  } finally { await h.close() }
})

test('?runtime= 与宿主不符 → 501 NOT_SUPPORTED + dsh 精确文案', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/model-config/inspect?runtime=claude-code')
    assert.equal(res.status, 501)
    assert.equal(res.json.code, 'NOT_SUPPORTED')
    assert.equal(res.json.error, 'Model configuration inspection is not supported for this runtime or host')
  } finally { await h.close() }
})

test('native 面恒 501、node 面恒 503（共享模块形状）', async () => {
  const h = await startHarness()
  try {
    const native = await h.call('GET', '/model-config/native/inspect')
    assert.equal(native.status, 501)
    assert.equal(native.json.error, 'Native model configuration request was refused')
    const preview = await h.call('POST', '/model-config/preview', { body: {} })
    assert.equal(preview.status, 501)
    const node = await h.call('GET', '/model-config/node/inspect')
    assert.equal(node.status, 503)
    assert.equal(node.json.code, 'MODEL_NODE_NOT_INSTALLED')
    assert.equal(node.json.error, 'This node has no model node bridge; install the node agent skill first')
    const nodeApply = await h.call('POST', '/model-config/node/apply', { body: {} })
    assert.equal(nodeApply.status, 503)
  } finally { await h.close() }
})

test('模型目录读取失败 → 503 MODEL_CONFIG_UNAVAILABLE（不回显上游异常）', async () => {
  const h = await startHarness()
  try {
    h.engine.modelCatalog = async () => { throw new Error('engine down (may contain secrets: sk-xxx)') }
    const res = await h.call('GET', '/model-config/inspect')
    assert.equal(res.status, 503)
    assert.equal(res.json.code, 'MODEL_CONFIG_UNAVAILABLE')
    assert.ok(!JSON.stringify(res.json).includes('sk-xxx'), '上游异常内容不得回显')
  } finally { await h.close() }
})
