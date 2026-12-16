// openapi.test.mjs — 共享路由的 OpenAPI 声明片段：与路由代码同源、覆盖全部路由、响应码如实
import assert from 'node:assert/strict'
import test from 'node:test'
import { modelConfigPaths, sessionSystemPromptPaths, SHARED_ROUTE_OPERATIONS } from '../src/routes/openapi.mjs'
import { NATIVE_REFUSED_ERROR, NODE_NOT_INSTALLED, RUNTIME_MISMATCH_ERROR } from '../src/routes/model-config.mjs'

const ok = (desc = 'ok', schema) => ({ description: desc, content: { 'application/json': { schema: schema || { type: 'object' } } } })
const err = desc => ({ description: desc, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } })
const body = schema => ({ required: true, content: { 'application/json': { schema } } })
const obj = (props, required) => ({ type: 'object', properties: props || {}, ...(required ? { required } : {}) })
const bearer = [{ bearerAuth: [] }]
const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } }

function ops(paths) {
  const out = []
  for (const [p, methods] of Object.entries(paths)) {
    for (const m of Object.keys(methods)) out.push(`${m.toUpperCase()} ${p}`)
  }
  return out.sort()
}

test('modelConfigPaths + sessionSystemPromptPaths：恰好覆盖 9 + 2 条共享路由', () => {
  const mc = modelConfigPaths({ ok, err, body, obj, security: bearer })
  const sp = sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam })
  assert.equal(Object.keys(mc).length, 9)
  assert.deepEqual([...ops(mc), ...ops(sp)].sort(), [...SHARED_ROUTE_OPERATIONS].sort())
})

test('model-config 响应码与 model-config.mjs 的真实行为一致，错误文案取自同源常量', () => {
  const mc = modelConfigPaths({ ok, err, body, obj, security: bearer })
  const codes = (p, m) => Object.keys(mc[p][m].responses).sort()
  assert.deepEqual(codes('/model-config/inspect', 'get'), ['200', '501', '503'])
  assert.match(mc['/model-config/inspect'].get.responses[501].description, new RegExp(RUNTIME_MISMATCH_ERROR.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  for (const [m, p] of [['get', '/model-config/native/inspect'], ['post', '/model-config/preview'], ['post', '/model-config/apply'], ['post', '/model-config/rollback']]) {
    assert.deepEqual(codes(p, m), ['501'], `${m.toUpperCase()} ${p}`)
    assert.equal(mc[p][m].responses[501].description, NATIVE_REFUSED_ERROR)
    assert.equal('requestBody' in mc[p][m], m === 'post')
  }
  for (const [m, p] of [['get', '/model-config/node/inspect'], ['post', '/model-config/node/preview'], ['post', '/model-config/node/apply'], ['post', '/model-config/node/rollback']]) {
    assert.deepEqual(codes(p, m), ['503'], `${m.toUpperCase()} ${p}`)
    assert.equal(mc[p][m].responses[503].description, NODE_NOT_INSTALLED.error)
  }
  // inspect 的 ?runtime= 查询参数
  assert.deepEqual(mc['/model-config/inspect'].get.parameters, [{ name: 'runtime', in: 'query', required: false, schema: { type: 'string' } }])
})

test('system-prompt 响应码与 system-prompt.mjs 一致：GET 仅 200（与 dsh 一致不校验会话），PUT 200/400/500', () => {
  const sp = sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam })
  const item = sp['/sessions/{id}/system-prompt']
  assert.deepEqual(Object.keys(item.get.responses), ['200'])
  assert.deepEqual(Object.keys(item.put.responses).sort(), ['200', '400', '500'])
  assert.deepEqual(item.get.parameters, [idParam])
  assert.deepEqual(item.put.parameters, [idParam])
  assert.deepEqual(item.put.requestBody.content['application/json'].schema.properties.systemPrompt.type, 'string')
  assert.ok(item.put.requestBody.content['application/json'].schema.properties.appendSystemPrompt)
})

test('缺辅助函数直接抛错；未传 idParam/security 则不声明对应字段', () => {
  assert.throws(() => modelConfigPaths({ ok, err, body }), /缺少辅助函数 obj/)
  assert.throws(() => sessionSystemPromptPaths({}), /缺少辅助函数 ok/)
  const bare = sessionSystemPromptPaths({ ok, err, body, obj })
  assert.equal('parameters' in bare['/sessions/{id}/system-prompt'].get, false)
  assert.equal('security' in bare['/sessions/{id}/system-prompt'].get, false)
})
