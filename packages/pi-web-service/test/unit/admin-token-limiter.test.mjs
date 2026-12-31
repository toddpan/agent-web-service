// admin-token-limiter.test.mjs — 管理令牌失败限流（对齐 dsh：10 次/60s → 短路 429）
//
// 独立成文件的原因：adminFailLimiter 是模块级单例（按 IP 记账），admin-token.test.mjs
// 的负路径用例已经消耗了失败额度；本文件在干净进程里从 0 起算，精确触达边界：
// 第 1~10 次失败逐个 401（第 10 次的 isLimited 检查发生在其记账之前），第 11 次起
// 即使携带正确令牌也短路 429 RATE_LIMITED（不给暴力试探保留反馈回路）。
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { startHarness } from '../harness.mjs'

test('10 consecutive failed token attempts trip the limiter; the 11th short-circuits 429', async () => {
  const h = await startHarness()
  try {
    for (let i = 0; i < 10; i++) {
      const res = await h.call('POST', '/api-keys', {
        body: { name: `rl-${i}` },
        adminAuth: false,
        headers: { 'x-admin-token': `wrong-${i}` },
      })
      assert.equal(res.status, 401, `第 ${i + 1} 次失败应仍为 401（阈值内）`)
      assert.equal(res.json?.code, 'ADMIN_UNAUTHORIZED')
    }
    // 阈值已满：正确令牌也被短路拒绝
    const limited = await h.call('GET', '/api-keys')
    assert.equal(limited.status, 429)
    assert.equal(limited.json?.code, 'RATE_LIMITED')
    assert.match(String(limited.json?.error || ''), /retry later/)
  } finally {
    await h.close()
  }
})
