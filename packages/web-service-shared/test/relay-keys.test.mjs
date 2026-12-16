// oneNat Relay 的 keys 适配器：封印、托管 Key 幂等复用、吊销
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { createRelayKeyProvider, MANAGED_KEY_NAME } from '../src/relay-keys.mjs'
import { ApiKeyStore } from './fixture-keys-store.mjs'

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wss-relaykeys-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function setup(t) {
  const dataDir = await tempDir(t)
  const store = new ApiKeyStore(dataDir)
  store.ensureReady()
  const logs = []
  const keys = createRelayKeyProvider({ store, dataDir, log: (l, m) => logs.push(`${l} ${m}`) })
  return { dataDir, store, keys, logs }
}

test('sealSecret/openSecret：往返一致、密文含版本前缀、密钥文件 0600', async (t) => {
  const { dataDir, keys } = await setup(t)
  const sealed = await keys.sealSecret('ond-secret-token-123')
  assert.match(sealed, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/)
  assert.ok(!sealed.includes('ond-secret'))
  assert.equal(await keys.openSecret(sealed), 'ond-secret-token-123')
  const mode = (await stat(keys.sealKeyFile)).mode & 0o777
  assert.equal(mode, 0o600)
  assert.equal((await readFile(keys.sealKeyFile)).length, 32)
  // 同一明文两次封印密文不同（随机 IV），都能解开
  const again = await keys.sealSecret('ond-secret-token-123')
  assert.notEqual(sealed, again)
  assert.equal(await keys.openSecret(again), 'ond-secret-token-123')
  // 换数据目录（不同密钥）解不开
  const other = await tempDir(t)
  const keys2 = createRelayKeyProvider({ store: new ApiKeyStore(other), dataDir: other })
  assert.equal(await keys2.openSecret(sealed), undefined)
  void dataDir
})

test('sealSecret/openSecret：非法输入与篡改密文一律返回 undefined', async (t) => {
  const { keys } = await setup(t)
  assert.equal(await keys.sealSecret(''), undefined)
  assert.equal(await keys.sealSecret(123), undefined)
  assert.equal(await keys.openSecret(''), undefined)
  assert.equal(await keys.openSecret(null), undefined)
  assert.equal(await keys.openSecret('v2.a.b.c'), undefined)
  const sealed = await keys.sealSecret('hello')
  const parts = sealed.split('.')
  assert.equal(await keys.openSecret([...parts.slice(0, 3), 'AAAA'].join('.')), undefined) // 密文被改
  assert.equal(await keys.openSecret(['v1', parts[1], 'AAAA', parts[3]].join('.')), undefined) // tag 被改
})

test('ensureManagedApiKey：首次创建托管 Key 并开启鉴权；relay 记账后复用同一把', async (t) => {
  const { store, keys, dataDir } = await setup(t)
  await store.setAuthEnabled(false)
  const first = await keys.ensureManagedApiKey()
  assert.equal(typeof first.id, 'string')
  assert.ok(first.plaintext.length >= 16)
  assert.equal(store.getAuthEnabled(), true)
  const record = store.list().find(k => k.id === first.id)
  assert.equal(record.name, MANAGED_KEY_NAME)
  assert.equal(record.custom, false)
  assert.equal(record.managed, true)
  assert.equal(store.verifyDataToken(first.plaintext).ok, true)

  // 未记账时再次调用：没有已知 id → 会再建一把（relay 会在拿到 id 后立即记账，因此真实流程不会走到）
  const unaccounted = await keys.ensureManagedApiKey()
  assert.notEqual(unaccounted.id, first.id)

  // 记账后：恒复用记账的那把，不再新建
  await mkdir(path.join(dataDir, 'onenat-relay'), { recursive: true })
  await writeFile(keys.managedKeyFile, JSON.stringify({ id: first.id }))
  for (let i = 0; i < 3; i++) {
    const again = await keys.ensureManagedApiKey()
    assert.equal(again.id, first.id)
    assert.equal(again.plaintext, first.plaintext)
  }
  assert.equal(store.list().length, 2)
})

test('ensureManagedApiKey：记账的 Key 已被吊销/过期/自定义时重新建一把', async (t) => {
  const { store, keys, dataDir } = await setup(t)
  await mkdir(path.join(dataDir, 'onenat-relay'), { recursive: true })
  const a = await store.create({ name: MANAGED_KEY_NAME })
  await writeFile(keys.managedKeyFile, JSON.stringify({ id: a.view.id }))
  await store.revoke(a.view.id)
  const b = await keys.ensureManagedApiKey()
  assert.notEqual(b.id, a.view.id)

  await writeFile(keys.managedKeyFile, JSON.stringify({ id: b.id }))
  const custom = await store.create({ plaintext: 'custom-plaintext-key-123456' })
  await writeFile(keys.managedKeyFile, JSON.stringify({ id: custom.view.id }))
  const c = await keys.ensureManagedApiKey()
  assert.notEqual(c.id, custom.view.id)
})

test('revokeManagedKey：吊销托管 Key；未知/空 id 不抛错', async (t) => {
  const { store, keys, dataDir } = await setup(t)
  await mkdir(path.join(dataDir, 'onenat-relay'), { recursive: true })
  const created = await keys.ensureManagedApiKey()
  await keys.revokeManagedKey(created.id)
  assert.equal(store.list().find(k => k.id === created.id).status, 'revoked')
  assert.equal(store.verifyDataToken(created.plaintext).ok, false)
  await keys.revokeManagedKey('key-does-not-exist')
  await keys.revokeManagedKey('')
  await keys.revokeManagedKey(undefined)
  // 吊销后再 ensure：不复用已吊销的
  await writeFile(keys.managedKeyFile, JSON.stringify({ id: created.id }))
  const fresh = await keys.ensureManagedApiKey()
  assert.notEqual(fresh.id, created.id)
})

test('构造参数校验', () => {
  assert.throws(() => createRelayKeyProvider({ dataDir: '/tmp/x' }), /requires an ApiKeyStore/)
  assert.throws(() => createRelayKeyProvider({ store: { list() {} } }), /requires dataDir/)
})

