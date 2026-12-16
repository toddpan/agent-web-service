// /model-config 管理员面：形状与错误码对齐 dsh-web-service@0.10.4
import assert from 'node:assert/strict'
import test from 'node:test'
import { RouterStub, sendJson } from './router-stub.mjs'
import { createModelConfigService, modelConfigInstanceId } from '../src/routes/model-config.mjs'

const snapshot = () => ({
  nodeDefault: { provider: 'openai', model: 'gpt-5.1', reasoningEffort: 'high' },
  models: [
    { provider: 'openai', id: 'gpt-5.1', name: 'GPT 5.1' },
    { provider: 'openai', id: 'gpt-5.1-codex', name: 'GPT 5.1 Codex' },
    { provider: 'anthropic', id: 'claude-x' },
    { provider: 'anthropic', id: 'claude-x' }, // 去重
  ],
  routableProviders: ['openai', 'route-only'],
})

function build({ runtime = 'codex', inspect = snapshot, rejectAdmin = async () => false } = {}) {
  const service = createModelConfigService({ runtime, rejectAdmin, inspect, sendJson })
  const router = new RouterStub()
  service.registerRoutes(router)
  return { service, router }
}

test('registers all 9 model-config routes (all auth:admin — 管理面不走数据面 Key)', () => {
  const { router } = build()
  assert.equal(router.routes.length, 9)
  for (const r of router.routes) assert.equal(r.auth, 'admin', `${r.method} ${r.pattern.source} must be auth:admin`)
  const table = router.routes.map(r => `${r.method} ${r.pattern.source.replace(/\\(?:\/)/g, '/').replace(/\^|\\$|\$/g, '')}`)
  for (const expected of [
    'GET /model-config/inspect', 'GET /model-config/native/inspect',
    'POST /model-config/preview', 'POST /model-config/apply', 'POST /model-config/rollback',
    'GET /model-config/node/inspect', 'POST /model-config/node/preview', 'POST /model-config/node/apply', 'POST /model-config/node/rollback',
  ]) {
    assert.ok(table.some(x => x.startsWith(expected)), `missing ${expected}`)
  }
})

test('GET /model-config/inspect: 完整形状（version/runtime/instanceId/capabilities/nodeDefault/models/activation）', async () => {
  const { router } = build()
  const r = await router.request('GET', '/model-config/inspect')
  assert.equal(r.status, 200)
  assert.equal(r.payload.ok, true)
  const d = r.payload.data
  assert.deepEqual(d, {
    version: 1,
    runtime: 'codex',
    instanceId: modelConfigInstanceId,
    supported: true,
    source: 'node-manager',
    capabilities: { inspect: true, preview: false, apply: false, rollback: false, providers: false, secrets: false, routing: false, conditionalWrite: 'none' },
    nodeDefault: { provider: 'openai', model: 'gpt-5.1', reasoningEffort: 'high' },
    models: [
      { provider: 'openai', id: 'gpt-5.1', name: 'GPT 5.1', isDefault: true },
      { provider: 'openai', id: 'gpt-5.1-codex', name: 'GPT 5.1 Codex', isDefault: false },
      { provider: 'anthropic', id: 'claude-x', name: 'claude-x', isDefault: false },
      { provider: 'route-only', id: 'route-only', name: 'route-only', isDefault: false, routeOnly: true },
    ],
    activation: 'future-sessions',
  })
  // runtime=自身 也放行
  assert.equal((await router.request('GET', '/model-config/inspect', { query: { runtime: 'codex' } })).status, 200)
})

test('GET /model-config/inspect: runtime 不符 → 501 NOT_SUPPORTED', async () => {
  const { router } = build()
  const r = await router.request('GET', '/model-config/inspect', { query: { runtime: 'dsh' } })
  assert.equal(r.status, 501)
  assert.deepEqual(r.payload, { ok: false, error: 'Model configuration inspection is not supported for this runtime or host', code: 'NOT_SUPPORTED', timestamp: r.payload.timestamp })
})

test('GET /model-config/inspect: 目录失败/非法 → 503（绝不回显上游异常）', async () => {
  const failed = build({ inspect: () => ({ models: [], failures: [new Error('Authorization: Bearer secret')] }) })
  let r = await failed.router.request('GET', '/model-config/inspect')
  assert.equal(r.status, 503)
  assert.equal(r.payload.code, 'MODEL_CATALOG_UNAVAILABLE')
  assert.ok(!JSON.stringify(r.payload).includes('secret'))

  const broken = build({ inspect: () => { throw new Error('token=abc') } })
  r = await broken.router.request('GET', '/model-config/inspect')
  assert.equal(r.status, 503)
  assert.equal(r.payload.code, 'MODEL_CONFIG_UNAVAILABLE')
  assert.ok(!JSON.stringify(r.payload).includes('token'))

  // 非法模型条目（provider 不是有界文本）
  const invalid = build({ inspect: () => ({ models: [{ provider: {}, id: 'x' }] }) })
  r = await invalid.router.request('GET', '/model-config/inspect')
  assert.equal(r.status, 501)
  assert.equal(r.payload.code, 'NOT_SUPPORTED')

  // nodeDefault 非法
  const badDefault = build({ inspect: () => ({ nodeDefault: { provider: 'a', model: 42 }, models: [] }) })
  r = await badDefault.router.request('GET', '/model-config/inspect')
  assert.equal(r.status, 501)
})

test('GET /model-config/inspect: 无默认模型时省略 nodeDefault', async () => {
  const { router } = build({ inspect: () => ({ models: [{ provider: 'p', id: 'm' }] }) })
  const r = await router.request('GET', '/model-config/inspect')
  assert.equal('nodeDefault' in r.payload.data, false)
})

test('管理面鉴权：rejectAdmin 终结请求时所有路由直接返回', async () => {
  let calls = 0
  const { router } = build({ rejectAdmin: async (req, res) => { calls++; sendJson(res, 403, { ok: false, code: 'FORBIDDEN_REMOTE', error: 'remote' }); return true } })
  for (const [m, p] of [['GET', '/model-config/inspect'], ['GET', '/model-config/native/inspect'], ['POST', '/model-config/preview'], ['POST', '/model-config/apply'], ['POST', '/model-config/rollback'], ['GET', '/model-config/node/inspect'], ['POST', '/model-config/node/preview'], ['POST', '/model-config/node/apply'], ['POST', '/model-config/node/rollback']]) {
    const r = await router.request(m, p, { body: {} })
    assert.equal(r.status, 403, `${m} ${p}`)
    assert.equal(r.payload.code, 'FORBIDDEN_REMOTE')
  }
  assert.equal(calls, 9)
})

test('native 面恒 501 NOT_SUPPORTED「Native model configuration request was refused」', async () => {
  const { router } = build()
  const r1 = await router.request('GET', '/model-config/native/inspect')
  assert.equal(r1.status, 501)
  assert.deepEqual(r1.payload, { ok: false, code: 'NOT_SUPPORTED', error: 'Native model configuration request was refused', timestamp: r1.payload.timestamp })
  for (const action of ['preview', 'apply', 'rollback']) {
    // 无论 body 的 runtime 是什么（包括自称 dsh），CLI 型宿主都没有原生 settings 写面
    for (const body of [{}, { runtime: 'codex', target: { kind: 'default' } }, { runtime: 'dsh' }]) {
      const r = await router.request('POST', `/model-config/${action}`, { body })
      assert.equal(r.status, 501, `${action} ${JSON.stringify(body)}`)
      assert.equal(r.payload.code, 'NOT_SUPPORTED')
      assert.equal(r.payload.error, 'Native model configuration request was refused')
    }
  }
})

test('node 面恒 503 MODEL_NODE_NOT_INSTALLED（与 dsh 未装节点代理同形）', async () => {
  const { router } = build()
  const r = await router.request('GET', '/model-config/node/inspect')
  assert.deepEqual(r.payload, {
    ok: false, code: 'MODEL_NODE_NOT_INSTALLED',
    error: 'This node has no model node bridge; install the node agent skill first', timestamp: r.payload.timestamp,
  })
  assert.equal(r.status, 503)
  for (const action of ['preview', 'apply', 'rollback']) {
    const x = await router.request('POST', `/model-config/node/${action}`, { body: { expectedRevision: 'r' } })
    assert.equal(x.status, 503)
    assert.equal(x.payload.code, 'MODEL_NODE_NOT_INSTALLED')
  }
})

test('构造参数校验', () => {
  assert.throws(() => createModelConfigService({ rejectAdmin() {}, inspect() {}, sendJson }), /requires runtime/)
  assert.throws(() => createModelConfigService({ runtime: 'x', inspect() {}, sendJson }), /requires rejectAdmin/)
  assert.throws(() => createModelConfigService({ runtime: 'x', rejectAdmin() {}, sendJson }), /requires inspect/)
  assert.throws(() => createModelConfigService({ runtime: 'x', rejectAdmin() {}, inspect() {} }), /requires sendJson/)
})
