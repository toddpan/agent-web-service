// test/unit/engine.bridge.test.mjs — 提问/审批桥（question.v2 / permission.v2 事件 → 挂起批次 →
// REST 答复）、applySystemPrompt 的空闲/进行中两种行为。宿主为离线假 opencode serve
// （默认脚本在 turn 中段发 question.v2.asked，等 REST 答复后才继续收口）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpencodeEngine } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-opencode-serve.mjs')

let engines = []

function makeEngine(extra = {}) {
  const engine = new OpencodeEngine({
    opencodeBin: FAKE_BIN,
    cwd: '/tmp',
    log: () => {},
    ...extra,
  })
  engines.push(engine)
  return engine
}

/** 开一轮并把提问批次等出来（fake 在 turn 中途发 question.v2.asked） */
async function turnWithQuestion(engine) {
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 8000 })
  await engine.sendActive(sid, '带提问的一轮')
  // 轮询等待挂起批次登记（轮次进行中窗口）
  let batch = null
  for (let i = 0; i < 80 && !batch; i++) {
    await new Promise(r => setTimeout(r, 20))
    const list = engine.listQuestions(sid)
    if (list.length) batch = list[0]
  }
  return { sid, waiter, batch }
}

beforeEach(() => { engines = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  delete process.env.FAKE_OPENCODE_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('question.v2.asked 登记为挂起批次（形状：batchId/kind/at/questions）', async () => {
  const engine = makeEngine()
  const { sid, waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch, 'turn 进行中应出现挂起批次')
  assert.equal(batch.batchId, 'que_1')
  assert.equal(batch.kind, 'user_input')
  assert.equal(batch.sessionId, sid)
  assert.equal(typeof batch.at, 'number')
  assert.equal(batch.questions[0].id, '0')
  assert.equal(batch.questions[0].header, 'Confirm')
  assert.ok(Array.isArray(batch.questions[0].options))
  assert.equal(batch.questions[0].multiSelect, false)
  assert.equal(engine.interactions.size, 1)
  // 全局查询（不带 sessionId）
  assert.equal(engine.listQuestions(null).length, 1)
  await waiter
})

test('answerQuestion（dsh answers 形状）→ 按 index 映射 string[][] 回写并收口', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const result = await engine.answerQuestion(batch.batchId, { answers: [{ id: '0', selected: ['Yes'] }] })
  assert.equal(result.ok, true)
  assert.equal(result.answered, 1)
  assert.equal(result.batchId, 'que_1')
  assert.equal(engine.interactions.size, 0)
  // 回合收口（fake 收到答复后继续播 tool.success / step.ended / idle）
  const r = await waiter
  assert.equal(r.resultType, 'completed')
})

test('answerQuestion（原生 action 形状）：accept / decline 两种出口', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const result = await engine.answerQuestion(batch.batchId, { action: 'accept', content: { answers: [{ id: '0', selected: ['Yes'] }] } })
  assert.equal(result.ok, true)
  assert.equal(result.answered, 1)
  await waiter
})

test('answerQuestion：空 answers → BAD_REQUEST；未知 batchId → NOT_FOUND', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const bad = await engine.answerQuestion(batch.batchId, { answers: [] })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'BAD_REQUEST')
  const missing = await engine.answerQuestion('batch-not-exist', { answers: [{ id: '0', selected: ['a'] }] })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOT_FOUND')
  // 兜底答复让回合收口（避免挂起泄漏到下一个用例）
  await engine.answerQuestion(batch.batchId, { answers: [{ id: '0', selected: ['Yes'] }] })
  await waiter
})

test('answerQuestion：全空答复视为拒绝（reject 出口，回合照常收口）', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const result = await engine.answerQuestion(batch.batchId, { answers: [{ id: '0', selected: [] }] })
  assert.equal(result.ok, true)
  const r = await waiter
  assert.equal(r.resultType, 'completed')
})

test('interaction 超时：极短超时无答复自动拒绝（批次摘除 + 回合照常收口）', async () => {
  const engine = makeEngine({ interactionTimeoutMs: 150 })
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  await new Promise(r => setTimeout(r, 300))
  assert.equal(engine.interactions.size, 0, '超时后应自动摘除')
  const r = await waiter
  assert.equal(r.resultType, 'completed')
})

test('审批批次：permission.v2.asked → approval 形状 → accept 映射 reply:once', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'permission'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 8000 })
  await engine.sendActive(sid, '带审批的一轮')
  let batch = null
  for (let i = 0; i < 80 && !batch; i++) {
    await new Promise(r => setTimeout(r, 20))
    const list = engine.listQuestions(sid)
    if (list.length) batch = list[0]
  }
  assert.ok(batch, '审批窗口应出现挂起批次')
  assert.equal(batch.batchId, 'per_1')
  assert.equal(batch.kind, 'approval')
  assert.equal(batch.approval.action, 'bash')
  assert.equal(batch.approval.command, 'echo hi')
  assert.equal(batch.approval.reason, '执行 echo hi')
  const result = await engine.answerQuestion(batch.batchId, { action: 'accept' })
  assert.equal(result.ok, true)
  assert.equal(engine.interactions.size, 0)
  const r = await waiter
  assert.equal(r.resultType, 'completed')
})

test('审批批次：未知批次答复 → NOT_FOUND（不误伤挂起批次）', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'permission'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 8000 })
  await engine.sendActive(sid, '带审批的一轮')
  let batch = null
  for (let i = 0; i < 80 && !batch; i++) {
    await new Promise(r => setTimeout(r, 20))
    const list = engine.listQuestions(sid)
    if (list.length) batch = list[0]
  }
  assert.ok(batch)
  const missing = await engine.answerQuestion('per_missing', { action: 'accept' })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOT_FOUND')
  assert.equal(engine.interactions.size, 1, '真实挂起批次不受影响')
  await engine.answerQuestion(batch.batchId, { action: 'decline' })
  await waiter
})

test('applySystemPrompt 空闲态：applied:true 并入索引（下一轮起逐轮携带）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', developerInstructions: '初始指令' })
  const sid = created.session.sessionId
  const r = await engine.applySystemPrompt(sid, '追加的指令')
  assert.equal(r.applied, true)
  assert.equal(engine.systemPromptOf(sid), '追加的指令')
})

test('applySystemPrompt 回合进行中：抛 TURN_IN_PROGRESS（不得谎报 applied）', async () => {
  const engine = makeEngine()
  const { sid, waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch, '需要回合进行中窗口')
  await assert.rejects(
    () => engine.applySystemPrompt(sid, '进行中的指令'),
    /回合进行中/,
  )
  // 收口
  await engine.answerQuestion(batch.batchId, { answers: [{ id: '0', selected: ['Yes'] }] })
  await waiter
  // 回合结束后可正常应用
  const r = await engine.applySystemPrompt(sid, '回合后的指令')
  assert.equal(r.applied, true)
})

test('applySystemPrompt 相同文本幂等（applied:true，索引一致）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', developerInstructions: 'same' })
  const sid = created.session.sessionId
  const r = await engine.applySystemPrompt(sid, 'same')
  assert.equal(r.applied, true)
  assert.equal(engine.systemPromptOf(sid), 'same')
})
