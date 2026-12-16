// openapi.test.mjs — 共享 OpenAPI 声明片段：与路由代码同源、覆盖全部路由、响应码如实
import assert from 'node:assert/strict'
import test from 'node:test'
import { onenatRelayPaths, ONENAT_RELAY_OPERATIONS } from '../src/openapi.mjs'
import { ONENAT_RELAY_OPERATIONS as REEXPORTED } from '../src/index.mjs'

// 与各兄弟插件 spec 构造器同形的辅助函数（最小实现）
const ok = (desc = 'ok', schema) => ({ description: desc, content: { 'application/json': { schema: schema || { type: 'object' } } } })
const err = desc => ({ description: desc, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } })
const body = schema => ({ required: true, content: { 'application/json': { schema } } })
const obj = (props, required) => ({ type: 'object', properties: props || {}, ...(required ? { required } : {}) })
const bearer = [{ bearerAuth: [] }]

function ops(paths) {
  const out = []
  for (const [p, methods] of Object.entries(paths)) {
    for (const m of Object.keys(methods)) out.push(`${m.toUpperCase()} ${p}`)
  }
  return out.sort()
}

test('onenatRelayPaths：恰好覆盖 11 条路由，与 ONENAT_RELAY_OPERATIONS 一致，且经 index 再导出', () => {
  const paths = onenatRelayPaths({ ok, err, body, obj, security: bearer })
  assert.deepEqual(ops(paths), [...ONENAT_RELAY_OPERATIONS].sort())
  assert.equal(Object.keys(paths).length, 11)
  assert.deepEqual(REEXPORTED, ONENAT_RELAY_OPERATIONS)
})

test('onenatRelayPaths：响应码按 routes.mjs 的真实行为声明（200/400；local-token 200/403）', () => {
  const paths = onenatRelayPaths({ ok, err, body, obj, security: bearer })
  for (const [p, methods] of Object.entries(paths)) {
    for (const [m, op] of Object.entries(methods)) {
      const codes = Object.keys(op.responses).sort()
      assert.deepEqual(codes, p === '/onenat-relay/local-token' ? ['200', '403'] : ['200', '400'], `${m.toUpperCase()} ${p}`)
      assert.deepEqual(op.tags, ['onenat-relay'])
      assert.deepEqual(op.security, bearer)
      assert.ok(op.summary.length > 0)
    }
  }
  // 不再声明接线前时代的 503「中继未接线」
  assert.equal(JSON.stringify(paths).includes('503'), false)
})

test('onenatRelayPaths：带 body 的三条声明 application/json requestBody，其余没有', () => {
  const paths = onenatRelayPaths({ ok, err, body, obj })
  for (const p of ['/onenat-relay/device/start', '/onenat-relay/client/install', '/onenat-relay/client/upgrade']) {
    assert.equal(paths[p].post.requestBody.content['application/json'].schema.type, 'object')
  }
  for (const [p, methods] of Object.entries(paths)) {
    for (const [m, op] of Object.entries(methods)) {
      const withBody = m === 'post' && ['/onenat-relay/device/start', '/onenat-relay/client/install', '/onenat-relay/client/upgrade'].includes(p)
      assert.equal('requestBody' in op, withBody, `${m.toUpperCase()} ${p}`)
    }
  }
})

test('onenatRelayPaths：未传 security 则不声明；缺辅助函数直接抛错；可覆盖 tag', () => {
  const bare = onenatRelayPaths({ ok, err, body, obj })
  assert.equal('security' in bare['/onenat-relay'].get, false)
  const tagged = onenatRelayPaths({ ok, err, body, obj, tag: 'relay' })
  assert.deepEqual(tagged['/onenat-relay'].get.tags, ['relay'])
  for (const missing of ['ok', 'err', 'body', 'obj']) {
    const h = { ok, err, body, obj }
    delete h[missing]
    assert.throws(() => onenatRelayPaths(h), new RegExp(`缺少辅助函数 ${missing}`))
  }
  assert.throws(() => onenatRelayPaths(), /缺少辅助函数 ok/)
})
