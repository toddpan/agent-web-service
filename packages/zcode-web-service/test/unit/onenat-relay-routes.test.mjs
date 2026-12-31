// test/unit/onenat-relay-routes.test.mjs — oneNat 公网中继接线单测（契约 3.7，共享模块）
// 覆盖：11 条路由由共享 registerOnenatRelayRoutes 注册（auth:'admin'、模板正确）、
// 经 deps.onenatFactory 注入 FakeOnenatRelay 时形状正确、生产路径构造真实 OnenatRelay
// （未绑定 → bound:false + 提示）、设备码 Omit<deviceCode>、local-token 安全头。
import test from 'node:test'
import assert from 'node:assert/strict'

import { createApp } from '../../server/app.mjs'
import { OnenatRelay } from '../../server/onenat-relay/relay.mjs'
import { startHarness } from '../harness.mjs'

const RELAY_PATHS = [
  ['GET', '/onenat-relay'],
  ['POST', '/onenat-relay/device/start'],
  ['POST', '/onenat-relay/device/cancel'],
  ['POST', '/onenat-relay/start'],
  ['POST', '/onenat-relay/stop'],
  ['POST', '/onenat-relay/unbind'],
  ['GET', '/onenat-relay/client/update'],
  ['POST', '/onenat-relay/client/install'],
  ['POST', '/onenat-relay/client/upgrade'],
  ['GET', '/onenat-relay/client/logs'],
  ['GET', '/onenat-relay/local-token'],
]

test('11 条路由全部由共享模块注册（模板一致 + 管理面 auth）', async () => {
  const h = await startHarness()
  try {
    const have = new Set(h.app.router.routes.map(r => `${r.method} ${r.pattern.source.replace(/^\^/, '').replace(/\$$/, '').replace(/\\\//g, '/')}`))
    for (const [method, path] of RELAY_PATHS) {
      const tpl = method + ' ' + path.replace(/:([a-zA-Z0-9_]+)/g, ':param')
      assert.ok(have.has(tpl), `路由缺失：${method} ${path}`)
    }
    const relayRoutes = h.app.router.routes.filter(r => r.pattern.source.includes('onenat-relay'))
    assert.ok(relayRoutes.length >= 11)
    for (const r of relayRoutes) assert.equal(r.auth, 'admin', 'oneNat 路由必须是管理面 auth（鉴权在 handler 内做）')
    // 夹具注入的替身经 deps.onenatRelay 进入 ctx（接缝保留）
    assert.ok(h.app.ctx.onenatRelay, 'deps.onenatRelay 注入缝应生效')
  } finally { await h.close() }
})

test('注入 FakeOnenatRelay：状态/设备码/客户端面形状正确（Omit deviceCode）', async () => {
  const h = await startHarness()
  try {
    const status = await h.call('GET', '/onenat-relay')
    assert.equal(status.status, 200)
    assert.equal(status.json.data.bound, false)
    assert.equal(status.json.data.owner, '')
    assert.equal(typeof status.json.data.tunnel, 'object')
    assert.equal(status.json.data.defaultServerUrl, h.cfg.defaultOnenatUrl, 'defaultServerUrl 应来自 cfg.defaultOnenatUrl')

    const start = await h.call('POST', '/onenat-relay/device/start', { body: { name: 'unit-device' } })
    assert.equal(start.status, 200)
    assert.equal(start.json.data.deviceName, 'unit-device')
    assert.ok(!('deviceCode' in start.json.data))
    const pending = await h.call('GET', '/onenat-relay')
    assert.ok(pending.json.data.pendingAuth)
    assert.ok(!('deviceCode' in pending.json.data.pendingAuth))
    const cancel = await h.call('POST', '/onenat-relay/device/cancel')
    assert.equal(cancel.status, 200)
    assert.ok(!(await h.call('GET', '/onenat-relay')).json.data.pendingAuth)

    for (const p of ['/start', '/stop', '/unbind']) {
      const res = await h.call('POST', `/onenat-relay${p}`, { body: {} })
      assert.equal(res.status, 200, p)
      assert.equal(typeof res.json.data.bound, 'boolean', p)
    }
    const update = await h.call('GET', '/onenat-relay/client/update')
    assert.deepEqual(update.json.data, { installed: false, current: '0.0.0', latest: '0.0.0', updateAvailable: false })
    const install = await h.call('POST', '/onenat-relay/client/install', { body: { force: false } })
    assert.equal(install.status, 200)
    const logs = await h.call('GET', '/onenat-relay/client/logs')
    assert.ok(Array.isArray(logs.json.data.lines))
  } finally { await h.close() }
})

test('local-token：回环同源 200 + 安全响应头 + 去 CORS；带 X-Forwarded-For → 403', async () => {
  const h = await startHarness()
  try {
    const okRes = await h.call('GET', '/onenat-relay/local-token')
    assert.equal(okRes.status, 200)
    assert.equal(typeof okRes.json.data.token, 'string')
    assert.equal(okRes.headers['cross-origin-resource-policy'], 'same-origin')
    assert.equal(okRes.headers['x-content-type-options'], 'nosniff')
    assert.equal(okRes.headers['access-control-allow-origin'], undefined, 'local-token 必须去掉 CORS 头')
    const spoofed = await h.call('GET', '/onenat-relay/local-token', { headers: { 'x-forwarded-for': '1.2.3.4' } })
    assert.equal(spoofed.status, 403)
    assert.match(String(spoofed.json.error), /请在本机 .* 界面中操作/)
  } finally { await h.close() }
})

test('deps.onenatFactory 注入缝：工厂产物被用作 relay', async () => {
  const calls = []
  const fake = {
    status: async () => ({ bound: false, serverUrl: 'https://factory.example', defaultServerUrl: 'https://factory.example', owner: '', deviceName: 'factory', autoStart: false, tunnel: {} }),
    localSetupToken: () => undefined,
    localSetupAuthorized: () => false,
    close: async () => { calls.push('close') },
  }
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dataDir = await mkdtemp(`${tmpdir()  }/zcode-ws-factory-`)
  const app = await createApp({ dataDir, cfg: { port: 0, apiKeys: [], appTaskIndex: false }, log: () => {}, deps: { onenatRelay: undefined, onenatFactory: () => fake } })
  try {
    assert.equal(app.ctx.onenatRelay, fake, 'onenatFactory 产物应成为 ctx.onenatRelay')
    const { port } = await app.listen({ port: 0 })
    // 管理令牌对所有管理请求（含回环）强制校验（对齐 dsh）：测试请求携带真实令牌
    const token = app.keyStore.ensureAdminToken()
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/onenat-relay`, { headers: { 'x-admin-token': token } })
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.data.serverUrl, 'https://factory.example')
  } finally {
    await app.close()
    assert.ok(calls.includes('close'), 'close() 应关闭 relay')
    const { rm } = await import('node:fs/promises')
    await rm(dataDir, { recursive: true, force: true })
  }
})

test('生产路径（无 deps 注入）构造真实 OnenatRelay，未绑定时 GET 回 bound:false', async () => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dataDir = await mkdtemp(`${tmpdir()  }/zcode-ws-relay-prod-`)
  await writeFile(`${dataDir  }/api-keys.json`, JSON.stringify({ authEnabled: false, keys: [] }), 'utf8')
  const app = await createApp({ dataDir, cfg: { port: 0, apiKeys: [], appTaskIndex: false }, log: () => {} })
  try {
    assert.ok(app.ctx.onenatRelay instanceof OnenatRelay, '无 deps 时应构造真实 OnenatRelay')
    const { port } = await app.listen({ port: 0 })
    const token = app.keyStore.ensureAdminToken()
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/onenat-relay`, { headers: { 'x-admin-token': token } })
    const body = await res.json()
    assert.equal(res.status, 200)
    assert.equal(body.data.bound, false, '未绑定应回 bound:false（而非 503）')
    assert.equal(body.data.defaultServerUrl, app.cfg.defaultOnenatUrl)
    assert.equal(body.data.deviceName.length > 0, true)
    // 设备令牌封印密钥与托管 Key 记账目录已就绪（首次状态读取即惰性建目录前的布局不强制，只验状态文件路径）
    const status = await app.ctx.onenatRelay.status()
    assert.equal(status.bound, false)
  } finally {
    await app.close()
    await rm(dataDir, { recursive: true, force: true })
  }
})
