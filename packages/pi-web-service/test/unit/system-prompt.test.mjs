// test/unit/system-prompt.test.mjs — 会话级 systemPrompt 接线单测（契约 3.1，pi 接线）
// 覆盖：路由存在性、共享模块接线（存储落盘 / POST 201 形状）、引擎钩子
// （supported=true 时 onApply 被调、抛错时 applied:false + reason、DELETE 触发 onDelete）、
// pi 引擎能力位（supportsSystemPrompt=true，生效手段 = --append-system-prompt 重启进程）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { startHarness } from '../harness.mjs'
import { PiRpcEngine } from '../../server/engine.mjs'

async function createSession(h, extra = {}) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, ...extra } })
  assert.equal(res.status, 201, `POST /sessions 应 201：${JSON.stringify(res.json)}`)
  return res.json.data
}

test('pi 真实引擎能力位：supportsSystemPrompt=true（CLI --append-system-prompt 进程启动注入）', async () => {
  // 构造引擎实例（不 spawn 子进程；reaper 定时器已 unref），能力位是实例字段
  const { mkdtemp } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const dataDir = await mkdtemp(`${tmpdir()}/pi-ws-engine-probe-`)
  const engine = new PiRpcEngine({ dataDir, piCli: '/nonexistent/pi-cli', log: () => {} })
  try {
    assert.equal(engine.supportsSystemPrompt, true)
    assert.equal(typeof engine.applySystemPrompt, 'function')
    assert.equal(typeof engine.clearSystemPrompt, 'function')
  } finally {
    await engine.shutdown()
  }
})

test('PUT/GET /sessions/:id/system-prompt 全语义（规范化、清空、误清空防护）', async () => {
  const h = await startHarness()
  try {
    const { sessionId } = await createSession(h)

    // 未提供 → 400 SYSTEM_PROMPT_REQUIRED（防误清空）
    const missing = await h.call('PUT', `/sessions/${sessionId}/system-prompt`, { body: {} })
    assert.equal(missing.status, 400)
    assert.equal(missing.json.code, 'SYSTEM_PROMPT_REQUIRED')

    // 规范化 + 落盘（FakeEngine 缺省 supported=false，PUT 仍 applied:true —— 与 dsh 同语义）
    const put = await h.call('PUT', `/sessions/${sessionId}/system-prompt`, { body: { systemPrompt: '  A\r\nB  ' } })
    assert.equal(put.status, 200)
    assert.equal(put.json.data.applied, true)
    assert.equal(put.json.data.cleared, false)
    assert.equal(put.json.data.systemPromptLength, 'A\nB'.length)

    // GET 读回全文（\r\n→\n + trim）
    const got = await h.call('GET', `/sessions/${sessionId}/system-prompt`)
    assert.equal(got.status, 200)
    assert.equal(got.json.data.systemPrompt, 'A\nB')

    // '' 清空
    const clear = await h.call('PUT', `/sessions/${sessionId}/system-prompt`, { body: { systemPrompt: '' } })
    assert.equal(clear.status, 200)
    assert.equal(clear.json.data.cleared, true)
    const reread = await h.call('GET', `/sessions/${sessionId}/system-prompt`)
    assert.equal(reread.json.data.systemPrompt, null)

    // 落盘文件确实是 dataDir/session-system-prompts.json（原子写、UTF-8 JSON）
    const raw = JSON.parse(await readFile(path.join(h.dataDir, 'session-system-prompts.json'), 'utf8'))
    assert.equal(raw.version, 1)
    assert.ok(Array.isArray(Object.keys(raw.prompts)))
  } finally { await h.close() }
})

test('supported=false 时 POST /sessions 的 systemPrompt 仍落盘为期望状态（applied:false + reason）', async () => {
  const h = await startHarness()
  try {
    assert.equal(h.engine.supportsSystemPrompt, false, 'FakeEngine 与契约夹具同口径：缺省关掉原生注入面')
    const created = await createSession(h, { systemPrompt: 'sp text' })
    assert.equal(created.systemPrompt.hasSystemPrompt, true)
    assert.equal(created.systemPrompt.systemPromptLength, 'sp text'.length)
    assert.equal(created.systemPromptApplied, false)
    assert.equal(typeof created.systemPrompt.reason, 'string')
    // 别名冲突不产生孤儿会话
    const before = (await h.call('GET', '/sessions')).json.data.length
    const conflict = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: 'a', appendSystemPrompt: 'b' } })
    assert.equal(conflict.status, 400)
    assert.equal(conflict.json.code, 'SYSTEM_PROMPT_CONFLICT')
    const after = (await h.call('GET', '/sessions')).json.data.length
    assert.equal(after, before)
  } finally { await h.close() }
})

test('supported=true 时引擎钩子被调（onApply）；抛错时 applied:false + reason', async () => {
  const h = await startHarness()
  try {
    const sp = h.app.ctx.systemPrompt
    sp.store.markSupported(true)

    // PUT：onApply 收到规范化后的文本
    const { sessionId } = await createSession(h)
    const put = await h.call('PUT', `/sessions/${sessionId}/system-prompt`, { body: { systemPrompt: ' hook me ' } })
    assert.equal(put.status, 200)
    assert.equal(put.json.data.applied, true)
    const applyCall = h.engine.fake.calls.find(c => c.method === 'applySystemPrompt')
    assert.ok(applyCall, 'engine.applySystemPrompt 应被调用')
    assert.equal(applyCall.args[0], sessionId)
    assert.equal(applyCall.args[1], 'hook me')

    // 引擎钩子抛错 → applied:false + reason（不得谎报，也不得让请求 5xx）
    h.engine.fake.failApplySystemPrompt = 'engine exploded'
    const failing = await h.call('PUT', `/sessions/${sessionId}/system-prompt`, { body: { systemPrompt: 'again' } })
    assert.equal(failing.status, 200)
    assert.equal(failing.json.data.applied, false)
    assert.equal(failing.json.data.reason, 'engine exploded')
    h.engine.fake.failApplySystemPrompt = null

    // POST /sessions 带 systemPrompt + supported=true → applied:true 且钩子被调
    const created = await createSession(h, { systemPrompt: 'create-time' })
    assert.equal(created.systemPromptApplied, true)
    assert.ok(h.engine.fake.calls.some(c => c.method === 'applySystemPrompt' && c.args[0] === created.sessionId && c.args[1] === 'create-time'))

    // DELETE 会话触发 onDelete（engine.clearSystemPrompt）并清掉存储
    const del = await h.call('DELETE', `/sessions/${created.sessionId}`)
    assert.equal(del.status, 200)
    assert.ok(h.engine.fake.calls.some(c => c.method === 'clearSystemPrompt' && c.args[0] === created.sessionId))
    const read = await h.call('GET', `/sessions/${created.sessionId}/system-prompt`)
    assert.equal(read.json.data.systemPrompt, null)
  } finally { await h.close() }
})
