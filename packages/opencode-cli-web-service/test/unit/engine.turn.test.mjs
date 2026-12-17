// test/unit/engine.turn.test.mjs — 会话创建/恢复、一轮对话事件进 ring、waitTurn 收口、
// 停滞看门狗、取消（interrupt）、旧面 systemPrompt 路径、标题重命名、归档关闭、压缩、
// 计划模式（agent 切换）、模型目录/默认模型、会话级模型与推理档位。宿主为离线假 opencode serve。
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

beforeEach(() => { engines = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  delete process.env.FAKE_OPENCODE_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('createSession：location/agent 入参，session 投影同形；read-only → plan agent', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', mode: 'read-only', developerInstructions: '你是测试助手' })
  assert.match(created.session.sessionId, /^ses_/)
  assert.equal(created.session.workspace.workspacePath, '/tmp/ws')
  assert.equal(created.requestedMode, 'read-only')
  assert.equal(engine.resolvePreset('read-only').agent, 'plan')
  assert.equal(engine.resolvePreset('read-only').sandbox, 'read-only')
  assert.equal(engine.systemPromptOf(created.session.sessionId), '你是测试助手')
  // 建会话时确实把 agent 传给了宿主（read-session 投影 agent=plan）
  const detail = await engine.readSession(created.session.sessionId)
  assert.equal(detail.projection.status, 'idle')
})

test('resumeSession：未知会话报 not found（路由据此 404）；已知会话登记并可携带 systemPrompt', async () => {
  const engine = makeEngine()
  await assert.rejects(() => engine.resumeSession({ sessionId: 'ses_missing' }), /not found/)
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const resumed = await engine.resumeSession({ sessionId: created.session.sessionId, developerInstructions: '新的指令' })
  assert.equal(resumed.sessionId, created.session.sessionId)
  assert.equal(engine.systemPromptOf(created.session.sessionId), '新的指令')
})

test('waitTurn：先注册后发送，收集 text/tool/usage 并在 turn.completed 收口', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 6000 })
  await engine.sendActive(sid, '跑一轮')
  const result = await waiter
  assert.equal(result.content, 'Hello from fake opencode')
  assert.equal(result.resultType, 'completed')
  assert.equal(result.stalled, false)
  assert.ok(result.usage)
  assert.equal(result.usage.inputTokens, 100)
  assert.equal(result.usage.cacheReadTokens, 40)
  assert.equal(result.usage.outputTokens, 20)
  assert.equal(result.usage.reasoningTokens, 5)
  // ring 事件齐全
  const events = engine.ring.get(sid).events
  const types = events.map(e => e.type)
  assert.ok(types.includes('turn.started'))
  assert.ok(types.includes('model.streaming'))
  assert.ok(types.includes('tool.updated'))
  assert.ok(types.includes('turn.completed'))
  // waitTurn 里的 toolCalls 也在事件流里（tool.called → tool_call）
  const toolCall = events.find(e => e.type === 'model.streaming' && e.payload.kind === 'tool_call')
  assert.equal(toolCall.payload.toolName, 'bash')
  assert.equal(toolCall.payload.input.command, 'echo hi')
  // 工具结果（tool.updated kind=result）
  const toolResult = events.find(e => e.type === 'tool.updated' && e.payload.kind === 'result')
  assert.equal(toolResult.payload.result.success, true)
  assert.equal(toolResult.payload.toolCallId, 'call_1')
})

test('旧面 systemPrompt 路径：带 systemPrompt 的会话走 message.* 事件族并回最终消息', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws', developerInstructions: '固定人设' })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 6000 })
  await engine.sendActive(sid, '旧面一轮')
  const result = await waiter
  assert.equal(result.content, 'Hello from fake opencode')
  assert.equal(result.resultType, 'completed')
  assert.equal(result.usage.inputTokens, 100)
  assert.equal(result.usage.cacheReadTokens, 40)
  assert.equal(result.usage.outputTokens, 20)
  // 旧面工具 part 也翻成 tool_call / tool.updated
  const events = engine.ring.get(sid).events
  const toolCall = events.find(e => e.type === 'model.streaming' && e.payload.kind === 'tool_call')
  assert.equal(toolCall.payload.toolName, 'bash')
  assert.ok(events.some(e => e.type === 'tool.updated' && e.payload.kind === 'result'))
  // 回合结束后可正常应用新 systemPrompt（证明 turn 已收口）
  const r = await engine.applySystemPrompt(sid, '回合后的指令')
  assert.equal(r.applied, true)
})

test('停滞看门狗：无事件停滞超过 stallGap 时收口 stalled:true（不永久挂起）', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'stall'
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

test('cancel：活动轮 interrupt 生效；无活动轮 alreadyIdle', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'stall'
  const engine = makeEngine({ turnStallTimeoutMs: 5000 })
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  // 空闲态：alreadyIdle
  const idle = await engine.stopSession(sid)
  assert.equal(idle.alreadyIdle, true)
  // 活动轮（stall 脚本让回合挂住）
  const waiter = engine.waitTurn(sid)
  await engine.sendActive(sid, '卡住')
  await new Promise(r => setTimeout(r, 150)) // 等 turn.started 进 ring
  const stop = await engine.stopSession(sid)
  assert.equal(stop.stopped, true)
  const result = await waiter
  assert.equal(result.resultType, 'interrupted')
})

test('renameSession：PATCH title 原生生效并更新索引', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const r = await engine.renameSession(sid, '新标题')
  assert.equal(r.name, '新标题')
  const list = await engine.listSessions({})
  const found = list.find(s => s.sessionId === sid)
  assert.equal(found.title, '新标题')
})

test('closeSession：原生归档（archived 过滤出列表）；未知会话幂等收口', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const r = await engine.closeSession(sid)
  assert.equal(r.closed, true)
  assert.equal(r.archived, true)
  assert.ok(!engine.ring.has(sid))
  const list = await engine.listSessions({})
  assert.ok(!list.some(s => s.sessionId === sid), '已归档会话默认不列')
  const archived = await engine.listSessions({ includeArchived: true })
  assert.ok(archived.some(s => s.sessionId === sid), 'includeArchived 时可见')
  // 未知会话：幂等收口不抛错
  await engine.closeSession('ses_missing')
})

test('compactSession：原生 compact 异步受理 + session.compacted 通知进 ring', async () => {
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

test('goal：opencode 无目标运行时——show 恒 null；未知会话 not found', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  const show = await engine.goalAction(sid, 'show')
  assert.equal(show.goal, null)
  await assert.rejects(() => engine.goalAction(sid, 'set', '目标'), /SERVICE_UNAVAILABLE|无长期目标运行时/)
  await assert.rejects(() => engine.goalAction('ses_missing', 'show'), /not found/)
})

test('计划模式：setPlanMode 切换原生 agent，effectiveMode/modeState 联动', async () => {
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

test('模型目录：/api/model + /api/provider 投影；current 回落到配置 model；providers 不带凭据字段', async () => {
  const engine = makeEngine()
  const catalog = await engine.modelCatalog()
  assert.ok(catalog.available.length >= 2)
  assert.equal(catalog.current.modelId, 'fake-gpt')
  assert.equal(catalog.current.providerId, 'fake-gateway')
  const gpt = catalog.available.find(m => m.ref.modelId === 'fake-gpt')
  assert.deepEqual(gpt.ref, { providerId: 'fake-gateway', modelId: 'fake-gpt' })
  assert.deepEqual(gpt.reasoning.levels.map(l => l.value), ['medium', 'high'])
  const dflt = await engine.defaultModel()
  assert.equal(dflt.model, 'fake-gpt')
  assert.equal(dflt.provider, 'fake-gateway')
  const providers = await engine.listProviders()
  assert.equal(providers[0].id, 'fake-gateway')
  assert.ok(!('settings' in providers[0]) && !('request' in providers[0]), 'providers 投影不带凭据/request 字段')
})

test('配置级默认模型：getDefaultModel 注入优先于宿主配置', async () => {
  const engine = makeEngine({ getDefaultModel: () => 'fake-gateway/fake-mini' })
  const catalog = await engine.modelCatalog()
  assert.equal(catalog.current.modelId, 'fake-mini')
  const dflt = await engine.defaultModel()
  assert.equal(dflt.model, 'fake-mini')
})

test('会话级模型/推理档位：setModel/setEffort 记入索引（宿主 model.switched 回流）', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: '/tmp/ws' })
  const sid = created.session.sessionId
  await engine.setModel(sid, 'fake-gateway', 'fake-mini')
  await engine.setEffort(sid, 'high')
  const detail = await engine.readSession(sid)
  assert.equal(detail.settings.model.current.modelId, 'fake-mini')
  assert.equal(detail.settings.model.current.options.reasoningLevel, 'high')
})

test('插件清单：/config plugin 数组 → file:// 与 npm 名摊平（family 命名见路由层）', async () => {
  const engine = makeEngine()
  const plugins = await engine.listPlugins()
  assert.deepEqual(plugins.map(p => p.name).sort(), ['fake-local', 'fake-npm-pkg'])
  const local = plugins.find(p => p.name === 'fake-local')
  assert.equal(local.sourcePath, '/tmp/fake-plugins/fake-local.js')
  assert.equal(local.marketplace, 'opencode-config')
})
