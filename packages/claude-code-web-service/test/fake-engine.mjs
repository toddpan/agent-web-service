// fake-engine.mjs — 契约测试用确定性引擎替身（契约 4.2）
//
// 方法面 = server/routes/*.mjs 实际调用的 ClaudeEngine 方法全集；行为确定、同形返回：
//   - createSession({workspacePath, mode, model, thoughtLevel, title, sessionId}) →
//     { session, requestedMode }，sessionId 形如 sess_fake_<n>；
//   - readSession() 为同步（与真实 ClaudeEngine 一致），未知会话抛 code:'NOT_FOUND'；
//   - sendActive() 把一组确定性事件写入 ring 并广播 'session-event'
//     （turn.started → text delta → tool_call → tool result → turn.completed，事件形状与真实引擎一致）；
//   - waitTurn() 立即 resolve（与真实 waitTurn 同形的结果对象）；
//   - listQuestions()/answerQuestion() 读 fake.questions（Map<sessionId, batches[]>）；
//   - fake.calls 记录每次方法调用，fake.queuePrompt(sessionId, events) 可自定义下一轮事件。
import { EventEmitter } from 'node:events'

const DEFAULT_TEXT = 'Hello from FakeEngine'
const MODES = new Set(['default', 'acceptEdits', 'plan', 'bypassPermissions'])

export class FakeEngineError extends Error {
  constructor(message, { code } = {}) {
    super(message)
    this.code = code
  }
}

export class FakeEngine extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.opts = opts
    this.log = opts.log || (() => {})
    this.cwd = opts.cwd || process.cwd()
    /** sessionId -> session（FakeEngine 自身的会话登记；路由经 engine.sessions 只读 size/alive/model） */
    this.sessionsById = new Map()
    /** sessionId -> ClaudeSession 兼容占位（models 路由 observedModel 会遍历 .alive/.model） */
    this.sessions = new Map()
    /** sessionId -> 持久元数据（与真实引擎 index 同构） */
    this.index = new Map()
    /** sessionId -> goal 视图 */
    this.goals = new Map()
    /** sessionId -> todos 数组 */
    this.todos = new Map()
    /** 当前模型/推理档位选择 */
    this.currentModel = { providerId: 'anthropic', modelId: 'sonnet', reasoningLevel: 'medium' }
    /** sessionId -> {events: [], eventSeq: 0}（与真实引擎 ring 同构） */
    this.ring = new Map()
    /** sessionId -> {mode}（权限模式当前值） */
    this.modeState = new Map()
    /** 挂起的问答/授权批次登记（真实引擎为 interactions Map；路由只读 size 与经桥读写） */
    this.interactions = new Map()
    this.child = null
    this.exitInfo = null
    this._counter = 0
    this.fake = {
      /** 每次方法调用记录 [{method, args}]，供单测断言 */
      calls: [],
      /** Map<sessionId, batches[]> —— batches 与真实引擎 listQuestions 同形 */
      questions: new Map(),
      /** Map<sessionId, events[]> —— 自定义下一轮 sendActive 的事件序列 */
      queued: new Map(),
    }
  }

  get running() { return true }
  ensureReady() { return Promise.resolve() }
  stop() { this.fake.calls.push({ method: 'stop', args: [] }) }

  // ---------- 会话生命周期 ----------

  async createSession({ workspacePath, mode, model, thoughtLevel, title, sessionId, systemPrompt } = {}) {
    this.fake.calls.push({ method: 'createSession', args: [{ workspacePath, mode, model, thoughtLevel, title, sessionId, systemPrompt }] })
    if (!workspacePath) throw new FakeEngineError('workspacePath is required', { code: 'INVALID_PARAMS' })
    const effective = MODES.has(mode) ? mode : 'default'
    const now = Date.now()
    const publicId = sessionId || `sess_fake_${++this._counter}`
    const session = {
      sessionId: publicId,
      title: title || '',
      mode: effective,
      status: 'idle',
      workspace: { workspacePath: String(workspacePath) },
      createdAt: now,
      updatedAt: now,
    }
    this.sessionsById.set(publicId, session)
    this.index.set(publicId, { title: session.title, cwd: session.workspace.workspacePath, mode: effective, model: this.currentModel.modelId, createdAt: now, updatedAt: now })
    // 与真实引擎同构：sessions 是 ClaudeSession 兼容占位（alive/model 供 models 路由观测）
    this.sessions.set(publicId, { alive: true, model: this.currentModel.modelId, cwd: session.workspace.workspacePath })
    this.modeState.set(publicId, { mode: effective })
    // 与真实引擎事件流同构：建会话即建 ring entry（详情 eventCount 回 0 而不是 undefined）
    if (!this.ring.has(publicId)) this.ring.set(publicId, { events: [], eventSeq: 0 })
    return { session, requestedMode: effective }
  }

  async resumeSession({ sessionId } = {}) {
    this.fake.calls.push({ method: 'resumeSession', args: [{ sessionId }] })
    if (!sessionId) throw new FakeEngineError('sessionId is required', { code: 'INVALID_PARAMS' })
    return { sessionId }
  }

  async listSessions({ limit } = {}) {
    this.fake.calls.push({ method: 'listSessions', args: [{ limit }] })
    const list = [...this.sessionsById.values()].map(s => ({ ...s }))
    return typeof limit === 'number' && limit > 0 ? list.slice(0, limit) : list
  }

  /** 会话详情（真实 ClaudeEngine 为同步；未知会话抛 code:'NOT_FOUND'，路由据此回 404/409） */
  readSession(sessionId) {
    this.fake.calls.push({ method: 'readSession', args: [sessionId] })
    const s = this.sessionsById.get(sessionId)
    if (!s) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    return {
      session: { ...s, target: this.goals.get(sessionId) ?? null },
      settings: {
        model: { current: { providerId: this.currentModel.providerId, modelId: this.currentModel.modelId } },
        permission: { mode: this.modeState.get(sessionId)?.mode || s.mode },
      },
      todos: this.todos.has(sessionId) ? this.todos.get(sessionId) : null,
      projection: { status: 'idle' },
    }
  }

  sessionCwd(sessionId) {
    const s = this.sessionsById.get(sessionId)
    return s ? s.workspace.workspacePath : undefined
  }

  async closeSession(sessionId) {
    this.fake.calls.push({ method: 'closeSession', args: [sessionId] })
    this.sessionsById.delete(sessionId)
    this.sessions.delete(sessionId)
    this.index.delete(sessionId)
    this.ring.delete(sessionId)
    this.modeState.delete(sessionId)
    this.goals.delete(sessionId)
    return { closed: true }
  }

  async stopSession(sessionId) {
    this.fake.calls.push({ method: 'stopSession', args: [sessionId] })
    return { stopped: true }
  }

  // ---------- 对话 ----------

  async send(sessionId, content) {
    this.fake.calls.push({ method: 'send', args: [sessionId, content] })
    this.#playTurn(sessionId, String(content))
    return { sessionId, accepted: true }
  }

  async sendActive(sessionId, content) {
    return this.send(sessionId, content)
  }

  /** 立即 resolve（契约 4.2）：返回与真实 waitTurn 同形的结果对象 */
  waitTurn(sessionId, _opts = {}) {
    this.fake.calls.push({ method: 'waitTurn', args: [sessionId] })
    return Promise.resolve({
      content: DEFAULT_TEXT,
      reasoning: undefined,
      toolCalls: [],
      usage: { inputTokens: 120, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 24 },
      resultType: 'completed',
      costUsd: 0.01,
      durationMs: 8,
      stalled: false,
    })
  }

  // ---------- 事件 ring ----------

  /** 把一轮确定性事件写入 ring 并广播（事件形状与真实引擎一致） */
  #playTurn(sessionId, content) {
    let entry = this.ring.get(sessionId)
    if (!entry) { entry = { events: [], eventSeq: 0 }; this.ring.set(sessionId, entry) }
    const turnNumber = entry.eventSeq + 1
    const queued = this.fake.queued.get(sessionId)
    const defs = queued || [
      { type: 'turn.started', payload: { input: content, turnNumber } },
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: DEFAULT_TEXT } },
      { type: 'model.streaming', payload: { kind: 'tool_call', toolCallId: `call_fake_${turnNumber}`, toolName: 'read_file', input: { path: 'notes.md' } } },
      { type: 'tool.updated', payload: { kind: 'result', toolCallId: `call_fake_${turnNumber}`, result: { success: true, content: 'ok' } } },
      { type: 'turn.completed', payload: { response: DEFAULT_TEXT, usage: { inputTokens: 120, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 24 }, durationMs: 8, costUsd: 0.01, resultType: 'completed', turnNumber } },
    ]
    this.fake.queued.delete(sessionId)
    for (const def of defs) this.pushEvent(sessionId, def.type, def.payload)
  }

  /** 追加一条事件到 ring 并广播（事件形状与真实引擎一致） */
  pushEvent(sessionId, type, payload = {}) {
    let entry = this.ring.get(sessionId)
    if (!entry) { entry = { events: [], eventSeq: 0 }; this.ring.set(sessionId, entry) }
    entry.eventSeq += 1
    const ev = {
      sessionId,
      seq: entry.eventSeq,
      eventId: `${sessionId}:${entry.eventSeq}`,
      type,
      payload,
      timestamp: Date.now(),
    }
    entry.events.push(ev)
    this.emit('session-event', ev)
    return ev
  }

  ringEventSeq(sessionId) { return this.ring.get(sessionId)?.eventSeq ?? 0 }

  /** transcript 兜底（replay.collectEvents 用）：替身恒返回空，绝不扫描真实 ~/.claude/projects */
  async transcriptEvents(_sessionId) { return [] }

  // ---------- 模式 / 模型 / 协作 ----------

  async setMode(sessionId, mode) {
    this.fake.calls.push({ method: 'setMode', args: [sessionId, mode] })
    if (!MODES.has(mode)) throw new FakeEngineError(`mode must be one of ${[...MODES].join('/')}`, { code: 'INVALID_PARAMS' })
    this.modeState.set(sessionId, { mode })
    const meta = this.index.get(sessionId)
    if (meta) { meta.mode = mode; meta.updatedAt = Date.now() }
    return { sessionId, mode }
  }

  effectiveMode(sessionId) { return this.modeState.get(sessionId)?.mode || this.index.get(sessionId)?.mode || null }

  async setPlanMode(sessionId, active) {
    this.fake.calls.push({ method: 'setPlanMode', args: [sessionId, active] })
    await this.setMode(sessionId, active ? 'plan' : (this.index.get(sessionId)?.mode || 'default'))
    return { sessionId, planEnabled: Boolean(active) }
  }

  async setModel(sessionId, model) {
    this.fake.calls.push({ method: 'setModel', args: [sessionId, model] })
    if (!this.sessionsById.has(sessionId)) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    this.currentModel = { ...this.currentModel, modelId: model }
    const meta = this.index.get(sessionId)
    if (meta) meta.model = model
    return { providerId: 'anthropic', modelId: model }
  }

  async setEffort(sessionId, effort) {
    this.fake.calls.push({ method: 'setEffort', args: [sessionId, effort] })
    if (!this.sessionsById.has(sessionId)) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    this.currentModel = { ...this.currentModel, reasoningLevel: effort }
    return { sessionId, effort }
  }

  async renameSession(sessionId, title) {
    this.fake.calls.push({ method: 'renameSession', args: [sessionId, title] })
    if (!this.sessionsById.has(sessionId)) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    const s = this.sessionsById.get(sessionId)
    s.title = String(title || '')
    const meta = this.index.get(sessionId)
    if (meta) { meta.title = s.title; meta.updatedAt = Date.now() }
    return { sessionId, title: s.title }
  }

  /** 目标协作：Claude Code 无目标运行时（路由层恒回降级形状）；引擎面保持确定性 */
  async goalAction(sessionId, action, objective) {
    this.fake.calls.push({ method: 'goalAction', args: [sessionId, action, objective] })
    if (!this.sessionsById.has(sessionId)) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    const goal = this.goals.get(sessionId) || { id: `goal_fake_${sessionId}`, revision: 1, status: 'active' }
    if (action === 'clear') { this.goals.delete(sessionId); return { snapshot: { session: { target: null } }, startedTurn: false } }
    if (action === 'set' || action === 'replace') { goal.objective = objective; goal.status = 'active' }
    else if (action === 'pause') goal.status = 'paused'
    else if (action === 'resume') goal.status = 'active'
    goal.revision = (goal.revision || 1) + 1
    this.goals.set(sessionId, goal)
    return { snapshot: { session: { target: { ...goal } } }, startedTurn: true }
  }

  /** 会话内 /compact：异步受理 */
  async compactSession(sessionId, instructions) {
    this.fake.calls.push({ method: 'compactSession', args: [sessionId, instructions] })
    if (!this.sessionsById.has(sessionId)) throw new FakeEngineError(`Session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  // ---------- 问答桥 ----------

  listQuestions(sessionId) {
    if (sessionId == null) {
      const out = []
      for (const list of this.fake.questions.values()) out.push(...list)
      return out
    }
    return this.fake.questions.get(sessionId) || []
  }

  /** 与真实引擎同形返回 {ok, batchId?, answered|code, error?} */
  answerQuestion(batchId, body) {
    for (const [sid, list] of this.fake.questions.entries()) {
      const idx = list.findIndex(b => b.batchId === batchId)
      if (idx < 0) continue
      const batch = list[idx]
      list.splice(idx, 1)
      if (!list.length) this.fake.questions.delete(sid)
      const answers = Array.isArray(body?.answers) ? body.answers : []
      const meaningful = answers.some(a => (Array.isArray(a?.selected) && a.selected.length) || a?.custom)
      const answered = meaningful
        ? { action: 'accept', answers }
        : { action: 'decline', reason: body?.reason || 'all answers empty' }
      return { ok: true, batchId, answered, sessionId: batch.sessionId || sid }
    }
    return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
  }
}
