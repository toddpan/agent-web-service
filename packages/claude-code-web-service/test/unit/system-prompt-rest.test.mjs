// system-prompt-rest.test.mjs — systemPrompt REST 接线单测（契约 3.1 的宿主 supported=true 分支）：
//   - 宿主能力位为 true 时 POST/PUT applied:true（引擎 onApply 收到规范化文本）；
//   - onApply 抛错（回合进行中）→ PUT applied:false + reason，落盘不受影响；
//   - DELETE 会话连带清理（store + 引擎文件钩子）；GET 详情回元数据。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startHarness } from '../harness.mjs'
import { FakeEngine } from '../fake-engine.mjs'

/** 能力位为 true 的引擎替身：记录 apply/clear 调用；turnBusy 置位时抛「回合进行中」 */
class PromptAwareEngine extends FakeEngine {
  constructor(opts = {}) {
    super(opts)
    this.turnBusy = new Set()
  }

  get supportsSystemPrompt() { return true }

  async applySystemPrompt(sessionId, text) {
    this.fake.calls.push({ method: 'applySystemPrompt', args: [sessionId, text] })
    if (this.turnBusy.has(sessionId)) {
      const e = new Error('当前回合进行中，追加系统提示将在下一回合起生效')
      e.code = 'TURN_ACTIVE'
      throw e
    }
  }

  clearSystemPrompt(sessionId) {
    this.fake.calls.push({ method: 'clearSystemPrompt', args: [sessionId] })
  }
}

test('supported=true：POST /sessions 带 systemPrompt → applied:true，引擎收到规范化文本', async () => {
  const h = await startHarness({ deps: { engine: new PromptAwareEngine() } })
  try {
    const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: '  A\r\nB  ' } })
    assert.equal(res.status, 201)
    assert.equal(res.json.data.systemPrompt.applied, true, '宿主支持且 onApply 成功 → applied:true')
    assert.equal(res.json.data.systemPrompt.supported, true)
    assert.equal(res.json.data.systemPrompt.systemPromptLength, 'A\nB'.length)
    assert.equal(res.json.data.systemPromptApplied, true)
    // 引擎建会话即收到首个 spawn 文本；onApply 收到规范化后的文本
    const create = h.engine.fake.calls.find(c => c.method === 'createSession')
    assert.equal(create.args[0].systemPrompt, 'A\nB')
    const apply = h.engine.fake.calls.find(c => c.method === 'applySystemPrompt')
    assert.ok(apply, 'onApply 钩子应被调用')
    assert.equal(apply.args[1], 'A\nB')
  } finally { await h.close() }
})

test('onApply 抛错（回合进行中）→ PUT applied:false + reason；store 已更新为期望状态', async () => {
  const h = await startHarness({ deps: { engine: new PromptAwareEngine() } })
  try {
    const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
    const sid = created.json.data.sessionId
    h.engine.turnBusy.add(sid)
    const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'next turn please' } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.applied, false, 'onApply 抛错 → applied 不得谎报 true')
    assert.match(String(res.json.data.reason), /当前回合进行中/)
    assert.equal(res.json.data.hasSystemPrompt, true, '文本已落盘为期望状态')
    h.engine.turnBusy.delete(sid)
    const put2 = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'retry' } })
    assert.equal(put2.json.data.applied, true, '空闲后重试应 applied:true')
  } finally { await h.close() }
})

test('DELETE 会话连带清理：store 清空 + 引擎 clearSystemPrompt 钩子被调用（幂等）', async () => {
  const h = await startHarness({ deps: { engine: new PromptAwareEngine() } })
  try {
    const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: 'to be cleaned' } })
    const sid = created.json.data.sessionId
    const del = await h.call('DELETE', `/sessions/${sid}`)
    assert.equal(del.status, 200)
    assert.ok(h.engine.fake.calls.some(c => c.method === 'clearSystemPrompt' && c.args[0] === sid), 'onDelete 钩子应触发引擎清理')
    const read = await h.call('GET', `/sessions/${sid}/system-prompt`)
    assert.equal(read.json.data.systemPrompt, null)
    assert.equal(read.json.data.hasSystemPrompt, false)
  } finally { await h.close() }
})

test('GET /sessions/:id 回 systemPrompt 元数据（不回全文）', async () => {
  const h = await startHarness({ deps: { engine: new PromptAwareEngine() } })
  try {
    const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: 'meta only' } })
    const sid = created.json.data.sessionId
    const res = await h.call('GET', `/sessions/${sid}`)
    assert.equal(res.status, 200)
    const sp = res.json.data.systemPrompt
    assert.equal(sp.supported, true)
    assert.equal(sp.hasSystemPrompt, true)
    assert.equal(sp.systemPromptLength, 'meta only'.length)
    assert.equal(sp.systemPrompt, undefined, '元数据不得携带全文')
    // supported=false 的夹具引擎（默认 FakeEngine）也要给 reason 且不谎报 applied
    const h2 = await startHarness()
    try {
      const c2 = await h2.call('POST', '/sessions', { body: { cwd: h2.dataDir, systemPrompt: 'x' } })
      assert.equal(c2.json.data.systemPrompt.supported, false)
      assert.equal(c2.json.data.systemPrompt.applied, false)
      assert.ok(String(c2.json.data.systemPrompt.reason).length > 0)
    } finally { await h2.close() }
  } finally { await h.close() }
})
