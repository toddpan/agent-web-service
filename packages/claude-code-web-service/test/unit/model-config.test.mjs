// model-config.test.mjs — /model-config/* 管理员面单测（契约 3.4）：inspect 投影、runtime 不符 501、
// native 面 501、node 面 503，以及与 keys 管理面共用同一个 rejectAdmin。
import test from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

test('GET /model-config/inspect → 200 巡检形状（claude-code runtime，anthropic 目录投影）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/model-config/inspect')
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.version, 1)
    assert.equal(d.runtime, 'claude-code')
    assert.ok(typeof d.instanceId === 'string' && d.instanceId.length >= 8)
    assert.equal(d.supported, true)
    assert.equal(d.source, 'node-manager')
    assert.deepEqual(d.capabilities, {
      inspect: true, preview: false, apply: false, rollback: false,
      providers: false, secrets: false, routing: false, conditionalWrite: 'none',
    })
    assert.equal(d.nodeDefault.provider, 'anthropic')
    assert.equal(typeof d.nodeDefault.model, 'string')
    assert.ok(Array.isArray(d.models) && d.models.length > 0)
    for (const m of d.models) {
      assert.equal(m.provider, 'anthropic')
      assert.equal(typeof m.id, 'string')
      assert.equal(typeof m.name, 'string')
      assert.equal(typeof m.isDefault, 'boolean')
    }
    assert.ok(d.models.some(m => m.isDefault), '目录应恰有默认落点')
    assert.equal(d.models.filter(m => m.isDefault).length, 1, 'isDefault 应唯一')
    assert.equal(d.activation, 'future-sessions')
  } finally { await h.close() }
})

test('?runtime= 与自身不符 → 501 NOT_SUPPORTED + dsh 精确文案；native 面 501；node 面 503', async () => {
  const h = await startHarness()
  try {
    const mismatch = await h.call('GET', '/model-config/inspect?runtime=zcode')
    assert.equal(mismatch.status, 501)
    assert.equal(mismatch.json.code, 'NOT_SUPPORTED')
    assert.equal(mismatch.json.error, 'Model configuration inspection is not supported for this runtime or host')

    const native = await h.call('GET', '/model-config/native/inspect')
    assert.equal(native.status, 501)
    assert.equal(native.json.code, 'NOT_SUPPORTED')
    assert.equal(native.json.error, 'Native model configuration request was refused')
    for (const action of ['preview', 'apply', 'rollback']) {
      const r = await h.call('POST', `/model-config/${action}`, { body: {} })
      assert.equal(r.status, 501)
      assert.equal(r.json.code, 'NOT_SUPPORTED')
    }

    const node = await h.call('GET', '/model-config/node/inspect')
    assert.equal(node.status, 503)
    assert.equal(node.json.code, 'MODEL_NODE_NOT_INSTALLED')
    assert.equal(node.json.error, 'This node has no model node bridge; install the node agent skill first')
    for (const action of ['preview', 'apply', 'rollback']) {
      const r = await h.call('POST', `/model-config/node/${action}`, { body: {} })
      assert.equal(r.status, 503)
      assert.equal(r.json.code, 'MODEL_NODE_NOT_INSTALLED')
    }
  } finally { await h.close() }
})

test('inspect 投影跟随 cfg.defaultModel：配置默认模型出现在 nodeDefault 且 isDefault 唯一', async () => {
  const h = await startHarness({ cfg: { defaultModel: 'haiku' } })
  try {
    const res = await h.call('GET', '/model-config/inspect')
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.nodeDefault.model, 'haiku')
    const def = d.models.find(m => m.isDefault)
    assert.equal(def?.id, 'haiku', '默认落点应是配置的默认模型')
    assert.equal(d.models.filter(m => m.isDefault).length, 1)
    // 管理面一致性：keys 与 model-config 在回环下同样免管理令牌（同一个 rejectAdmin）
    const keys = await h.call('GET', '/api-keys')
    assert.equal(keys.status, 200)
  } finally { await h.close() }
})
