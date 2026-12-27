// test/unit/routes.port.test.mjs — PUT /api-keys/port 家族统一口径：
//   fixedPort=0 → 501 NOT_SUPPORTED；合法值 → 写 config.json + requiresRestart；
//   缺参/非法 → 400 BAD_REQUEST。走完整 HTTP 栈（harness + FakeEngine）。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

let h
afterEach(async () => { if (h) { await h.close(); h = null } })

test('PUT /api-keys/port：fixedPort=0 → 501 NOT_SUPPORTED（launchd 托管不可经接口停止）', async () => {
  h = await startHarness()
  const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 0 } })
  assert.equal(res.status, 501)
  assert.equal(res.json?.code, 'NOT_SUPPORTED')
  assert.match(String(res.json?.error), /不支持动态启停监听端口/)
})

test('PUT /api-keys/port：合法 fixedPort+bindIp → 200 落盘 config.json + requiresRestart（不改内存态）', async () => {
  h = await startHarness()
  const before = await h.call('GET', '/api-keys/service')
  const currentPort = before.json?.data?.port
  const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 4083, bindIp: '0.0.0.0' } })
  assert.equal(res.status, 200)
  assert.equal(res.json?.ok, true)
  assert.equal(res.json?.data?.requiresRestart, true)
  // data 用当前真实 serviceState（仍是监听中的旧端口），不谎报新端口
  assert.equal(res.json?.data?.port, currentPort, 'data.port 应为当前监听端口（重启前不变）')
  assert.match(String(res.json?.data?.message), /重启/)
  // 但 /system/status 也不变
  const status = await h.call('GET', '/system/status')
  assert.equal(status.json?.data?.port, currentPort)
  // config.json 已落盘新端口，重启后生效
  const written = JSON.parse(await readFile(path.join(h.dataDir, 'config.json'), 'utf-8'))
  assert.equal(written.port, 4083)
  assert.equal(written.bind, '0.0.0.0')
})

test('PUT /api-keys/port：只改 bindIp 也落盘', async () => {
  h = await startHarness()
  const res = await h.call('PUT', '/api-keys/port', { body: { bindIp: '127.0.0.1' } })
  assert.equal(res.status, 200)
  const written = JSON.parse(await readFile(path.join(h.dataDir, 'config.json'), 'utf-8'))
  assert.equal(written.bind, '127.0.0.1')
})

test('PUT /api-keys/port：缺参 → 400；非法 fixedPort/bindIp → 400', async () => {
  h = await startHarness()
  const empty = await h.call('PUT', '/api-keys/port', { body: {} })
  assert.equal(empty.status, 400)
  assert.equal(empty.json?.code, 'BAD_REQUEST')
  assert.match(String(empty.json?.error), /请求体需提供 fixedPort/)
  const badPort = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 70000 } })
  assert.equal(badPort.status, 400)
  assert.match(String(badPort.json?.error), /1024-65535/)
  const badBind = await h.call('PUT', '/api-keys/port', { body: { bindIp: '10.0.0.1' } })
  assert.equal(badBind.status, 400)
  assert.match(String(badBind.json?.error), /bindIp 仅支持/)
  const badPort2 = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 80.5 } })
  assert.equal(badPort2.status, 400)
})
