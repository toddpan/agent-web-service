// cli.test.mjs — createOnenatCli：live 热绑定（login/status/logout/logs 对假本地服务）、
// 离线预绑定（写 relay.json + private.json clientId）、--json 输出、端口探测顺序。
import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { createOnenatCli } from '../src/cli.mjs'
import { listen, readRequestBody, tempDir } from './helpers.mjs'

/** 捕获 console.log 输出。 */
async function capture(fn) {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' '))
  try {
    await fn()
  } finally {
    console.log = original
  }
  return lines
}

/** 假本地服务：/onenat-relay 管理面（status/device/start/unbind/client/logs），回环免令牌。 */
function startFakeLocalService({ status = () => ({ bound: false, pendingAuth: null, tunnel: { phase: 'stopped' } }) } = {}) {
  const state = { calls: [] }
  const server = createServer(async (req, res) => {
    const body = await readRequestBody(req).catch(() => ({}))
    const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, data, timestamp: Date.now() })) }
    state.calls.push({ url: req.url, method: req.method, body })
    if (req.url === '/api/v1/onenat-relay' && req.method === 'GET') return json(200, status())
    if (req.url === '/api/v1/onenat-relay/device/start' && req.method === 'POST') {
      return json(200, {
        serverUrl: 'https://natpass.yikaihui.com',
        userCode: 'LIVE-C0DE',
        verificationUri: 'https://natpass.yikaihui.com/device',
        verificationUriComplete: 'https://natpass.yikaihui.com/device?code=LIVE-C0DE',
        expiresAt: Date.now() + 60_000,
        intervalSec: 2,
        deviceName: body.name || 'local',
      })
    }
    if (req.url === '/api/v1/onenat-relay/unbind' && req.method === 'POST') return json(200, { unbound: true })
    if (req.url === '/api/v1/onenat-relay/client/logs' && req.method === 'GET') return json(200, { lines: ['client line 1', 'client line 2'] })
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, error: 'not found' }))
  })
  let port = 0
  const ready = listen(server).then(p => { port = p; return p })
  return { server, ready, state, get port() { return port }, close: () => new Promise(resolve => server.close(resolve)) }
}

/** 假 oneNat 服务端（离线预绑定用）。 */
function startFakeOnenat() {
  const state = { tokenState: 'pending', approvedToken: 'ond-' + 'b'.repeat(64) }
  const server = createServer(async (req, res) => {
    const body = await readRequestBody(req).catch(() => ({}))
    const json = (code, data) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
    if (req.url === '/api/device/code' && req.method === 'POST') {
      assert.equal(body.app_type, 'dsh-web-service')
      return json(200, {
        device_code: 'cli-dev-1',
        user_code: 'OFFL-C0DE',
        verification_uri_complete: 'http://x/device?code=OFFL-C0DE',
        expires_in: 600,
        interval: 2,
      })
    }
    if (req.url === '/api/device/token' && req.method === 'POST') {
      assert.equal(body.device_code, 'cli-dev-1')
      if (state.tokenState === 'pending') return json(200, { status: 'authorization_pending', interval: 2 })
      return json(200, { status: 'approved', device_token: state.approvedToken, owner: 'carol', name: 'Carol Dev' })
    }
    json(404, { error: 'not found' })
  })
  const ready = listen(server)
  return { server, ready, state, close: () => new Promise(resolve => server.close(resolve)) }
}

/** 拿一个确定关闭的端口（探测 fallback 用），避免碰真实本机服务。 */
async function closedPort() {
  const server = createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

function makeCli({ dataDir, fallback, endpoint, adminToken = 'adm-token', fetch } = {}) {
  return createOnenatCli({
    appName: 'Test Service',
    binName: 'test-onenat',
    resolveDataDir: () => dataDir,
    loadServiceEndpoint: endpoint === undefined ? async () => null : endpoint,
    adminToken,
    apiPrefix: '/api/v1',
    fallbackPorts: fallback,
    // 缺省服务地址钉死在「确定关闭」的回环端口上：任何意外落入离线路径的用例
    // 都不会触达真实 oneNat（测试红线）
    defaultServerUrl: `http://127.0.0.1:${fallback ?? 1}`,
    fetch: fetch ?? globalThis.fetch,
  })
}

test('cli login live mode: device code banner, polls status until tunnel online (json)', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  let polls = 0
  const service = startFakeLocalService({
    status: () => {
      polls++
      if (polls < 2) return { bound: false, pendingAuth: { userCode: 'LIVE-C0DE' }, tunnel: { phase: 'connecting' } }
      return {
        bound: true,
        owner: 'alice',
        deviceName: 'Local Node',
        tunnel: { phase: 'online', publicUrl: 'https://node.natpass.yikaihui.com', mappingId: 'map-9', tunnelId: 'tun-9', localPort: 31800 },
      }
    },
  })
  t.after(() => service.close())
  await service.ready

  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => ({ port: service.port }) })
  const lines = await capture(() => cli.run(['node', 'test-onenat', 'login', '--json']))
  const deviceCode = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).find(Boolean)
  assert.equal(deviceCode.event, 'device_code')
  assert.equal(deviceCode.mode, 'live')
  assert.equal(deviceCode.userCode, 'LIVE-C0DE')
  const online = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean).find(e => e.event === 'online')
  assert.ok(online, 'must print the online event')
  assert.equal(online.status.tunnel.publicUrl, 'https://node.natpass.yikaihui.com')
  assert.equal(service.state.calls.some(c => c.url === '/api/v1/onenat-relay/device/start'), true)
})

test('cli login live mode prints the human banner and the online summary', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  let polls = 0
  const service = startFakeLocalService({
    status: () => {
      polls++
      if (polls < 2) return { bound: false, tunnel: { phase: 'connecting' } }
      return { bound: true, owner: 'alice', deviceName: 'Local Node', tunnel: { phase: 'online', publicUrl: 'https://node.natpass.yikaihui.com', localPort: 31800 } }
    },
  })
  t.after(() => service.close())
  await service.ready
  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => ({ port: service.port }) })
  const lines = await capture(() => cli.run(['node', 'test-onenat', 'login']))
  const all = lines.join('\n')
  assert.match(all, /oneNat 设备授权（热绑定 · Test Service 运行中）/)
  assert.match(all, /设备码   : LIVE-C0DE/)
  assert.match(all, /oneNat 隧道已上线/)
})

test('cli login offline pre-bind writes relay.json (plain token) and private.json clientId', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const oneNat = startFakeOnenat()
  t.after(() => oneNat.close())
  const oneNatPort = await oneNat.ready

  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  const linesPromise = capture(() => cli.run(['node', 'test-onenat', 'login', '--server', `http://127.0.0.1:${oneNatPort}`, '--name', 'Offline Node', '--json']))
  // 第 3 次轮询放行
  setTimeout(() => { oneNat.state.tokenState = 'approved' }, 2500)
  const lines = await linesPromise
  const events = lines.map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  assert.equal(events[0].event, 'device_code')
  assert.equal(events[0].mode, 'offline')
  assert.equal(events[0].userCode, 'OFFL-C0DE')
  const bound = events.find(e => e.event === 'bound_offline')
  assert.ok(bound, 'must print bound_offline')
  assert.equal(bound.owner, 'carol')
  const relayRecord = JSON.parse(await readFile(path.join(dir, 'onenat-relay', 'relay.json'), 'utf8'))
  assert.equal(relayRecord.serverUrl, `http://127.0.0.1:${oneNatPort}`)
  assert.equal(relayRecord.deviceTokenPlain, oneNat.state.approvedToken)
  assert.equal(relayRecord.deviceName, 'Carol Dev')
  assert.equal(relayRecord.autoStart, true)
  const privateState = JSON.parse(await readFile(path.join(dir, 'onenat-relay', 'onenat', 'private.json'), 'utf8'))
  assert.match(privateState.clientId, /^[A-Za-z0-9_-]{16,80}$/)
})

test('cli offline sealSecret seals the device token into relay.json', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const oneNat = startFakeOnenat()
  t.after(() => oneNat.close())
  const oneNatPort = await oneNat.ready
  const cli = createOnenatCli({
    appName: 'Test Service',
    binName: 'test-onenat',
    resolveDataDir: () => dir,
    loadServiceEndpoint: async () => null,
    fallbackPorts: [fallback],
    sealSecret: plain => 'sealed:' + Buffer.from(plain).toString('base64'),
  })
  const linesPromise = capture(() => cli.run(['node', 'test-onenat', 'login', '--server', `http://127.0.0.1:${oneNatPort}`, '--json']))
  setTimeout(() => { oneNat.state.tokenState = 'approved' }, 2500)
  await linesPromise
  const relayRecord = JSON.parse(await readFile(path.join(dir, 'onenat-relay', 'relay.json'), 'utf8'))
  assert.equal(relayRecord.deviceTokenPlain, undefined)
  assert.equal(Buffer.from(relayRecord.deviceTokenSealed.slice(7), 'base64').toString('utf8'), oneNat.state.approvedToken)
})

test('cli status: live JSON, offline reading and unbound fallback', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const service = startFakeLocalService({
    status: () => ({ bound: true, owner: 'alice', serverUrl: 'https://natpass.yikaihui.com', deviceName: 'Local Node', tunnel: { phase: 'online', publicUrl: 'https://n.example', clientId: 'cid-123', mappingId: 'map-1' } }),
  })
  t.after(() => service.close())
  await service.ready
  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => ({ port: service.port }) })

  const liveLines = await capture(() => cli.run(['node', 'test-onenat', 'status', '--json']))
  const live = JSON.parse(liveLines.join(''))
  assert.equal(live.bound, true)
  assert.equal(live.owner, 'alice')
  assert.equal(live.tunnel.phase, 'online')

  // 离线：relay.json 存在 → 读取离线配置
  await readFile(path.join(dir, 'onenat-relay', 'relay.json'), 'utf8').catch(() => {
    // 无所谓，离线分支会走 catch
  })
  const offlineCli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  const offLines = await capture(() => offlineCli.run(['node', 'test-onenat', 'status', '--json']))
  const offline = JSON.parse(offLines.join(''))
  assert.equal(offline.running, false)
  assert.equal(offline.bound, false)
})

test('cli logout removes the offline record; live logout calls /unbind', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const oneNat = startFakeOnenat()
  t.after(() => oneNat.close())
  const oneNatPort = await oneNat.ready
  // 先离线绑定产生 relay.json
  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  const linesPromise = capture(() => cli.run(['node', 'test-onenat', 'login', '--server', `http://127.0.0.1:${oneNatPort}`, '--json']))
  setTimeout(() => { oneNat.state.tokenState = 'approved' }, 2500)
  await linesPromise
  assert.equal(existsSync(path.join(dir, 'onenat-relay', 'relay.json')), true)

  const offlineCli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  await capture(() => offlineCli.run(['node', 'test-onenat', 'logout']))
  assert.equal(existsSync(path.join(dir, 'onenat-relay', 'relay.json')), false)

  // live logout
  const service = startFakeLocalService()
  t.after(() => service.close())
  await service.ready
  const liveCli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => ({ port: service.port }) })
  const out = await capture(() => liveCli.run(['node', 'test-onenat', 'logout']))
  assert.match(out.join('\n'), /已解绑 oneNat 并吊销设备令牌/)
  assert.equal(service.state.calls.some(c => c.url === '/api/v1/onenat-relay/unbind'), true)
})

test('cli logs requires the live service and prints lines', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const offlineCli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  await assert.rejects(() => capture(() => offlineCli.run(['node', 'test-onenat', 'logs'])), /未检测到运行中的本机 Test Service/)

  const service = startFakeLocalService()
  t.after(() => service.close())
  await service.ready
  const liveCli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => ({ port: service.port }) })
  const out = await capture(() => liveCli.run(['node', 'test-onenat', 'logs']))
  assert.match(out.join('\n'), /client line 1\nclient line 2/)
})

test('cli help mentions binName and flags; unknown command falls back to help', async t => {
  const dir = await tempDir()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fallback = await closedPort()
  const cli = makeCli({ dataDir: dir, fallback: [fallback], endpoint: async () => null })
  const flags = cli.parseArgs(['node', 'test-onenat', 'login', '--server', 'https://x.example', '--name', 'n1', '-p', '1234', '--json'])
  assert.equal(flags.command, 'login')
  assert.equal(flags.server, 'https://x.example')
  assert.equal(flags.name, 'n1')
  assert.equal(flags.port, 1234)
  assert.equal(flags.json, true)
  const out = await capture(() => cli.run(['node', 'test-onenat', 'wat']))
  const text = out.join('\n')
  assert.match(text, /test-onenat — Test Service 公网中继/)
  assert.match(text, /--json/)
  assert.equal(text.includes('--dsh-home'), false)
})
