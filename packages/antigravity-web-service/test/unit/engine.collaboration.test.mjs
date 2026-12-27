// test/unit/engine.collaboration.test.mjs — 协作面退化形状：提问/审批桥（agy stream-json 无
// 交互应答通道 → 恒空批次 + NOT_FOUND）、systemPrompt 不支持（applied:false + 期望值记录）、
// 预设映射表完整性。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { AntigravityEngine, PRESETS, MODES } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-agy.mjs')

const WD = mkdtempSync(path.join(tmpdir(), 'agy-ws-wd-'))
const WD2 = mkdtempSync(path.join(tmpdir(), 'agy-ws-wd2-'))
let engines = []

function makeEngine(extra = {}) {
  const engine = new AntigravityEngine({
    agyBin: FAKE_BIN,
    cwd: mkdtempSync(path.join(tmpdir(), 'agy-ws-collab-')),
    dataDir: mkdtempSync(path.join(tmpdir(), 'agy-ws-collab-data-')),
    log: () => {},
    ...extra,
  })
  engines.push(engine)
  return engine
}

beforeEach(() => { engines = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  await new Promise(r => setTimeout(r, 50))
})

test('提问/审批桥退化：interactions 恒空，listQuestions 全局/按会话均空', async () => {
  const engine = makeEngine()
  const a = await engine.createSession({ workspacePath: WD })
  const b = await engine.createSession({ workspacePath: WD2 })
  assert.equal(engine.interactions.size, 0)
  assert.deepEqual(engine.listQuestions(a.session.sessionId), [])
  assert.deepEqual(engine.listQuestions(b.session.sessionId), [])
  assert.deepEqual(engine.listQuestions(), [])
})

test('answerQuestion：未知批次 NOT_FOUND；dsh answers 形状与原生 action 形状一致地 NOT_FOUND', async () => {
  const engine = makeEngine()
  for (const body of [{ action: 'accept' }, { answers: [{ id: 'q1', selected: ['a'] }] }]) {
    const r = engine.answerQuestion('batch-x', body)
    assert.equal(r.ok, false)
    assert.equal(r.code, 'NOT_FOUND')
  }
})

test('systemPrompt 退化：applySystemPrompt 返回 applied:false + reason；期望值仍记录', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const r = await engine.applySystemPrompt(sid, '期望提示词')
  assert.equal(r.applied, false)
  assert.ok(r.reason)
  assert.equal(engine.systemPrompts.get(sid), '期望提示词')
  assert.equal(engine.supportsSystemPrompt, false)
})

test('预设映射表：dsh/zcode 全别名齐备，agyMode 三值', async () => {
  for (const name of ['read-only', 'workspace-write', 'danger-full-access', 'full-access', 'full', 'acceptEdits', 'default', 'plan', 'bypassPermissions', 'yolo', 'build', 'edit']) {
    assert.ok(PRESETS.has(name), `预设 ${name} 应存在`)
    assert.ok(MODES.has(name))
    assert.ok(['plan', 'accept-edits', 'auto'].includes(PRESETS.get(name).agyMode))
  }
  assert.equal(PRESETS.get('plan').agyMode, 'plan')
  assert.equal(PRESETS.get('read-only').agyMode, 'plan')
  assert.equal(PRESETS.get('bypassPermissions').agyMode, 'auto')
  assert.equal(PRESETS.get('workspace-write').agyMode, 'accept-edits')
})
