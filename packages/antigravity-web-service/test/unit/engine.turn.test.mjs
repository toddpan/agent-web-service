// test/unit/engine.turn.test.mjs — 会话创建/恢复、一轮对话事件进 ring、waitTurn 收口、
// 停滞看门狗、标题重命名、归档关闭、压缩、计划模式（--mode 切换）、模型目录/默认模型、
// 会话级模型与推理档位、插件清单。宿主为离线假 agy（test/fixtures/fake-agy.mjs）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { AntigravityEngine, MODES, EFFORTS } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-agy.mjs')

const WD = mkdtempSync(path.join(tmpdir(), 'agy-ws-wd-'))
let engines = []

function makeEngine(extra = {}) {
  const engine = new AntigravityEngine({
    agyBin: FAKE_BIN,
    cwd: mkdtempSync(path.join(tmpdir(), 'agy-ws-unit-')),
    dataDir: mkdtempSync(path.join(tmpdir(), 'agy-ws-unit-data-')),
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
  delete process.env.FAKE_AGY_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('createSession：登记 index/modeState，投影同形；read-only → plan 模式', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD, mode: 'read-only', developerInstructions: '你是测试助手' })
  assert.match(created.session.sessionId, /^sess_agy_/)
  assert.equal(created.session.workspace.workspacePath, WD)
  assert.equal(created.requestedMode, 'read-only')
  assert.equal(engine.resolvePreset('read-only').agyMode, 'plan')
  assert.equal(engine.resolvePreset('read-only').sandbox, 'read-only')
  // agy 无 system prompt 注入通道：仅记录期望值，systemPromptOf 恒 ''
  assert.equal(engine.systemPromptOf(created.session.sessionId), '')
  assert.equal(engine.supportsSystemPrompt, false)
  const detail = await engine.readSession(created.session.sessionId)
  assert.equal(detail.projection.status, 'idle')
  assert.equal(detail.settings.permission.mode, 'read-only')
})

test('resumeSession：未知会话报 not found（路由据此 404）；已知会话登记', async () => {
  const engine = makeEngine()
  await assert.rejects(() => engine.resumeSession({ sessionId: 'sess_agy_unknown' }), /not found/)
  const created = await engine.createSession({ workspacePath: WD })
  await engine.resumeSession({ sessionId: created.session.sessionId })
  assert.ok(engine.ring.has(created.session.sessionId))
})

test('send + waitTurn：normal 轮全链路（turn.started → text_delta → turn.usage → turn.completed）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const events = []
  engine.on('session-event', ev => { if (ev.sessionId === sid) events.push(ev) })
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'world')
  const result = await waiter
  assert.equal(result.resultType, 'completed')
  assert.match(result.content, /Hello from fake agy world/)
  assert.ok(result.usage)
  assert.ok(result.usage.inputTokens >= 100)
  assert.equal(result.stalled, false)
  const types = events.map(e => e.type)
  assert.ok(types.includes('turn.started'))
  assert.ok(types.includes('model.streaming'))
  assert.ok(types.includes('turn.usage'))
  assert.ok(types.includes('turn.completed'))
  // ring 已进事件；events() 可读回
  const store = await engine.events(sid, {})
  assert.ok(store.events.length >= 3)
  // agy conversation id 已回填 index
  assert.match(engine.index.get(sid).agyId, /^[0-9a-f-]{36}$/)
})

test('send 多轮复用同一进程；sendActive 对未知会话重试后仍 404', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter1 = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'one')
  assert.match((await waiter1).content, /one/)
  const waiter2 = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'two')
  assert.match((await waiter2).content, /two/)
  assert.ok(engine.sessions.get(sid)?.alive, '多轮后进程应仍存活')
  await assert.rejects(() => engine.sendActive('sess_agy_missing', 'x'), /not found/)
})

test('tool 场景：tool_call + tool.updated 进 ring，waitTurn 收集 toolCalls', async () => {
  process.env.FAKE_AGY_SCRIPT = 'tool'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'read it')
  const result = await waiter
  assert.equal(result.resultType, 'completed')
  assert.equal(result.toolCalls.length, 1)
  assert.equal(result.toolCalls[0].name, 'read_file')
  assert.deepEqual(result.toolCalls[0].arguments, { Path: '/tmp/x' })
  assert.match(result.toolCalls[0].result, /2 bytes/)
  const ring = (await engine.events(sid, {})).events
  assert.ok(ring.some(e => e.type === 'model.streaming' && e.payload.kind === 'tool_call'))
  assert.ok(ring.some(e => e.type === 'tool.updated' && e.payload.kind === 'result'))
})

test('error 场景：result ERROR → turn.failed 收口 + error 事件', async () => {
  process.env.FAKE_AGY_SCRIPT = 'error'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'boom')
  const result = await waiter
  assert.equal(result.resultType, 'error')
  const ring = (await engine.events(sid, {})).events
  const failed = ring.find(e => e.type === 'turn.failed')
  assert.ok(failed, '应有 turn.failed')
  assert.match(failed.payload.error, /fake failure/)
})

test('停滞看门狗：stall 脚本下 waitTurn 以 stalled:true 收口', async () => {
  process.env.FAKE_AGY_SCRIPT = 'stall'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 400 })
  await engine.send(sid, 'hang')
  const result = await waiter
  assert.equal(result.stalled, true)
  await new Promise(r => setTimeout(r, 300))
  assert.equal(engine.state.get(sid)?.turn, undefined, '看门狗后回合应收口')
})

test('stopSession：SIGINT → fake result INTERRUPTED → interrupted 收口', async () => {
  process.env.FAKE_AGY_SCRIPT = 'stall' // 发出 user_input 后静默，保证取消窗口
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 15000 })
  await engine.send(sid, 'to be cancelled')
  await new Promise(r => setTimeout(r, 150))
  const stopped = await engine.stopSession(sid)
  assert.equal(stopped.stopped, true)
  const result = await waiter
  assert.equal(result.resultType, 'interrupted')
})

test('renameSession / closeSession（归档）/ listSessions 过滤', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const renamed = await engine.renameSession(sid, 'My Session')
  assert.equal(renamed.name, 'My Session')
  assert.equal((await engine.listSessions({})).length, 1)
  await engine.closeSession(sid)
  assert.equal((await engine.listSessions({})).length, 0)
  assert.equal((await engine.listSessions({ includeArchived: true })).length, 1)
  // 重复关闭幂等
  const again = await engine.closeSession(sid)
  assert.equal(again.closed, true)
})

test('compactSession：受理形状；goalAction：show→null，set→501', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const compact = await engine.compactSession(sid, '')
  assert.equal(compact.compact.state, 'accepted')
  assert.deepEqual(await engine.goalAction(sid, 'show'), { goal: null })
  await assert.rejects(() => engine.goalAction(sid, 'set', 'x'), e => e.code === 'SERVICE_UNAVAILABLE')
})

test('setMode / setPlanMode：预设校验 + plan 开合 + modeState 投影', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  assert.ok(MODES.has('workspace-write') && MODES.has('plan') && MODES.has('bypassPermissions'))
  await assert.rejects(() => engine.setMode(sid, 'nope'), e => e.code === 'INVALID_PARAMS')
  await engine.setMode(sid, 'plan')
  assert.equal(engine.effectiveMode(sid), 'plan')
  await engine.setPlanMode(sid, false)
  assert.equal(engine.effectiveMode(sid), 'workspace-write')
})

test('模型目录：live 解析 tab 清单；defaultModel 回落目录；会话级 setModel/setEffort 换档位后缀', async () => {
  const engine = makeEngine()
  const { available, current } = await engine.modelCatalog()
  assert.equal(available.length, 2)
  assert.equal(available[0].ref.providerId, 'antigravity')
  assert.equal(available[0].ref.modelId, 'fake-model-low')
  assert.equal(available[0].label, 'Fake Model (Low)')
  assert.equal(current?.modelId, 'fake-model-low') // 无 cfg/无 settings 匹配 → 目录首个
  const dm = await engine.defaultModel()
  assert.equal(dm.provider, 'antigravity')
  assert.equal(dm.model, 'fake-model-low')
  assert.deepEqual(await engine.listProviders(), [{ id: 'antigravity', displayName: 'Antigravity', canEdit: false }])
  // 服务配置 defaultModel 优先
  const engine2 = makeEngine({ getDefaultModel: () => 'antigravity/fake-model-high' })
  const dm2 = await engine2.defaultModel()
  assert.equal(dm2.model, 'fake-model-high')
  const cur2 = await engine2.modelCatalog()
  assert.equal(cur2.current.modelId, 'fake-model-high')
  // 会话级模型/档位
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  await engine.setModel(sid, 'antigravity', 'fake-model-high')
  assert.equal(engine.index.get(sid).model, 'fake-model-high')
  assert.equal(engine.index.get(sid).effort, 'high') // id 内嵌档位顺带写入
  await engine.setEffort(sid, 'low')
  assert.equal(engine.index.get(sid).model, 'fake-model-low')
  await assert.rejects(() => engine.setEffort(sid, 'ultra'), e => e.code === 'INVALID_PARAMS')
})

test('listPlugins：`plugin list --json` 投影；提问桥退化形状', async () => {
  const engine = makeEngine()
  const plugins = await engine.listPlugins()
  assert.equal(plugins.length, 1)
  assert.equal(plugins[0].name, 'fake-plugin')
  assert.equal(plugins[0].sourcePath, '/tmp/fake-plugin')
  // 提问桥（agy stream-json 无交互应答通道）：恒空 + NOT_FOUND
  const created = await engine.createSession({ workspacePath: WD })
  assert.deepEqual(engine.listQuestions(created.session.sessionId), [])
  const ans = engine.answerQuestion('nope', { action: 'accept' })
  assert.equal(ans.ok, false)
  assert.equal(ans.code, 'NOT_FOUND')
  assert.ok(EFFORTS.has('xhigh'))
})

test('createSession 带 model/effort 入参写入 meta（下次 spawn 生效）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD, model: { model: 'fake-model-high' }, effort: 'xhigh' })
  const sid = created.session.sessionId
  assert.equal(engine.index.get(sid).model, 'fake-model-high')
  assert.equal(engine.index.get(sid).effort, 'xhigh')
})
