// fake-engine.mjs — 契约测试用确定性引擎替身（契约 4.2）
//
// 方法面 = server/routes/*.mjs 实际调用的 AppServerEngine 方法全集；行为确定、同形返回：
//   - createSession({workspacePath, mode, model, thoughtLevel}) → { session, requestedMode }，
//     sessionId 形如 sess_fake_<n>；
//   - sendActive() 把一组确定性事件写入 ring 并广播 'session-event'
//     （turn.started → text delta → tool_call → tool result → turn.completed，事件形状与真实引擎一致）；
//   - waitTurn() 立即 resolve（与真实 waitTurn 同形的结果对象）；
//   - listQuestions()/answerQuestion() 读 fake.questions（Map<sessionId, batches[]>）；
//   - fake.calls 记录每次方法调用，fake.queuePrompt(sessionId, events) 可自定义下一轮事件。
import { EventEmitter } from 'node:events'

const DEFAULT_TEXT = 'Hello from FakeEngine'

export class FakeEngine extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.opts = opts
    this.log = opts.log || (() => {})
    this.cwd = opts.cwd || process.cwd()
    /** sessionId -> session（FakeEngine 自身的会话登记） */
    this.sessionsById = new Map()
    /** sessionId -> goal 视图 */
    this.goals = new Map()
    /** sessionId -> todos 数组 */
    this.todos = new Map()
    /** 当前模型选择（模型目录与详情接口共用） */
    this.currentModel = { providerId: 'fake-provider', modelId: 'fake-model-a', reasoningLevel: 'low' }
    /** sessionId -> {events: [], eventSeq: 0}（与真实引擎 ring 同构） */
    this.ring = new Map()
    /** sessionId -> {mode, planEnabled}（权限模式当前值） */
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
      /** 置为错误文案后，applySystemPrompt 抛错（单测 onApply 失败路径） */
      failApplySystemPrompt: null,
    }
  }

  get running() { return true }
  ensureReady() { return Promise.resolve() }
  stop() { this.fake.calls.push({ method: 'stop', args: [] }) }

  // ---------- 会话级 systemPrompt（契约 3.1）----------
  // 与真实 ZCode 引擎同口径：app-server 协议没有会话级 system prompt 注入面 → 缺省 false。
  // 单测可置 true 并注入 applySystemPrompt/clearSystemPrompt 观察 onApply/onDelete 钩子调用。

  /** 宿主是否支持原生注入会话级 systemPrompt（createApp 据此 markSupported） */
  supportsSystemPrompt = false

  /** 原生生效钩子（仅 supported=true 时由 systemPrompt service 调用）；'' = 清除 */
  async applySystemPrompt(sessionId, text) {
    this.fake.calls.push({ method: 'applySystemPrompt', args: [sessionId, text] })
    if (this.fake.failApplySystemPrompt) throw new Error(this.fake.failApplySystemPrompt)
    return { applied: true }
  }

  async clearSystemPrompt(sessionId) {
    this.fake.calls.push({ method: 'clearSystemPrompt', args: [sessionId] })
    return { cleared: true }
  }

  // ---------- 会话生命周期 ----------

  async createSession({ workspacePath, mode, model, thoughtLevel, title } = {}) {
    this.fake.calls.push({ method: 'createSession', args: [{ workspacePath, mode, model, thoughtLevel, title }] })
    if (!workspacePath) throw new Error('workspacePath is required')
    const effective = ['build', 'edit', 'plan', 'yolo', 'guarded'].includes(mode) ? mode : 'build'
    const now = Date.now()
    const sessionId = `sess_fake_${++this._counter}`
    const session = {
      sessionId,
      title: title || '',
      mode: effective,
      status: 'idle',
      workspace: { workspacePath: String(workspacePath) },
      createdAt: now,
      updatedAt: now,
    }
    this.sessionsById.set(sessionId, session)
    this.modeState.set(sessionId, { mode: effective, planEnabled: false })
    // 与真实引擎 subscribe 同构：建会话即建 ring entry（eventCount 回 0 而不是 undefined）
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    return { session, requestedMode: effective }
  }

  async resumeSession({ sessionId } = {}) {
    this.fake.calls.push({ method: 'resumeSession', args: [{ sessionId }] })
    if (!sessionId) throw new Error('sessionId is required')
    return { sessionId }
  }

  async listSessions({ limit } = {}) {
    this.fake.calls.push({ method: 'listSessions', args: [{ limit }] })
    const list = [...this.sessionsById.values()].map(s => ({ ...s }))
    return typeof limit === 'number' && limit > 0 ? list.slice(0, limit) : list
  }

  /** 会话详情（真实引擎 async；未知会话抛「not active」，路由层据此回 404） */
  async readSession(sessionId) {
    this.fake.calls.push({ method: 'readSession', args: [sessionId] })
    return this.#detail(sessionId)
  }

  /** 会话详情（要求进程内活跃；未知会话抛「not active」→ 路由回 409 SESSION_NOT_LIVE） */
  async readSessionActive(sessionId) {
    this.fake.calls.push({ method: 'readSessionActive', args: [sessionId] })
    return this.#detail(sessionId)
  }

  #detail(sessionId) {
    const s = this.sessionsById.get(sessionId)
    if (!s) throw new Error(`session '${sessionId}' not active`)
    return {
      session: { ...s, target: this.goals.get(sessionId) ?? null },
      settings: {
        model: { current: { providerId: this.currentModel.providerId, modelId: this.currentModel.modelId, options: { reasoningLevel: this.currentModel.reasoningLevel } } },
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
    this.ring.delete(sessionId)
    this.modeState.delete(sessionId)
    this.goals.delete(sessionId)
    return { closed: true }
  }

  stopSession(sessionId) {
    this.fake.calls.push({ method: 'stopSession', args: [sessionId] })
    return Promise.resolve({ stopped: true })
  }

  // ---------- 对话 ----------

  async send(sessionId, content, extra = {}) {
    this.fake.calls.push({ method: 'send', args: [sessionId, content] })
    this.#playTurn(sessionId, String(content))
    return { sessionId, accepted: true }
  }

  async sendActive(sessionId, content, extra = {}) {
    return this.send(sessionId, content, extra)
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
      { type: 'tool.updated', payload: { kind: 'result', toolCallId: `call_fake_${turnNumber}`, result: { success: true, content: 'ok' }, duration: 3 } },
      { type: 'turn.completed', payload: { response: DEFAULT_TEXT, usage: { inputTokens: 120, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 24 }, duration: 8, resultType: 'completed', turnNumber } },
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

  /** 磁盘存储读取兜底（replay.collectEvents 用；与真实引擎 events 同形） */
  async events(sessionId, { afterSeq, limit } = {}) {
    const all = this.ring.get(sessionId)?.events || []
    let list = afterSeq != null ? all.filter(ev => (ev.seq ?? 0) > afterSeq) : all.slice()
    if (typeof limit === 'number' && limit > 0) list = list.slice(-limit)
    return { sessionId, events: list, eventSeq: this.ringEventSeq(sessionId) }
  }

  // ---------- 模式 / 协作 / 模型 ----------

  async setMode(sessionId, mode) {
    this.fake.calls.push({ method: 'setMode', args: [sessionId, mode] })
    const st = this.modeState.get(sessionId) || { mode, planEnabled: false }
    st.mode = mode
    this.modeState.set(sessionId, st)
    this.pushEvent(sessionId, 'session.updated', { mode, planEnabled: st.planEnabled })
    return { sessionId, mode }
  }

  effectiveMode(sessionId) { return this.modeState.get(sessionId)?.mode || null }

  async setPlanMode(sessionId, active) {
    this.fake.calls.push({ method: 'setPlanMode', args: [sessionId, active] })
    const st = this.modeState.get(sessionId) || { mode: 'build' }
    st.planEnabled = Boolean(active)
    this.modeState.set(sessionId, st)
    this.pushEvent(sessionId, 'session.updated', { mode: st.mode, planEnabled: st.planEnabled })
    return { sessionId, planEnabled: st.planEnabled }
  }

  /** session/goal 语义：set|replace|pause|resume|clear；返回 {snapshot, response, startedTurn} */
  async goalAction(sessionId, action, objective) {
    this.fake.calls.push({ method: 'goalAction', args: [sessionId, action, objective] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not active`)
    if (action === 'clear') {
      this.goals.delete(sessionId)
      return { snapshot: { session: { target: null } }, response: { accepted: true }, startedTurn: false }
    }
    const goal = this.goals.get(sessionId) || { id: `goal_fake_${sessionId}`, revision: 1, status: 'active' }
    if (action === 'set' || action === 'replace') {
      goal.objective = objective
      goal.status = 'active'
    } else if (action === 'pause') goal.status = 'paused'
    else if (action === 'resume') goal.status = 'active'
    goal.revision = (goal.revision || 1) + 1
    this.goals.set(sessionId, goal)
    return { snapshot: { session: { target: { ...goal } } }, response: { accepted: true }, startedTurn: true }
  }

  /** session/compact：异步受理 */
  async compactSession(sessionId, instructions) {
    this.fake.calls.push({ method: 'compactSession', args: [sessionId, instructions] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not active`)
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  async setModel(sessionId, providerId, modelId) {
    this.fake.calls.push({ method: 'setModel', args: [sessionId, providerId, modelId] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not active`)
    this.currentModel = { providerId, modelId, reasoningLevel: this.currentModel.reasoningLevel }
    return { providerId, modelId }
  }

  /** 通用反向请求（如 session/setThoughtLevel）：确定性成功 */
  async request(method, params = {}) {
    this.fake.calls.push({ method: 'request', args: [method, params] })
    if (method === 'session/setThoughtLevel' && params.sessionId && !this.sessionsById.has(params.sessionId)) {
      throw new Error(`session '${params.sessionId}' not active`)
    }
    return { accepted: true }
  }

  /** 模型目录（两档固定模型；形状与真实引擎 modelCatalog 一致） */
  async modelCatalog() {
    this.fake.calls.push({ method: 'modelCatalog', args: [] })
    return {
      available: [
        {
          ref: { providerId: this.currentModel.providerId, modelId: this.currentModel.modelId },
          label: 'Fake Model A',
          providerLabel: 'Fake Provider',
          contextWindow: 128000,
          reasoning: { levels: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }], defaultLevel: 'low' },
        },
        {
          ref: { providerId: this.currentModel.providerId, modelId: 'fake-model-b' },
          label: 'Fake Model B',
          providerLabel: 'Fake Provider',
          contextWindow: 128000,
        },
      ],
      current: {
        providerId: this.currentModel.providerId,
        modelId: this.currentModel.modelId,
        options: { reasoningLevel: this.currentModel.reasoningLevel },
      },
    }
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
        ? { action: 'accept', content: { answers } }
        : { action: 'decline', reason: body?.reason || 'all answers empty' }
      return { ok: true, batchId, answered, sessionId: batch.sessionId || sid }
    }
    return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
  }
}
