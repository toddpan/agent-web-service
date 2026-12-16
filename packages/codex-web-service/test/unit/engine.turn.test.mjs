// test/unit/engine.turn.test.mjs — 会话创建/恢复、一轮对话事件进 ring、waitTurn 收口、
// 停滞看门狗、取消（turn/interrupt）、标题重命名、压缩。宿主为离线假 app-server。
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

beforeEach(() => { engines = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  delete process.env.FAKE_CODEX_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('createSession：thread/start 传 cwd/developerInstructions，session 投影同形', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', mode: 'read-only', developerInstructions: '你是测试助手' })
  assert.match(created.session.sessionId, /^thr_/)
  assert.equal(created.session.workspace.workspacePath, '/tmp/ws')
  assert.equal(created.requestedMode, 'read-only')
  assert.equal(engine.resolvePreset('read-only').sandbox, 'read-only')
  assert.equal(engine.systemPromptOf(created.session.sessionId), '你是测试助手')
  // fake 端确实收到了 developerInstructions（通过 thread/resume 兜底校验）
  const resumed = await engine.resumeSession({ sessionId: created.session.sessionId, developerInstructions: '新的指令' })
  assert.ok(resumed.thread)
  assert.equal(engine.systemPromptOf(created.session.sessionId), '新的指令')
})

test('resumeSession：未知线程报 not found（路由据此 404）', async () => {
  const engine = makeEngine()
  await assert.rejects(() => engine.resumeSession({ sessionId: 'thr_missing' }), /not found/)
})

test('waitTurn：先注册后发送，收集 text/tool/usage 并在 turn/completed 收口', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 6000 })
  await engine.sendActive(sid, '跑一轮')
  const result = await waiter
  assert.equal(result.content, 'Hello from fake codex')
  assert.equal(result.resultType, 'completed')
  assert.equal(result.stalled, false)
  assert.ok(result.usage)
  assert.equal(result.usage.inputTokens, 100)
  assert.equal(result.usage.cacheReadTokens, 40)
  assert.equal(result.usage.outputTokens, 25) // outputTokens + reasoningOutputTokens
  // ring 事件齐全
  const events = engine.ring.get(sid).events
  const types = events.map(e => e.type)
  assert.ok(types.includes('turn.started'))
  assert.ok(types.includes('model.streaming'))
  assert.ok(types.some(e => e === 'tool.updated'))
  assert.ok(types.includes('turn.completed'))
  // waitTurn 里的 toolCalls 也在事件流里（item/started → tool_call）
  const toolCall = events.find(e => e.type === 'model.streaming' && e.payload.kind === 'tool_call')
  assert.equal(toolCall.payload.toolName, 'commandExecution')
  assert.equal(toolCall.payload.input.command, 'echo hi')
})

test('停滞看门狗：无事件停滞超过 stallGap 时收口 stalled:true（不永久挂起）', async () => {
  process.env.FAKE_CODEX_SCRIPT = 'stall'
  const engine = makeEngine({ turnStallTimeoutMs: 200 })
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid) // 用引擎默认 stall 间隔（200ms）
  const t0 = Date.now()
  await engine.sendActive(sid, '卡住的一轮')
  const result = await waiter
  const elapsed = Date.now() - t0
  assert.equal(result.stalled, true)
  assert.ok(elapsed < 2000, `停滞收口应在秒级完成，实际 ${elapsed}ms`)
})

test('cancel：活动轮 turn/interrupt 携带 turnId；无活动轮 alreadyIdle', async () => {
  const engine = makeEngine({ turnStallTimeoutMs: 200 })
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  // 空闲态：alreadyIdle
  const idle = await engine.stopSession(sid)
  assert.equal(idle.alreadyIdle, true)
  // 活动轮（stall 脚本让回合挂住）：turn/started 到达后 activeTurnId 可用
  process.env.FAKE_CODEX_SCRIPT = 'stall'
  const waiter = engine.waitTurn(sid)
  await engine.sendActive(sid, '卡住')
  await new Promise(r => setTimeout(r, 150)) // 等 turn/started 进 ring
  const stop = await engine.stopSession(sid)
  assert.equal(stop.stopped, true)
  await waiter
})

test('renameSession：thread/name/set 原生生效并更新索引', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const r = await engine.renameSession(sid, '新标题')
  assert.ok(r)
  const list = await engine.listSessions({})
  const found = list.find(s => s.sessionId === sid)
  assert.equal(found.title, '新标题')
})

test('closeSession：thread/archive 成功；未知线程降级 unsubscribe 不抛错', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  await engine.closeSession(sid)
  assert.ok(!engine.ring.has(sid))
  // 未知线程：archive 失败 → unsubscribe 兜底 → 整体不抛
  await engine.closeSession('thr_missing')
})

test('compactSession：thread/compact/start 异步受理 + thread/compacted 通知进 ring', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const result = await engine.compactSession(sid)
  assert.equal(result.compact.state, 'accepted')
  const compacted = await new Promise(resolve => {
    engine.on('session-event', ev => { if (ev.type === 'thread.compacted') resolve(ev) })
    setTimeout(() => resolve(null), 1000)
  })
  assert.ok(compacted)
})

test('goal：thread/goal/set|get|clear 原生投影（dsh target 形状）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const set = await engine.goalAction(sid, 'set', '完成契约目标')
  assert.equal(set.goal.objective, '完成契约目标')
  assert.equal(set.goal.status, 'active')
  const show = await engine.goalAction(sid, 'show')
  assert.equal(show.goal.objective, '完成契约目标')
  const pause = await engine.goalAction(sid, 'pause')
  assert.equal(pause.goal.status, 'paused')
  const resume = await engine.goalAction(sid, 'resume')
  assert.equal(resume.goal.status, 'active')
  const clear = await engine.goalAction(sid, 'clear')
  assert.equal(clear.goal, null)
  assert.equal(clear.cleared, true)
})

test('计划模式：setPlanMode 记账，effectiveMode/resolvePreset 联动', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', mode: 'workspace-write' })
  const sid = created.session.sessionId
  assert.equal(engine.effectiveMode(sid), 'workspace-write')
  await engine.setPlanMode(sid, true)
  assert.equal(engine.effectiveMode(sid), 'plan')
  assert.equal(engine.modeState.get(sid).planEnabled, true)
  await engine.setPlanMode(sid, false)
  assert.equal(engine.effectiveMode(sid), 'workspace-write')
})

test('模型：modelCatalog/defaultModel/listProviders/setDefaultModel（config 写白名单键）', async () => {
  const engine = makeEngine()
  const catalog = await engine.modelCatalog()
  assert.ok(catalog.available.length >= 2)
  assert.equal(catalog.current.modelId, 'fake-gpt')
  assert.equal(catalog.current.providerId, 'fake-gateway')
  const dflt = await engine.defaultModel()
  assert.equal(dflt.model, 'fake-gpt')
  const providers = await engine.listProviders()
  assert.equal(providers[0].id, 'fake-gateway')
  assert.ok(!('settings' in providers[0]), 'providers 投影不带凭据/settings 字段')
  await engine.setDefaultModel({ provider: 'fake-gateway', model: 'fake-mini', effort: 'high' })
  const dflt2 = await engine.defaultModel()
  assert.equal(dflt2.model, 'fake-mini')
  assert.equal(dflt2.reasoningEffort, 'high')
})

test('会话级模型/推理档位：setModel/setEffort 记入索引', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  await engine.setModel(sid, 'fake-gateway', 'fake-mini')
  await engine.setEffort(sid, 'high')
  const detail = await engine.readSession(sid)
  assert.equal(detail.settings.model.current.modelId, 'fake-mini')
  assert.equal(detail.settings.model.current.options.reasoningLevel, 'high')
})
