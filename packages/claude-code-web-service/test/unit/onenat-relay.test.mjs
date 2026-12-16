// onenat-relay.test.mjs — oneNat 公网中继接线单测（契约 3.7 / 5.2）：
//   - 11 条 /onenat-relay/* 路由经夹具 FakeOnenatRelay 的形状（含 local-token 回环同源/403）；
//   - 共享 keys 适配器（relay-keys）：封印/解封、托管 Key 幂等、解绑吊销；
//   - 真实 OnenatRelay 构造（未绑定 status/restore/close 离线路径）；
//   - 设置页双标签与公网 API 地址符号；claude-code-onenat CLI 包装（离线 status）。
// 全程离线，不访问真实 oneNat。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, existsSync, writeFileSync, mkdirSync } from 'node:fs'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { startHarness } from '../harness.mjs'
import { ApiKeyStore } from '../../server/keys-store.mjs'
import { createRelayKeyProvider } from '../../server/shared/relay-keys.mjs'
import { OnenatRelay } from '../../server/onenat-relay/relay.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.join(__dirname, '..', '..')

// ---------- 11 条路由（经 harness 注入的 FakeOnenatRelay） ----------

test('GET /onenat-relay → 200 OnenatRelayStatus（未绑定态形状）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/onenat-relay')
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.bound, false)
    assert.equal(typeof d.serverUrl, 'string')
    assert.equal(typeof d.defaultServerUrl, 'string')
    assert.equal(d.tunnel.phase, 'stopped')
    assert.equal(d.pendingAuth, undefined)
  } finally { await h.close() }
})

test('device/start → pendingAuth 不含 deviceCode；device/cancel → 状态；start/stop/unbind → 200 状态', async () => {
  const h = await startHarness()
  try {
    const start = await h.call('POST', '/onenat-relay/device/start', { body: { serverUrl: 'https://natpass.example', name: 'unit-node' } })
    assert.equal(start.status, 200)
    const p = start.json.data
    assert.equal(p.userCode, 'CONTRACT-1234')
    assert.equal(p.deviceCode, undefined, 'pendingAuth 不得携带 deviceCode')
    assert.match(p.verificationUriComplete, /code=CONTRACT-1234/)
    const cancel = await h.call('POST', '/onenat-relay/device/cancel', { body: {} })
    assert.equal(cancel.status, 200)
    assert.equal(cancel.json.data.pendingAuth, undefined)
    for (const op of ['start', 'stop', 'unbind']) {
      const r = await h.call('POST', `/onenat-relay/${op}`, { body: {} })
      assert.equal(r.status, 200, `${op} 应 200`)
      assert.equal(r.json.data.bound, false)
    }
  } finally { await h.close() }
})

test('client/update|install|upgrade|logs → 200 且形状一致', async () => {
  const h = await startHarness()
  try {
    const upd = await h.call('GET', '/onenat-relay/client/update')
    assert.equal(upd.status, 200)
    for (const k of ['installed', 'current', 'latest', 'updateAvailable']) assert.ok(k in upd.json.data)
    const inst = await h.call('POST', '/onenat-relay/client/install', { body: {} })
    assert.equal(inst.status, 200)
    const upg = await h.call('POST', '/onenat-relay/client/upgrade', { body: {} })
    assert.equal(upg.status, 200)
    const logs = await h.call('GET', '/onenat-relay/client/logs')
    assert.equal(logs.status, 200)
    assert.ok(Array.isArray(logs.json.data.lines))
  } finally { await h.close() }
})

test('local-token：本机回环同源 → 200 {token} + 安全响应头；带 X-Forwarded-For → 403（hostLabel 文案）', async () => {
  const h = await startHarness()
  try {
    const ok = await h.call('GET', '/onenat-relay/local-token')
    assert.equal(ok.status, 200)
    assert.ok(typeof ok.json.data?.token === 'string' && ok.json.data.token.length >= 32)
    assert.equal(ok.headers['cross-origin-resource-policy'], 'same-origin')
    assert.equal(ok.headers['x-content-type-options'], 'nosniff')
    const proxied = await h.call('GET', '/onenat-relay/local-token', { headers: { 'x-forwarded-for': '1.2.3.4' } })
    assert.equal(proxied.status, 403)
    assert.match(String(proxied.json.error), /claude-code-web-service/)
  } finally { await h.close() }
})

// ---------- keys 适配器（web-service-shared/relay-keys 架在本插件 ApiKeyStore 上） ----------

function makeStore(dataDir) {
  const store = new ApiKeyStore(dataDir, [])
  store.ensureReady()
  store.ensureAdminToken()
  return store
}

test('relay-keys：sealSecret/openSecret 往返；密文非明文', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccwsonenat-keys-'))
  try {
    const provider = createRelayKeyProvider({ store: makeStore(dir), dataDir: dir, log: () => {} })
    const sealed = await provider.sealSecret('ond-device-token-xyz')
    assert.ok(typeof sealed === 'string' && sealed.startsWith('v1.'), '封印格式 v1.<iv>.<tag>.<ct>')
    assert.ok(!sealed.includes('ond-device-token-xyz'))
    assert.equal(await provider.openSecret(sealed), 'ond-device-token-xyz')
    assert.equal(await provider.openSecret('garbage'), undefined, '损坏密文解不开返回 undefined')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('relay-keys：ensureManagedApiKey 幂等 + 自动开鉴权；revokeManagedKey 吊销', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccwsonenat-managed-'))
  try {
    const store = makeStore(dir)
    const provider = createRelayKeyProvider({ store, dataDir: dir, log: () => {} })
    const first = await provider.ensureManagedApiKey()
    assert.ok(first.id && first.plaintext)
    assert.equal(store.getAuthEnabled(), true, '托管 Key 建立后应顺带开启鉴权')
    // relay 负责把 id 记到 managed-key.json（README 1.1）；模拟记账后再取 → 幂等返回同一把
    mkdirSync(path.join(dir, 'onenat-relay'), { recursive: true })
    writeFileSync(provider.managedKeyFile, JSON.stringify({ id: first.id }), 'utf8')
    const second = await provider.ensureManagedApiKey()
    assert.equal(second.id, first.id, '幂等：记账后第二次返回同一托管 Key')
    assert.notEqual(second.plaintext, undefined)
    await provider.revokeManagedKey(first.id)
    const known = store.list().find(k => k.id === first.id)
    assert.equal(known?.status, 'revoked', '解绑应吊销托管 Key')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- 真实 OnenatRelay（未绑定离线路径） ----------

test('真实 OnenatRelay：未绑定 status/restore/close 全离线；relay 状态目录布局正确', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccwsonenat-relay-'))
  try {
    const store = makeStore(dir)
    const logs = []
    const relay = new OnenatRelay({
      dir,
      keys: createRelayKeyProvider({ store, dataDir: dir, log: () => {} }),
      getLocalPort: () => 0,
      getMainPort: () => 0,
      startService: async () => ({ ok: true, message: 'unit' }),
      defaultServerUrl: 'https://natpass.example',
      appType: 'dsh-web-service',
      publicPathPrefix: '/api/v1',
      hostLabel: 'claude-code-web-service',
      cliName: 'claude-code-onenat',
      log: (level, msg) => logs.push(`${level} ${msg}`),
    })
    const st = await relay.status()
    assert.equal(st.bound, false)
    assert.equal(st.defaultServerUrl, 'https://natpass.example')
    assert.equal(st.tunnel.phase, 'stopped')
    await relay.restore() // 未绑定：只加载记录，不触网
    assert.ok(!existsSync(path.join(dir, 'onenat-relay', 'relay.json')), '未绑定不应产生 relay.json')
    await relay.close()
    assert.ok(logs.length === 0 || logs.every(l => !l.includes('fetch')), '离线路径不应有异常外呼日志')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('离线预绑定 relay.json → restore 后 status.bound=true 且设备令牌静态加密落盘', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccwsonenat-prebind-'))
  try {
    const store = makeStore(dir)
    mkdirSync(path.join(dir, 'onenat-relay'), { recursive: true })
    // 模拟 claude-code-onenat 离线预绑定产物（sealed 由 createRelayKeyProvider 生成）
    const provider = createRelayKeyProvider({ store, dataDir: dir, log: () => {} })
    const sealed = await provider.sealSecret('ond-prebind-token')
    writeFileSync(path.join(dir, 'onenat-relay', 'relay.json'), JSON.stringify({
      serverUrl: 'https://natpass.example',
      owner: 'unit-owner',
      deviceName: 'unit-device',
      deviceTokenSealed: sealed,
      autoStart: true,
      boundAt: Date.now(),
    }, null, 2))
    const relay = new OnenatRelay({
      dir,
      keys: provider,
      getLocalPort: () => 0,
      getMainPort: () => 0,
      startService: async () => ({ ok: true, message: 'unit' }),
      publicPathPrefix: '/api/v1',
      log: () => {},
    })
    await relay.restore()
    const st = await relay.status()
    assert.equal(st.bound, true, 'restore 后应恢复绑定态')
    assert.equal(st.owner, 'unit-owner')
    const raw = JSON.parse(await import('node:fs/promises').then(m => m.readFile(path.join(dir, 'onenat-relay', 'relay.json'), 'utf8')))
    assert.equal(raw.deviceTokenSealed, sealed, '设备令牌保持密文形态')
    assert.equal(raw.deviceTokenPlain, undefined, '不得落明文令牌')
    await relay.close()
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

// ---------- 设置页双标签 + CLI 包装 ----------

test('设置页：双 tablist + 中继片段 + 公网地址行 + curl 用 currentRelayApiUrl + cliName 文案', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('GET', '/settings/api-keys')
    assert.equal(res.status, 200)
    const html = res.text
    for (const marker of ['mainTab-basic', 'mainTab-relay', 'basicPanel', 'relayPanel', 'svcPublicRow', 'relayBridge', '公网中继', 'currentRelayApiUrl', 'claude-code-onenat']) {
      assert.ok(html.includes(marker), `设置页应含中继接线符号：${marker}`)
    }
  } finally { await h.close() }
})

test('claude-code-onenat CLI（离线 status）：bin 包装可用、数据目录隔离、不触网', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'ccwsonenat-cli-'))
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'server', 'onenat-cli.mjs'), 'status'], {
      env: { ...process.env, CCWS_DATA_DIR: dir },
      encoding: 'utf8',
      timeout: 30_000,
    })
    assert.match(out, /未绑定/, '离线 status 应提示未绑定并指向 login')
    assert.match(out, /claude-code-onenat login/, '提示应使用宿主 bin 名')
    assert.ok(!existsSync(path.join(dir, 'onenat-relay', 'relay.json')), 'status 不产生绑定记录')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
