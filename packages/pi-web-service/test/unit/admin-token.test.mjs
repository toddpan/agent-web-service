// admin-token.test.mjs — 管理面 X-Admin-Token 强制校验（对齐 dsh 安全模型，含回环）
//
// 覆盖：伪/缺省令牌 → 401 ADMIN_UNAUTHORIZED；真实令牌（X-Admin-Token / Bearer）→ 放行；
// 跨源 → 403 FORBIDDEN_ORIGIN；x-forwarded-for 非回环 → 403 FORBIDDEN_REMOTE；
// 失败限流 → 429 RATE_LIMITED（短路，正确令牌也被拒）；admin-token 文件惰性落盘。
// 注意：限流器是模块级单例（按 IP 记账），429 用例必须放在最后一个测试。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { startHarness } from '../harness.mjs'

const FAKE_TOKEN = 'local-admin'

async function expectCode(promise, status, code) {
  const res = await promise
  assert.equal(res.status, status, `HTTP ${res.status} != ${status}: ${res.text?.slice(0, 200)}`)
  if (code) assert.equal(res.json?.code, code)
  return res
}

test('missing token on loopback POST /api-keys → 401 ADMIN_UNAUTHORIZED', async () => {
  const h = await startHarness()
  try {
    const res = await expectCode(
      h.call('POST', '/api-keys', { body: { name: 'no-token' }, adminAuth: false }),
      401, 'ADMIN_UNAUTHORIZED',
    )
    assert.match(String(res.json?.error || ''), /管理令牌|Admin Token/)
    assert.ok(String(res.json?.error || '').includes('admin-token'), '401 文案应提示 admin-token 文件路径')
  } finally {
    await h.close()
  }
})

test('first rejected admin request materializes the lazy admin-token file (hub bootstrap)', async () => {
  const h = await startHarness()
  try {
    await expectCode(h.call('GET', '/api-keys', { adminAuth: false }), 401, 'ADMIN_UNAUTHORIZED')
    assert.ok(existsSync(join(h.dataDir, 'admin-token')), '被拒请求后 admin-token 文件应已落盘（hub 重读重试的依据）')
    const token = readFileSync(join(h.dataDir, 'admin-token'), 'utf-8').trim()
    assert.match(token, /^[0-9a-f]{48}$/, 'admin-token 应为 48 hex')
  } finally {
    await h.close()
  }
})

test('fake token local-admin on loopback POST /api-keys → 401', async () => {
  const h = await startHarness()
  try {
    await expectCode(
      h.call('POST', '/api-keys', { body: { name: 'fake' }, adminAuth: false, headers: { 'x-admin-token': FAKE_TOKEN } }),
      401, 'ADMIN_UNAUTHORIZED',
    )
  } finally {
    await h.close()
  }
})

test('real token via X-Admin-Token header → POST /api-keys 201', async () => {
  const h = await startHarness()
  try {
    const res = await h.call('POST', '/api-keys', { body: { name: 'hdr-token' } })
    assert.equal(res.status, 201)
    assert.ok(res.json?.data?.plaintext, '创建成功应返回明文')
    assert.match(String(res.json?.data?.plaintext || ''), /^piws_[0-9a-f]{48}$/)
  } finally {
    await h.close()
  }
})

test('real token via Authorization: Bearer → GET /api-keys 200', async () => {
  const h = await startHarness()
  try {
    const token = h.adminHeaders()['x-admin-token']
    assert.ok(token, 'adminHeaders 应返回真实令牌')
    const res = await h.call('GET', '/api-keys', { adminAuth: false, headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    assert.equal(res.json?.ok, true)
    assert.ok(Array.isArray(res.json?.data?.keys))
  } finally {
    await h.close()
  }
})

test('cross-origin request → 403 FORBIDDEN_ORIGIN', async () => {
  const h = await startHarness()
  try {
    await expectCode(
      h.call('POST', '/api-keys', { body: { name: 'x' }, adminAuth: false, headers: { origin: 'https://evil.example' } }),
      403, 'FORBIDDEN_ORIGIN',
    )
  } finally {
    await h.close()
  }
})

test('spoofed x-forwarded-for (non-loopback) → 403 FORBIDDEN_REMOTE', async () => {
  const h = await startHarness()
  try {
    const token = h.adminHeaders()['x-admin-token']
    await expectCode(
      h.call('POST', '/api-keys', {
        body: { name: 'x' }, adminAuth: false,
        headers: { 'x-admin-token': token, 'x-forwarded-for': '10.0.0.7' },
      }),
      403, 'FORBIDDEN_REMOTE',
    )
  } finally {
    await h.close()
  }
})

test('model-config shares the same admin gate (wrong token → 401)', async () => {
  const h = await startHarness()
  try {
    await expectCode(
      h.call('GET', '/model-config/inspect', { adminAuth: false, headers: { 'x-admin-token': FAKE_TOKEN } }),
      401, 'ADMIN_UNAUTHORIZED',
    )
  } finally {
    await h.close()
  }
})
// 限流（429）用例独立成文件：admin-token-limiter.test.mjs —— 失败记账为模块级单例，
// 必须在干净进程里从 0 起算才能精确触达「10 次失败 → 第 11 次短路 429」的边界。
