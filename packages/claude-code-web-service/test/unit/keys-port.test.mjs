// keys-port.test.mjs — PUT /api-keys/port 单测（对齐 dsh api-keys.ts 的入参校验与状态码；
// 宿主语义：校验 → 写 <dataDir>/config.json → 重启生效）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

function readConfig(dataDir) {
  const file = path.join(dataDir, 'config.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : {}
}

test('PUT /api-keys/port 校验：空 body 400 / fixedPort 越界 400 / bindIp 非法 400（dsh 同文案语义）', async () => {
  const h = await startHarness()
  try {
    const empty = await h.call('PUT', '/api-keys/port', { body: {} })
    assert.equal(empty.status, 400)
    assert.equal(empty.json.code, 'BAD_REQUEST')
    const badPort = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 70000 } })
    assert.equal(badPort.status, 400)
    assert.equal(badPort.json.code, 'BAD_REQUEST')
    const lowPort = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 80 } })
    assert.equal(lowPort.status, 400)
    const strPort = await h.call('PUT', '/api-keys/port', { body: { fixedPort: '3082' } })
    assert.equal(strPort.status, 400, 'fixedPort 必须是 number 整数')
    const badBind = await h.call('PUT', '/api-keys/port', { body: { bindIp: '0.0.0.42' } })
    assert.equal(badBind.status, 400)
    assert.equal(badBind.json.code, 'BAD_REQUEST')
    assert.equal(readConfig(h.dataDir).port, undefined, '校验失败不得写配置')
  } finally { await h.close() }
})

test('PUT /api-keys/port fixedPort=0 → 501 NOT_SUPPORTED（三兄弟统一：进程托管常驻不可经接口停止）', async () => {
  const h = await startHarness()
  try {
    const stop = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 0 } })
    assert.equal(stop.status, 501)
    assert.equal(stop.json.code, 'NOT_SUPPORTED')
    assert.equal(stop.json.error, '当前运行环境不支持动态启停监听端口（本服务由 launchd/systemd 托管常驻，不支持通过接口停止；如需停用请停止托管服务）')
    assert.equal(readConfig(h.dataDir).port, undefined, '501 分支不得写配置')
    // dsh 文案形态：fixedPort=0 视为合法入参（不再 400）
    const zeroPlusBind = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 0, bindIp: '127.0.0.1' } })
    assert.equal(zeroPlusBind.status, 501, 'fixedPort=0 优先于 bindIp 判 501（不写配置）')
  } finally { await h.close() }
})

test('PUT /api-keys/port fixedPort=3457 → 200，config.json.port 落盘 + requiresRestart:true + message 说明重启', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 3457 } })
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.port, h.port, '重启前如实回报当前仍在监听的端口（不谎报新端口，与兄弟插件一致）')
    assert.equal(d.listeningPort, h.port)
    assert.equal(d.running, true)
    assert.equal(d.requiresRestart, true, '单进程固定端口服务：如实说明需重启生效')
    assert.match(String(d.message), /重启/)
    assert.match(String(d.message), /3457/, 'message 里说明新端口')
    // /system/status 与 /api-keys/service 在重启前同样如实回报旧端口
    const status = await h.call('GET', '/system/status')
    assert.equal(status.json.data.port, h.port)
    const svc = await h.call('GET', '/api-keys/service')
    assert.equal(svc.json.data.port, h.port)
    assert.equal(readConfig(h.dataDir).port, 3457, '端口应写入 <dataDir>/config.json')
  } finally { await h.close() }
})

test('PUT /api-keys/port bindIp=0.0.0.0 → config.json.bind 落盘；GET 兼容路由 ≡ /api-keys/service 形状', async () => {
  const h = await startHarness({ cfg: { port: 4567 } })
  try {
    const lan = await h.call('PUT', '/api-keys/port', { body: { bindIp: '0.0.0.0' } })
    assert.equal(lan.status, 200)
    assert.equal(readConfig(h.dataDir).bind, '0.0.0.0')
    assert.equal(readConfig(h.dataDir).port, undefined, '仅 bindIp 时不写 port')
    assert.match(String(lan.json.data.message), /局域网可达|0\.0\.0\.0/)
    const got = await h.call('GET', '/api-keys/port')
    const svc = await h.call('GET', '/api-keys/service')
    assert.equal(got.status, 200)
    assert.equal(typeof got.json.data.running, 'boolean')
    assert.equal(typeof svc.json.data.port, 'number')
  } finally { await h.close() }
})
