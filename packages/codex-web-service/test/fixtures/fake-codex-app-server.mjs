#!/usr/bin/env -S node
// fixtures/fake-codex-app-server.mjs — 假 `codex app-server`（stdio 逐行 JSON-RPC），离线单测用。
//
// 被 node --test 当作测试文件发现执行时立即退出（Node 26 会把 test/ 下所有 .mjs 都当测试文件）。
// 区分方式不用 NODE_TEST_CONTEXT（环境变量会被测试进程 spawn 的子进程继承，引擎拉起本夹具时也在），
// 而看 argv：引擎 spawn 时固定带 'app-server' 参数；测试运行器直接执行本文件时没有任何参数。
if (!process.argv.includes('app-server')) process.exit(0)
//
// 实现方法面：
//   initialize / thread/start|resume|list|read|name/set|archive|unsubscribe|compact/start
//   thread/goal/get|set|clear / turn/start / turn/interrupt
//   model/list / modelProvider/list / config/read / config/value/write
//   skills/list / plugin/list
// 以及一个反向请求 item/tool/requestUserInput（turn/start 场景触发，等待客户端答复）。
//
// 行为脚本（环境变量控制）：
//   FAKE_CODEX_SCRIPT=stall   —— turn/start 后不发任何事件（验证停滞看门狗）
//   FAKE_CODEX_SCRIPT=crash   —— initialize 后立即退出 code=1（验证引擎重启）
//   FAKE_CODEX_SCRIPT=slowinit —— initialize 延迟 200ms 才应答（验证握手等待）
//   默认                      —— turn/start 吐出完整一轮通知流
//
// turn/start 场景在收到 item/tool/requestUserInput 答复前不发 turn/completed，
// 借此让单测能在「回合进行中」窗口验证提问桥与 applySystemPrompt 的拒绝路径。
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const SCRIPT = process.env.FAKE_CODEX_SCRIPT || ''
const threads = new Map() // threadId -> {cwd, name, model, turns:[]}
const configStore = { model: 'fake-gpt', model_provider: 'fake-gateway', model_reasoning_effort: 'medium' }
let nextId = 100
const pendingReverse = new Map() // 服务端→客户端挂起请求（requestUserInput）

const send = obj => {
  process.stdout.write(JSON.stringify(obj) + '\n')
}
const reply = (id, result) => send({ id, result })
const replyError = (id, code, message) => send({ id, error: { code, message } })
const notify = (method, params) => send({ method, params })
const sleep = ms => new Promise(r => setTimeout(r, ms))

function makeThread(params) {
  const id = `thr_${randomUUID().slice(0, 8)}`
  const t = {
    id,
    cwd: params.cwd,
    name: null,
    model: params.model || configStore.model,
    modelProvider: params.modelProvider || configStore.model_provider,
    developerInstructions: params.developerInstructions || '',
    approvalPolicy: params.approvalPolicy || null,
    sandbox: params.sandbox || null,
    createdAt: Math.floor(Date.now() / 1000),
    updatedAt: Math.floor(Date.now() / 1000),
    activeTurnId: null,
    goal: null,
    compacted: 0,
  }
  threads.set(id, t)
  return t
}

function threadView(t) {
  return {
    id: t.id,
    sessionId: t.id,
    cwd: t.cwd,
    name: t.name,
    preview: t.name || 'preview',
    model: t.model,
    modelProvider: t.modelProvider,
    reasoningEffort: configStore.model_reasoning_effort,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    turns: [],
  }
}

/** 一轮完整通知流：turn/started → item/started(commandExecution) → agentMessage/delta×N
 *  → item/completed → （可选 requestUserInput 反向请求）→ turn/completed(usage) */
async function playTurn(t, params) {
  const turnId = `turn_${randomUUID().slice(0, 8)}`
  t.activeTurnId = turnId
  notify('turn/started', { threadId: t.id, turn: { id: turnId, status: 'inProgress' } })
  await sleep(5)
  const itemId = 'item_exec_1'
  notify('item/started', { threadId: t.id, turnId, item: { id: itemId, type: 'commandExecution', command: 'echo hi', cwd: t.cwd, status: 'inProgress' } })
  await sleep(5)
  for (const chunk of ['Hello', ' from', ' fake', ' codex']) {
    notify('item/agentMessage/delta', { threadId: t.id, turnId, itemId: 'item_msg_1', delta: chunk })
    await sleep(5)
  }
  notify('item/completed', { threadId: t.id, turnId, item: { id: itemId, type: 'commandExecution', command: 'echo hi', aggregatedOutput: 'hi\n', status: 'completed', exitCode: 0 }, completedAtMs: Date.now() })
  // 反向请求：等客户端答复后再收口（空答复/超时由客户端逻辑负责）
  if (SCRIPT !== 'stall') {
    const reqId = ++nextId
    pendingReverse.set(reqId, { threadId: t.id, turnId })
    send({ id: reqId, method: 'item/tool/requestUserInput', params: { isBlocking: true, itemId: 'item_q_1', threadId: t.id, turnId, questions: [{ id: 'q1', header: 'Confirm', question: '继续吗？', options: [{ label: 'Yes', description: 'go' }, { label: 'No', description: 'stop' }] }] } })
    await sleep(2500) // 等答复；正常情况下客户端会先回，这里只是兜底
    if (pendingReverse.has(reqId)) pendingReverse.delete(reqId)
  }
  t.activeTurnId = null
  t.updatedAt = Math.floor(Date.now() / 1000)
  notify('thread/tokenUsage/updated', { threadId: t.id, turnId, tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, cacheWriteInputTokens: 0, outputTokens: 20, reasoningOutputTokens: 5, totalTokens: 165 }, last: { inputTokens: 100 }, modelContextWindow: 200000 } })
  notify('turn/completed', { threadId: t.id, turn: { id: turnId, status: 'completed', durationMs: 42, items: [] } })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', async line => {
  let msg
  try { msg = JSON.parse(line) } catch { return }
  // 客户端对反向请求的答复（有 id 无 method）：清掉挂起，供 playTurn 继续收口
  if (msg.id !== undefined && !msg.method && !msg.error) {
    if (pendingReverse.has(msg.id)) pendingReverse.delete(msg.id)
    return
  }
  // 通知（无 id）：initialized
  if (msg.method && msg.id === undefined) return // initialized 等：忽略
  if (msg.id === undefined) return
  const { id, method, params = {} } = msg
  switch (method) {
    case 'initialize': {
      if (SCRIPT === 'slowinit') await sleep(200)
      if (SCRIPT === 'crash') {
        await sleep(50)
        process.exit(1)
      }
      reply(id, { userAgent: 'fake-codex/0.0.0', codexHome: '/tmp/fake-codex-home', platformFamily: 'unix', platformOs: 'test' })
      return
    }
    case 'thread/start': {
      const t = makeThread(params)
      notify('thread/started', { threadId: t.id })
      reply(id, { thread: threadView(t), approvalPolicy: t.approvalPolicy, cwd: t.cwd, model: t.model, modelProvider: t.modelProvider })
      return
    }
    case 'thread/resume': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      if (params.developerInstructions !== undefined) t.developerInstructions = params.developerInstructions
      reply(id, { thread: threadView(t) })
      return
    }
    case 'thread/list': {
      if (SCRIPT === 'hang') return // 永不应答：请求超时用例
      const data = [...threads.values()].sort((a, b) => b.updatedAt - a.updatedAt)
      reply(id, { data: data.map(threadView), backwardsCursor: null, nextCursor: null })
      return
    }
    case 'thread/read': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      reply(id, { thread: threadView(t) })
      return
    }
    case 'thread/name/set': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      t.name = params.name
      t.updatedAt = Math.floor(Date.now() / 1000)
      notify('thread/name/updated', { threadId: t.id, threadName: t.name })
      reply(id, { applied: true })
      return
    }
    case 'thread/archive': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      threads.delete(params.threadId)
      notify('thread/archived', { threadId: params.threadId })
      reply(id, {})
      return
    }
    case 'thread/unsubscribe': {
      threads.delete(params.threadId)
      reply(id, {})
      return
    }
    case 'thread/compact/start': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      t.compacted += 1
      setTimeout(() => notify('thread/compacted', { threadId: t.id }), 30)
      reply(id, {})
      return
    }
    case 'thread/goal/get': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      reply(id, { goal: t.goal })
      return
    }
    case 'thread/goal/set': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      if (params.objective !== undefined) t.goal = { ...(t.goal || {}), objective: params.objective, status: t.goal?.status || 'active' }
      if (params.status !== undefined) t.goal = { objective: t.goal?.objective || '', ...(t.goal || {}), status: params.status }
      if (params.tokenBudget !== undefined && t.goal) t.goal.tokenBudget = params.tokenBudget
      t.goal = t.goal || { objective: '', status: 'active' }
      t.goal.createdAt = t.goal.createdAt || Math.floor(Date.now() / 1000)
      t.goal.updatedAt = Math.floor(Date.now() / 1000)
      t.goal.threadId = t.id
      t.goal.tokensUsed = t.goal.tokensUsed || 0
      t.goal.timeUsedSeconds = t.goal.timeUsedSeconds || 0
      t.goal.tokenBudget = t.goal.tokenBudget ?? null
      notify('thread/goal/updated', { threadId: t.id, goal: t.goal })
      reply(id, { goal: t.goal })
      return
    }
    case 'thread/goal/clear': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      t.goal = null
      notify('thread/goal/cleared', { threadId: t.id })
      reply(id, { cleared: true })
      return
    }
    case 'turn/start': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      if (t.activeTurnId) return replyError(id, -32000, 'turn already in progress')
      if (params.model) t.model = params.model
      reply(id, { turn: { id: `turn_pending_${id}`, status: 'inProgress' } })
      if (SCRIPT === 'stall') {
        t.activeTurnId = 'turn_stalled'
        return // 不发任何事件：客户端停滞看门狗负责收口
      }
      playTurn(t, params).catch(() => {})
      return
    }
    case 'turn/interrupt': {
      const t = threads.get(params.threadId)
      if (!t) return replyError(id, -32602, `thread '${params.threadId}' not found`)
      if (!t.activeTurnId) return replyError(id, -32000, `turn '${params.turnId}' not found`)
      t.activeTurnId = null
      notify('turn/completed', { threadId: t.id, turn: { id: params.turnId, status: 'interrupted', durationMs: 10, items: [] } })
      reply(id, { interrupted: true })
      return
    }
    case 'model/list': {
      reply(id, {
        data: [
          { id: 'fake-gpt', model: 'fake-gpt', displayName: 'Fake GPT', description: 'fake model for tests', hidden: false, isDefault: true, defaultReasoningEffort: 'medium', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }, { reasoningEffort: 'medium', description: 'balanced' }, { reasoningEffort: 'high', description: 'deep' }] },
          { id: 'fake-mini', model: 'fake-mini', displayName: 'Fake Mini', description: 'small fake model', hidden: false, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'fast' }] },
        ],
        nextCursor: null,
      })
      return
    }
    case 'modelProvider/list': {
      reply(id, { data: [{ id: 'fake-gateway', name: 'Fake Gateway', canEdit: true, baseUrl: 'http://127.0.0.1:9/v1', settings: { type: 'customGateway' } }], defaultProviderId: 'fake-gateway', canChangeDefault: true })
      return
    }
    case 'config/read': {
      reply(id, { config: { ...configStore }, layers: null, origins: {} })
      return
    }
    case 'config/value/write': {
      if (params.mergeStrategy !== 'replace' && params.mergeStrategy !== 'upsert') {
        return replyError(id, -32602, 'mergeStrategy must be replace|upsert')
      }
      const allowed = ['model', 'model_provider', 'model_reasoning_effort']
      if (!allowed.includes(params.keyPath)) return replyError(id, -32602, `keyPath not writable: ${params.keyPath}`)
      configStore[params.keyPath] = params.value
      reply(id, { filePath: '/tmp/fake-codex-home/config.toml', status: 'ok', version: '1', overriddenMetadata: {} })
      return
    }
    case 'skills/list': {
      reply(id, { data: [{ cwd: '/tmp', skills: [{ name: 'fake-skill', description: 'fake skill for tests', path: '/tmp/fake-skills/fake-skill/SKILL.md', scope: 'user', enabled: true, pluginId: null }] }] })
      return
    }
    case 'plugin/list': {
      reply(id, {
        marketplaces: [
          { name: 'fake-bundled', path: '/tmp/fake-marketplace', interface: { displayName: 'Fake Bundled' }, plugins: [{ id: 'fake-plugin@fake-bundled', name: 'fake-plugin', localVersion: '1.2.3', source: { type: 'local', path: '/tmp/fake-plugins/fake-plugin' } }] },
        ],
        featuredPluginIds: [],
        marketplaceLoadErrors: [],
      })
      return
    }
    default:
      replyError(id, -32601, `method not found: ${method}`)
  }
})

rl.on('close', () => process.exit(0))
