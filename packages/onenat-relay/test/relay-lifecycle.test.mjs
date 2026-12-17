// relay-lifecycle.test.mjs — 设备码流生命周期：start → bootstrap → restore → unbind，
// 以及状态监控、撤销、publicApiUrl、managed-key.json 记账与解绑吊销。（假 oneNat 服务端，离线）
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { OnenatRelay, DEFAULT_ONENAT_APP_TYPE } from '../src/relay.mjs'
import { OnenatTunnel } from '../src/tunnel.mjs'
import { FakeKeys, fakeSpawnChild, listen, preinstallFakeClient, readRequestBody, tempDir, waitFor, rmTemp } from './helpers.mjs'

const DEVICE_TOKEN = 'ond-' + 'a'.repeat(64)

/** 假 oneNat 服务端：设备码 / 轮询 / bootstrap / status / revoke（记录调用便于断言）。 */
function startFakeOnenat() {
  const state = { tokenState: 'pending', denied: false, revoked: false, bootstrapCalls: [], statusCalls: [], lastApiKey: '' }
  const server = createServer(async (req, res) => {
    const body = await readRequestBody(req).catch(() => ({}))
    const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (req.url === '/api/device/code' && req.method === 'POST') {
      assert.equal(body.app_type, state.expectedAppType || DEFAULT_ONENAT_APP_TYPE)
      return json(200, {
        device_code: 'devcode-123',
        user_code: 'K7MP-4N9X',
        verification_uri: `http://127.0.0.1:${port}/device`,
        verification_uri_complete: `http://127.0.0.1:${port}/device?code=K7MP-4N9X`,
        expires_in: 600,
        interval: 2,
      })
    }
    if (req.url === '/api/device/token' && req.method === 'POST') {
      assert.equal(body.device_code, 'devcode-123')
      if (state.denied) return json(403, { error: 'access_denied' })
      if (state.tokenState === 'pending') return json(200, { status: 'authorization_pending', interval: 2 })
      return json(200, { status: 'approved', device_token: DEVICE_TOKEN, owner: 'alice', name: 'Alice Dev' })
    }
    if (req.url === '/api/client/bootstrap' && req.method === 'POST') {
      if (state.revoked || req.headers.authorization !== 'Bearer ' + DEVICE_TOKEN) return json(401, { error: 'unauthorized' })
      state.bootstrapCalls.push(body)
      state.lastApiKey = body.api_key
      return json(200, {
        tunnel_id: 'tun-1',
        mapping_id: 'map-1',
        client_id: body.client_id,
        name: body.name,
        protocol: 'tcp',
        remote_port: 31999,
        local_port: body.local_port,
        online: false,
        config: 'server_addr: "127.0.0.1:4443"\ntrust_host_root_certs: true\nauth_token: "ngk-1234567890abcdef1234567890abcdef"\ngate: off\ninspect_addr: disabled\ntunnels: {}\n',
      })
    }
    if (req.url?.startsWith('/api/client/status') && req.method === 'GET') {
      state.statusCalls.push(req.url)
      if (state.revoked || req.headers.authorization !== 'Bearer ' + DEVICE_TOKEN) return json(401, { error: 'unauthorized' })
      return json(200, { online: true, public_url: 'tcp://127.0.0.1:31999' })
    }
    if (req.url === '/api/client/revoke' && req.method === 'POST') {
      state.revoked = true
      return json(200, { ok: true })
    }
    json(404, { error: 'not found' })
  })
  let port = 0
  const ready = listen(server).then(p => { port = p; return p })
  return { server, ready, get port() { return port }, state, close: () => new Promise(resolve => server.close(resolve)) }
}

async function makeRelay({ dir, keys, localPort = () => 31811, appType } = {}) {
  const tunnel = new OnenatTunnel({
    dir: path.join(dir, 'onenat-relay', 'onenat'),
    onLocalPort: localPort,
    // 假客户端已预装（installed.json 校验通过），tunnel 不会真正外发下载请求
    fetch: async () => { throw new Error('unexpected outbound tunnel fetch') },
    spawnClient: () => fakeSpawnChild(),
    platform: 'linux',
    arch: 'x64',
  })
  await tunnel.ready
  return new OnenatRelay({
    dir,
    keys,
    getLocalPort: localPort,
    getMainPort: () => 0,
    startService: async () => ({ ok: true, message: 'started' }),
    ...(appType ? { appType } : {}),
    defaultServerUrl: 'https://natpass.yikaihui.com',
    hostLabel: 'Test Host',
    cliName: 'test-onenat',
    tunnel,
  })
}

test('device flow -> bootstrap -> restore -> unbind lifecycle', async t => {
  const dir = await tempDir()
  const oneNat = startFakeOnenat()
  t.after(() => rmTemp(dir)) // close 先行（钩子 LIFO：先注册者后执行），rmTemp 对关闭路径的收尾落盘做重试
  t.after(() => oneNat.close())
  const port = await oneNat.ready
  const onenatDir = path.join(dir, 'onenat-relay', 'onenat')
  await preinstallFakeClient(onenatDir)

  let localPortValue = 31811
  const keys = new FakeKeys()
  const relay = await makeRelay({ dir, keys, localPort: () => localPortValue })
  t.after(() => relay.close())

  // 1. 发起设备码授权（serverUrl 指向假 oneNat；relay.json 记录同地址，后续 bootstrap 亦走它）
  const pending = await relay.startDeviceAuth({ serverUrl: `http://127.0.0.1:${port}`, name: 'My Mac' })
  assert.equal(pending.userCode, 'K7MP-4N9X')
  assert.ok(pending.verificationUriComplete.includes('/device?code=K7MP-4N9X'))
  assert.equal(pending.deviceName, 'My Mac')

  // 2. 网页端确认后：轮询 → 存令牌（静态加密）→ bootstrap → 隧道在线
  oneNat.state.tokenState = 'approved'
  const st = await waitFor(() => relay.status().then(s => (s.bound && s.tunnel.phase === 'online' ? s : null)), { deadline: 10000, message: 'relay did not come online' })
  assert.equal(st.bound, true)
  assert.equal(st.owner, 'alice')
  assert.equal(st.deviceName, 'Alice Dev')
  assert.equal(st.tunnel.publicUrl, 'tcp://127.0.0.1:31999')
  // 契约 3.7 新增：publicApiUrl（tcp 映射转 http:// + publicPathPrefix）
  assert.equal(st.publicApiUrl, 'http://127.0.0.1:31999/api/v1')
  assert.equal(oneNat.state.bootstrapCalls.length, 1)
  assert.equal(oneNat.state.bootstrapCalls[0].app_type, 'dsh-web-service')
  assert.equal(oneNat.state.bootstrapCalls[0].local_port, 31811)
  // 托管 Key：创建 + 开启鉴权 + bootstrap 携带其明文
  assert.equal(keys.authEnabled, true)
  assert.equal(keys.verifyDataToken(oneNat.state.lastApiKey).ok, true)
  // managed-key.json 记账落盘（由 relay 负责）
  const managedFile = path.join(dir, 'onenat-relay', 'managed-key.json')
  const managedRecord = JSON.parse(await readFile(managedFile, 'utf8'))
  const managedKey = keys.keys.get(managedRecord.id)
  assert.ok(managedKey, 'managed-key.json must reference a key known to the host store')
  assert.equal(managedKey.source, 'managed')
  assert.equal(managedKey.plaintext, oneNat.state.lastApiKey)
  // 设备令牌必须静态加密落盘
  const rawFile = await readFile(path.join(dir, 'onenat-relay', 'relay.json'), 'utf8')
  assert.equal(rawFile.includes(DEVICE_TOKEN), false, 'device token must be sealed on disk')
  assert.ok(JSON.parse(rawFile).deviceTokenSealed.startsWith('sealed:'))

  // 3. 停掉实例，在新实例上 restore（autoStart=true → 自动重连并重新 bootstrap）
  await relay.close()
  localPortValue = 31822
  const keys2 = new FakeKeys()
  keys2.authEnabled = true
  // 托管 Key 已存在：第二个实例的 ensureManagedApiKey 幂等返回同一条
  keys2.keys.set(managedRecord.id, { ...managedKey })
  const tunnel2 = new OnenatTunnel({
    dir: onenatDir,
    onLocalPort: () => localPortValue,
    fetch: async () => { throw new Error('unexpected outbound tunnel fetch') },
    spawnClient: () => fakeSpawnChild(),
    platform: 'linux',
    arch: 'x64',
  })
  await tunnel2.ready
  const relay2 = new OnenatRelay({
    dir,
    keys: keys2,
    getLocalPort: () => localPortValue,
    getMainPort: () => 0,
    startService: async () => ({ ok: true, message: 'started' }),
    defaultServerUrl: 'https://natpass.yikaihui.com',
    tunnel: tunnel2,
  })
  t.after(() => relay2.close())
  await relay2.restore()
  const st2 = await waitFor(() => relay2.status().then(s => (s.tunnel.phase === 'online' ? s : null)), { deadline: 10000, message: 'restored relay did not come online' })
  assert.equal(st2.bound, true)
  assert.equal(oneNat.state.bootstrapCalls.length, 2)
  assert.equal(oneNat.state.bootstrapCalls[1].local_port, 31822)
  assert.equal(oneNat.state.bootstrapCalls[1].api_key, managedKey.plaintext)

  // 4. unbind：吊销远端令牌 + 吊销托管 Key + 清空本地记录
  const afterUnbind = await relay2.unbind()
  assert.equal(oneNat.state.revoked, true)
  assert.equal(afterUnbind.bound, false)
  assert.equal(afterUnbind.tunnel.running, false)
  assert.equal(keys2.verifyDataToken(managedKey.plaintext).ok, false, 'managed key must be revoked on unbind')
  assert.equal(keys2.revokeCalls.includes(managedRecord.id), true)
  assert.equal(existsSync(managedFile), false, 'managed-key.json must be removed on unbind')
  assert.equal(existsSync(path.join(dir, 'onenat-relay', 'relay.json')), false)
})

test('cancelDeviceAuth clears pending auth; denied approval surfaces the error', async t => {
  const dir = await tempDir()
  const oneNat = startFakeOnenat()
  t.after(() => rmTemp(dir)) // close 先行（钩子 LIFO：先注册者后执行），rmTemp 对关闭路径的收尾落盘做重试
  t.after(() => oneNat.close())
  const port = await oneNat.ready
  await preinstallFakeClient(path.join(dir, 'onenat-relay', 'onenat'))
  const keys = new FakeKeys()
  const relay = await makeRelay({ dir, keys })
  t.after(() => relay.close())

  await relay.startDeviceAuth({ serverUrl: `http://127.0.0.1:${port}` })
  const stWithPending = await waitFor(() => relay.status().then(s => (s.pendingAuth ? s : null)), { deadline: 4000, message: 'pendingAuth missing' })
  assert.equal(stWithPending.pendingAuth.userCode, 'K7MP-4N9X')
  const cancelled = await relay.cancelDeviceAuth()
  assert.equal(cancelled.pendingAuth, undefined)
  assert.equal(cancelled.bound, false)

  // 拒绝路径：poll 到 access_denied → lastError
  await relay.startDeviceAuth({ serverUrl: `http://127.0.0.1:${port}` })
  oneNat.state.denied = true
  const denied = await waitFor(() => relay.status().then(s => (s.error && !s.pendingAuth ? s : null)), { deadline: 8000, message: 'denied error not surfaced' })
  assert.match(denied.error, /拒绝/)
})

test('constructor validates the options and the keys adapter surface', async t => {
  const dir = await tempDir()
  t.after(() => rmTemp(dir))
  const port = 31811
  assert.throws(() => new OnenatRelay({ keys: new FakeKeys(), getLocalPort: () => port, getMainPort: () => 0, startService: async () => ({ ok: true, message: 'x' }) }), /缺少数据目录/)
  assert.throws(() => new OnenatRelay({ dir, getLocalPort: () => port, getMainPort: () => 0, startService: async () => ({ ok: true, message: 'x' }) }), /keys 适配器方法/)
  const partialKeys = { ensureReady: () => {}, sealSecret: () => 'sealed:x', ensureManagedApiKey: async () => ({ id: 'k', plaintext: 'p' }), revokeManagedKey: async () => {}, openSecret: undefined }
  assert.throws(() => new OnenatRelay({ dir, keys: partialKeys, getLocalPort: () => port, getMainPort: () => 0, startService: async () => ({ ok: true, message: 'x' }) }), /openSecret/)
  assert.throws(() => new OnenatRelay({ dir, keys: new FakeKeys(), getMainPort: () => 0, startService: async () => ({ ok: true, message: 'x' }) }), /getLocalPort/)
})

test('appType option overrides the reported app_type', async t => {
  const dir = await tempDir()
  const seen = []
  const server = createServer(async (req, res) => {
    const body = await readRequestBody(req).catch(() => ({}))
    seen.push({ url: req.url, body })
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/api/device/code') return res.end(JSON.stringify({ device_code: 'dc', user_code: 'UC', expires_in: 600, interval: 2 }))
    if (req.url === '/api/device/token') return res.end(JSON.stringify({ status: 'authorization_pending', interval: 2 }))
    res.end(JSON.stringify({}))
  })
  t.after(() => rmTemp(dir))
  t.after(() => server.close())
  const port = await listen(server)
  const keys = new FakeKeys()
  const relay = await makeRelay({ dir, keys, appType: 'custom' })
  t.after(() => relay.close())
  await relay.startDeviceAuth({ serverUrl: `http://127.0.0.1:${port}`, name: 'X' })
  const codeCall = seen.find(c => c.url === '/api/device/code')
  assert.equal(codeCall.body.app_type, 'custom')
  assert.equal(DEFAULT_ONENAT_APP_TYPE, 'dsh-web-service')
})
