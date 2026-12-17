// test/unit/api-keys-port.test.mjs — PUT /api-keys/port 单测（dsh 兼容旧端点，家族统一口径）
// 语义：合法端口/bindIp → 写入 <dataDir>/config.json → 重启生效（launchd 托管，进程内无法
// 重挂监听）；fixedPort=0 → 501 NOT_SUPPORTED（无法经接口停止）；非法输入 400 BAD_REQUEST；
// 写盘失败 500 SERVICE_START_FAILED。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

test('PUT /api-keys/port 合法端口 → 200 + 写入 config.json + requiresRestart', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 32123 } })
    assert.equal(res.status, 200)
    assert.equal(res.json.ok, true)
    const d = res.json.data
    assert.equal(d.port, h.port, 'data 形状 = serviceState + message；重启前如实回报当前监听端口（不谎报新端口）')
    assert.equal(d.listeningPort, h.port)
    assert.equal(d.requiresRestart, true, '进程内未重新挂监听，必须如实标注需重启')
    assert.match(String(d.message), /重启|生效/)
    assert.match(String(d.message), /com\.pi\.webservice/, '重启指引应指向 pi 的 launchd 标签')
    // /system/status 与 /api-keys/service 在重启前同样如实回报旧端口
    const status = await h.call('GET', '/system/status')
    assert.equal(status.json.data.port, h.port)
    const svc = await h.call('GET', '/api-keys/service')
    assert.equal(svc.json.data.port, h.port)
    const fileCfg = JSON.parse(await readFile(path.join(h.dataDir, 'config.json'), 'utf8'))
    assert.equal(fileCfg.port, 32123, 'config.json 的 port 应写入新值')
  } finally { await h.close() }
})

test('PUT /api-keys/port 合法 bindIp → 写入 config.json 的 bind', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('PUT', '/api-keys/port', { body: { bindIp: '0.0.0.0' } })
    assert.equal(res.status, 200)
    const fileCfg = JSON.parse(await readFile(path.join(h.dataDir, 'config.json'), 'utf8'))
    assert.equal(fileCfg.bind, '0.0.0.0')
  } finally { await h.close() }
})

test('PUT /api-keys/port fixedPort=0 → 501 NOT_SUPPORTED（launchd 托管无法经接口停止，家族统一）', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 0 } })
    assert.equal(res.status, 501)
    assert.equal(res.json.code, 'NOT_SUPPORTED')
    assert.match(String(res.json.error), /不支持动态启停监听端口/)
    await assert.rejects(() => readFile(path.join(h.dataDir, 'config.json'), 'utf8'), { code: 'ENOENT' }, '501 分支不得写 config.json')
  } finally { await h.close() }
})

test('PUT /api-keys/port 非法输入 → 400 BAD_REQUEST（不写盘）', async () => {
  const h = await startHarness()
  try {
    for (const [body, why] of [
      [{ fixedPort: 70000 }, '端口越界'],
      [{ fixedPort: 80 }, '特权端口'],
      [{ fixedPort: '8080' }, '非整数类型'],
      [{}, '空 body'],
      [{ bindIp: '10.0.0.1' }, 'bindIp 仅支持回环/全网'],
    ]) {
      const res = await h.call('PUT', '/api-keys/port', { body })
      assert.equal(res.status, 400, `${why} 应 400`)
      assert.equal(res.json.code, 'BAD_REQUEST', `${why} code 应为 BAD_REQUEST`)
    }
    await assert.rejects(() => readFile(path.join(h.dataDir, 'config.json'), 'utf8'), { code: 'ENOENT' }, '非法输入不得写 config.json')
  } finally { await h.close() }
})

test('PUT /api-keys/port 写盘失败 → 500 SERVICE_START_FAILED', async () => {
  const h = await startHarness()
  try {
    // 把 config.json 变成目录，writeFileSync 必失败
    const { mkdir } = await import('node:fs/promises')
    await mkdir(path.join(h.dataDir, 'config.json'), { recursive: true })
    const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 30000 } })
    assert.equal(res.status, 500)
    assert.equal(res.json.code, 'SERVICE_START_FAILED')
  } finally { await h.close() }
})

test('GET /api-keys/port 兼容路由形状不变（≡ /api-keys/service；端口 = 实际监听端口）', async () => {
  const h = await startHarness()
  try {
    const port = await h.call('GET', '/api-keys/port')
    const service = await h.call('GET', '/api-keys/service')
    assert.equal(port.status, 200)
    assert.equal(port.json.data.running, true)
    assert.equal(port.json.data.port, h.port, '--port 0 随机端口时必须回报实际监听端口')
    assert.deepEqual(Object.keys(port.json.data).sort(), Object.keys(service.json.data).sort())
  } finally { await h.close() }
})
