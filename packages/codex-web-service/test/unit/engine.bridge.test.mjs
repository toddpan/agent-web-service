// test/unit/engine.bridge.test.mjs — 提问/审批挂起与答复桥（server→client 反向请求）、
// applySystemPrompt 的空闲/进行中两种行为。宿主为离线假 app-server（turn 中途发
// item/tool/requestUserInput，等答复后才收口）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CodexEngine } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-codex-app-server.mjs')

let engines = []

function makeEngine(extra = {}) {
  const engine = new CodexEngine({
    codexBin: FAKE_BIN,
    cwd: '/tmp',
    log: () => {},
    ...extra,
  })
  engines.push(engine)
  return engine
}

/** 开一轮并把反向请求等出来（fake 在 turn 中途发 requestUserInput） */
async function turnWithQuestion(engine) {
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 8000 })
  await engine.sendActive(sid, '带提问的一轮')
  // 轮询等待反向请求登记（轮次进行中窗口）
  let batch = null
  for (let i = 0; i < 50 && !batch; i++) {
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
  delete process.env.FAKE_CODEX_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('反向请求登记为挂起批次（questions 形状：batchId/kind/at/questions）', async () => {
  const engine = makeEngine()
  const { sid, waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch, 'turn 进行中应出现挂起批次')
  assert.match(batch.batchId, /^\d+$/)
  assert.equal(batch.kind, 'user_input')
  assert.equal(batch.sessionId, sid)
  assert.equal(typeof batch.at, 'number')
  assert.equal(batch.questions[0].id, 'q1')
  assert.equal(batch.questions[0].header, 'Confirm')
  assert.ok(Array.isArray(batch.questions[0].options))
  assert.equal(engine.interactions.size, 1)
  // 全局查询（不带 sessionId）
  assert.equal(engine.listQuestions(null).length, 1)
  await waiter
})

test('answerQuestion（dsh answers 形状）→ {answers:{q1:{answers:[...]}}} 回写并收口', async () => {
  const engine = makeEngine()
  const { sid, waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const result = engine.answerQuestion(batch.batchId, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  assert.equal(result.ok, true)
  assert.equal(result.answered, 1)
  assert.equal(engine.interactions.size, 0)
  // 回合收口（fake 收到答复后继续发 turn/completed）
  const r = await waiter
  assert.equal(r.resultType, 'completed')
})

test('answerQuestion（原生 action 形状）→ decline 映射', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const result = engine.answerQuestion(batch.batchId, { action: 'decline', reason: 'no' })
  assert.equal(result.ok, true)
  assert.equal(result.answered, 1) // action 形状按 1 条计
  await waiter
})

test('answerQuestion：空 answers → BAD_REQUEST；未知 batchId → NOT_FOUND', async () => {
  const engine = makeEngine()
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  const bad = engine.answerQuestion(batch.batchId, { answers: [] })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'BAD_REQUEST')
  const missing = engine.answerQuestion('batch-not-exist', { answers: [{ id: 'q1', selected: ['a'] }] })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'NOT_FOUND')
  // 兜底答复让回合收口（避免挂起泄漏到下一个用例）
  engine.answerQuestion(batch.batchId, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  await waiter
})

test('interaction 超时：10 分钟无答复自动 decline（用极短超时验证）', async () => {
  const engine = makeEngine({ interactionTimeoutMs: 150 })
  const { waiter, batch } = await turnWithQuestion(engine)
  assert.ok(batch)
  await new Promise(r => setTimeout(r, 250))
  assert.equal(engine.interactions.size, 0, '超时后应自动摘除')
  await waiter
})

test('applySystemPrompt 空闲态：resume 覆盖 developerInstructions（applied:true）', async () => {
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
  engine.answerQuestion(batch.batchId, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  await waiter
  // 回合结束后可正常应用
  const r = await engine.applySystemPrompt(sid, '回合后的指令')
  assert.equal(r.applied, true)
})

test('applySystemPrompt 相同文本幂等（createSession 已带 developerInstructions 时不重复 resume）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', developerInstructions: 'same' })
  const sid = created.session.sessionId
  const r = await engine.applySystemPrompt(sid, 'same')
  assert.equal(r.applied, true)
  assert.equal(engine.systemPromptOf(sid), 'same')
})
