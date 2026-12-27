// test/unit/onenat.wiring.test.mjs — oneNat 接线单测（假 relay 注入，全程离线）：
// 路由挂载、deps 注入缝、listen() 后 restore、close() 时 relay.close、settings 页双标签。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'
import { FakeOnenatRelay } from '../fake-onenat.mjs'

let h
afterEach(async () => { if (h) { await h.close(); h = null } })

test('oneNat 11 条路由挂载：GET /onenat-relay → FakeOnenatRelay.status() 形状', async () => {
  h = await startHarness()
  const res = await h.call('GET', '/onenat-relay')
  assert.equal(res.status, 200)
  assert.equal(res.json?.ok, true)
  const d = res.json?.data
  assert.equal(d?.bound, false)
  assert.equal(d?.defaultServerUrl, 'https://natpass.yikaihui.com')
  assert.equal(d?.tunnel?.phase, 'stopped')
  // device/start → 不含 deviceCode 的 pendingAuth
  const dev = await h.call('POST', '/onenat-relay/device/start', { body: { name: 'wiring-test' } })
  assert.equal(dev.status, 200)
  assert.ok(dev.json?.data?.userCode)
  assert.equal(dev.json?.data?.deviceCode, undefined)
  // 本机同源临时令牌：回环直连（非 X-Forwarded-For）应 200
  const token = await h.call('GET', '/onenat-relay/local-token')
  assert.equal(token.status, 200)
  assert.ok(token.json?.data?.token)
})

test('deps.onenatRelay 注入缝：createApp 使用注入实例；close() 调 relay.close', async () => {
  const relay = new FakeOnenatRelay()
  h = await startHarness({ deps: { onenatRelay: relay } })
  assert.equal(h.app.ctx.onenatRelay, relay, 'ctx.onenatRelay 应为注入实例')
  await h.close()
  assert.equal(relay.calls.close, 1, 'close() 应调用 relay.close 一次')
  h = null
})

test('listen() 之后 relay.restore 被调用一次', async () => {
  const relay = new FakeOnenatRelay()
  h = await startHarness({ deps: { onenatRelay: relay } })
  // startHarness 内部已 listen → restore 已被调用
  assert.equal(relay.calls.restore, 1)
})

test('settings 页双标签：basicPanel/relayPanel/mainTab-* 齐全', async () => {
  h = await startHarness()
  const res = await h.call('GET', '/settings/api-keys')
  assert.equal(res.status, 200)
  const html = res.text
  assert.ok(html.includes('id="basicPanel"'), '应含 basicPanel')
  assert.ok(html.includes('id="relayPanel"'), '应含 relayPanel')
  assert.ok(html.includes('id="mainTab-basic"'), '应含基础服务 tab')
  assert.ok(html.includes('id="mainTab-relay"'), '应含 oneNat tab')
  assert.ok(html.includes('id="relayBridge"'), '基础服务页应含未绑定引导条')
  assert.ok(html.includes('id="svcPublicRow"'), '基础服务页应含公网地址行')
})
