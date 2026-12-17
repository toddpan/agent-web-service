// routes.test.mjs — /onenat-relay/* 的 11 条路由：管理面鉴权（admin 令牌 / 本机 GUI 同源令牌）、
// local-token 的回环同源放行与 X-Forwarded-For/X-Real-IP/Forwarded 拒绝、错误信封形状、
// 并在两种路由器语义（dsh deferBody / 兄弟插件预读体）下都成立。
import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import path from 'node:path'
import { OnenatRelay } from '../src/relay.mjs'
import { OnenatTunnel } from '../src/tunnel.mjs'
import { registerOnenatRelayRoutes } from '../src/routes.mjs'
import { FakeKeys, listen, readRequestBody, rmTemp, sendJson, startRouterServer, tempDir, TestRouter } from './helpers.mjs'

const ADMIN_TOKEN = 'adm-token'

/** dsh 风格的 rejectAdmin：要求 X-Admin-Token（本机 GUI 同源令牌由 routes 层先行放行）。 */
async function rejectAdmin(req, res) {
  if (req.headers['x-admin-token'] === ADMIN_TOKEN) return false
  sendJson(res, 401, { ok: false, error: 'Unauthorized: 缺少或错误的管理令牌（Admin Token）。', code: 'ADMIN_UNAUTHORIZED' })
  return true
}

async function startRelayServer(t, mode) {
  const dir = await tempDir()
  // 假 oneNat 设备码端点（回环 HTTP）：device/start 探测不会触达真实 natpass
  const mock = createServer(async (req, res) => {
    await readRequestBody(req).catch(() => {})
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/api/device/code') {
      return res.end(JSON.stringify({ device_code: 'dev-probe', user_code: 'PRB1-CODE', expires_in: 600, interval: 15 }))
    }
    res.end(JSON.stringify({ status: 'authorization_pending', interval: 15 }))
  })
  const mockPort = await listen(mock)
  const mainPortRef = { value: 0 }
  const tunnel = new OnenatTunnel({
    dir: path.join(dir, 'onenat-relay', 'onenat'),
    onLocalPort: () => 31800,
    fetch: async () => { throw new Error('测试注入：禁止外网') },
    platform: 'linux',
    arch: 'x64',
  })
  await tunnel.ready // 构造期 load()（首建 private.json）落定，避免与 teardown 的 rm 竞态
  const relay = new OnenatRelay({
    dir,
    keys: new FakeKeys(),
    getLocalPort: () => 31800,
    getMainPort: () => mainPortRef.value,
    startService: async () => ({ ok: true, message: 'ok' }),
    defaultServerUrl: `http://127.0.0.1:${mockPort}`,
    hostLabel: 'ZCode Web Service',
    tunnel,
  })
  const router = new TestRouter()
  registerOnenatRelayRoutes(router, { relay, rejectAdmin, sendJson })
  const http = await startRouterServer(router, { mode })
  mainPortRef.value = http.port
  // after 钩子 LIFO：关闭顺序 = relay.close → http.close → mock.close → rm(dir)。
  // 必须先关 relay 再删目录：relay 的关闭路径还会写/删 relay.json 等状态文件，
  // 目录先删会随机 ENOENT rename / ENOTEMPTY rmdir。
  t.after(() => rmTemp(dir))
  t.after(() => new Promise(resolve => { mock.closeAllConnections?.(); mock.close(resolve) }))
  t.after(() => http.close())
  t.after(() => relay.close())
  return { relay, http, dir, mainPortRef }
}

for (const mode of ['dsh', 'sibling']) {
  test(`[${mode}] 11 条路由齐全且管理面未带令牌返回 401`, async t => {
    const { http } = await startRelayServer(t, mode)
    const unauth = await fetch(http.base + '/onenat-relay')
    assert.equal(unauth.status, 401)
    const body = await unauth.json()
    assert.equal(body.ok, false)
    assert.equal(body.code, 'ADMIN_UNAUTHORIZED')
    // 路由齐全性：每条都应有「管理面响应」而非 404 Endpoint not found
    const probes = [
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
    assert.equal(probes.length, 11)
    for (const [method, p] of probes) {
      const resp = await fetch(http.base + p, { method, headers: { 'x-admin-token': ADMIN_TOKEN, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) }, body: method === 'POST' ? '{}' : undefined })
      assert.notEqual(resp.status, 404, p + ' must exist')
      const json = await resp.json()
      assert.equal(typeof json.ok, 'boolean', p + ' must answer with the envelope')
    }
  })

  test(`[${mode}] GET /onenat-relay 形状（未绑定、离线无 publicApiUrl）`, async t => {
    const { http } = await startRelayServer(t, mode)
    const resp = await fetch(http.base + '/onenat-relay', { headers: { 'x-admin-token': ADMIN_TOKEN } })
    assert.equal(resp.status, 200)
    const json = await resp.json()
    assert.equal(json.ok, true)
    assert.equal(json.data.bound, false)
    assert.ok(json.data.defaultServerUrl.startsWith('http://127.0.0.1:'), 'defaultServerUrl is the injected mock')
    assert.equal(json.data.owner, '')
    assert.equal(json.data.autoStart, true)
    assert.equal(json.data.pendingAuth, undefined)
    assert.equal(json.data.publicApiUrl, undefined)
    assert.equal(json.data.tunnel.phase, 'stopped')
    assert.ok(json.timestamp)
  })

  test(`[${mode}] 失败信封：未绑定时 POST /start → 400 ONENAT_RELAY_FAILED`, async t => {
    const { http } = await startRelayServer(t, mode)
    const resp = await fetch(http.base + '/onenat-relay/start', { method: 'POST', headers: { 'x-admin-token': ADMIN_TOKEN }, body: '{}' })
    assert.equal(resp.status, 400)
    const json = await resp.json()
    assert.equal(json.ok, false)
    assert.equal(json.code, 'ONENAT_RELAY_FAILED')
    assert.match(json.error, /尚未绑定 oneNat/)
  })

  test(`[${mode}] local-token：回环同源放行 + 安全头；代理头一律拒绝`, async t => {
    const { http, relay } = await startRelayServer(t, mode)
    // 1. 带代理头的请求拿不到令牌
    for (const headers of [
      { 'x-forwarded-for': '203.0.113.10' },
      { 'x-real-ip': '203.0.113.10' },
      { forwarded: 'for=203.0.113.10' },
    ]) {
      const denied = await fetch(http.base + '/onenat-relay/local-token', { headers })
      assert.equal(denied.status, 403, JSON.stringify(headers))
      const json = await denied.json()
      assert.equal(json.ok, false)
      assert.match(json.error, /请在本机 ZCode Web Service 界面中操作，或输入管理令牌/)
    }
    // 2. 回环同源拿到临时令牌，且带 CORP/nosniff、去掉 CORS 头
    const ok = await fetch(http.base + '/onenat-relay/local-token')
    assert.equal(ok.status, 200)
    assert.equal(ok.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff')
    assert.equal(ok.headers.get('access-control-allow-origin'), null)
    const tokenJson = await ok.json()
    assert.ok(tokenJson.ok && tokenJson.data.token)
    const setupToken = tokenJson.data.token

    // 3. 临时令牌可代替管理令牌通过管理面（本机 GUI 同源会话）
    const statusResp = await fetch(http.base + '/onenat-relay', { headers: { 'x-relay-setup-token': setupToken } })
    assert.equal(statusResp.status, 200)
    // 4. 带代理头 + 同一令牌仍被拒绝（回落到 rejectAdmin → 401）
    const proxied = await fetch(http.base + '/onenat-relay', { headers: { 'x-relay-setup-token': setupToken, 'x-forwarded-for': '203.0.113.10' } })
    assert.equal(proxied.status, 401)
    assert.equal(relay.localSetupToken({ socket: { localPort: http.port, remoteAddress: '127.0.0.1' }, headers: {} }), undefined)
  })

  test(`[${mode}] device/start 经本机 GUI 同源令牌热授权并返回设备码（不含 deviceCode）`, async t => {
    const dir = await tempDir()
    // 假 oneNat 设备码端点
    const seen = []
    const mock = createServer(async (req, res) => {
      const body = await readRequestBody(req).catch(() => ({}))
      seen.push({ url: req.url, body })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ device_code: 'dev-x', user_code: 'ABCD-1234', verification_uri: `http://127.0.0.1:${mockPort}/device`, expires_in: 600, interval: 3 }))
    })
    const mockPort = await listen(mock)

    const mainPortRef = { value: 0 }
    const tunnel = new OnenatTunnel({ dir: path.join(dir, 'onenat-relay', 'onenat'), onLocalPort: () => 31800, platform: 'linux', arch: 'x64' })
    await tunnel.ready
    const relay = new OnenatRelay({
      dir,
      keys: new FakeKeys(),
      getLocalPort: () => 31800,
      getMainPort: () => mainPortRef.value,
      startService: async () => ({ ok: true, message: 'ok' }),
      defaultServerUrl: `http://127.0.0.1:${mockPort}`,
      tunnel,
    })
    const router = new TestRouter()
    registerOnenatRelayRoutes(router, { relay, rejectAdmin, sendJson })
    const http = await startRouterServer(router, { mode })
    mainPortRef.value = http.port
    // after 钩子 LIFO：关闭顺序 = relay.close → http.close → mock.close → rm(dir)（理由同上）
    t.after(() => rmTemp(dir))
    t.after(() => new Promise(resolve => { mock.closeAllConnections?.(); mock.close(resolve) }))
    t.after(() => http.close())
    t.after(() => relay.close())

    // 先拿本机令牌，再以它发起 device/start（JSON 体两种模式分别走 deferBody 读取/预读）
    const tok = await (await fetch(http.base + '/onenat-relay/local-token')).json()
    const resp = await fetch(http.base + '/onenat-relay/device/start', {
      method: 'POST',
      headers: { 'x-relay-setup-token': tok.data.token, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'CLI Node' }),
    })
    assert.equal(resp.status, 200)
    const json = await resp.json()
    assert.equal(json.ok, true)
    assert.equal(json.data.userCode, 'ABCD-1234')
    assert.equal(json.data.deviceName, 'CLI Node')
    assert.equal('deviceCode' in json.data, false)
    assert.equal(seen[0].body.app_type, 'dsh-web-service')
    assert.equal(seen[0].body.name, 'CLI Node')
    await relay.cancelDeviceAuth()
  })
}
