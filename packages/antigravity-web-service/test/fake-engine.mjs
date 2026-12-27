// fake-engine.mjs — 契约测试用确定性引擎替身（契约 4.2）
//
// 方法面 = server/routes/*.mjs 实际调用的 AntigravityEngine 方法全集；行为确定、同形返回：
//   - createSession({workspacePath, mode, model, thoughtLevel, developerInstructions}) →
//     { session, requestedMode }，sessionId 形如 sess_fake_<n>；
//   - sendActive() 把一组确定性事件写入 ring 并广播 'session-event'
//     （turn.started → text delta → tool_call → tool result → turn.completed，事件形状与真实引擎一致）；
//   - waitTurn() 立即 resolve（与真实 waitTurn 同形的结果对象）；
//   - listQuestions()/answerQuestion() 读 fake.questions（Map<sessionId, batches[]>），answered 为答复条数；
//   - fake.calls 记录每次方法调用，fake.queuePrompt(sessionId, events) 可自定义下一轮事件。
import { EventEmitter } from 'node:events'

const DEFAULT_TEXT = 'Hello from FakeEngine'

const PRESETS = new Map([
  ['read-only', { sandbox: 'read-only', approvalPolicy: 'on-request' }],
  ['workspace-write', { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
  ['danger-full-access', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['full-access', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['full', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['acceptEdits', { sandbox: 'workspace-write', approvalPolicy: 'never' }],
  ['default', { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }],
  ['plan', { sandbox: 'read-only', approvalPolicy: 'on-request' }],
  ['bypassPermissions', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['yolo', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['build', { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
  ['edit', { sandbox: 'workspace-write', approvalPolicy: 'never' }],
])

export class FakeEngine extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.opts = opts
    this.log = opts.log || (() => {})
    this.cwd = opts.cwd || process.cwd()
    /** sessionId -> session（FakeEngine 自身的会话登记） */
    this.sessionsById = new Map()
    /** sessionId -> goal 视图（dsh target 形状投影） */
    this.goals = new Map()
    /** sessionId -> todos 数组 */
    this.todos = new Map()
    /** 当前模型选择（模型目录与详情接口共用） */
    this.currentModel = { providerId: 'fake-provider', modelId: 'fake-model-a', reasoningLevel: 'low' }
    /** sessionId -> {events: [], eventSeq: 0}（与真实引擎 ring 同构） */
    this.ring = new Map()
    /** sessionId -> {mode, planEnabled}（权限模式当前值；真实引擎经 threads 索引投影同名视图） */
    this.modeState = new Map()
    /** 挂起的问答/授权批次登记（真实引擎为 interactions Map；路由只读 size 与经桥读写） */
    this.interactions = new Map()
    this.child = null
    this.exitInfo = null
    this._counter = 0
    /** antigravity 原生支持会话级 systemPrompt（旧版 message 端点逐轮携带） */
    this.supportsSystemPrompt = true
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

  /** 预设名 → {sandbox, approvalPolicy}（与真实引擎 PRESETS 同表） */
  resolvePreset(mode) { return PRESETS.get(mode) }

  // ---------- 会话生命周期 ----------

  async createSession({ workspacePath, mode, model, thoughtLevel, developerInstructions } = {}) {
    this.fake.calls.push({ method: 'createSession', args: [{ workspacePath, mode, model, thoughtLevel, developerInstructions }] })
    if (!workspacePath) throw new Error('workspacePath is required')
    const effective = PRESETS.has(mode) ? mode : 'workspace-write'
    const now = Date.now()
    const sessionId = `sess_fake_${++this._counter}`
    const session = {
      sessionId,
      id: sessionId,
      title: '',
      mode: effective,
      status: 'idle',
      workspace: { workspacePath: String(workspacePath) },
      createdAt: now,
      updatedAt: now,
    }
    this.sessionsById.set(sessionId, session)
    this.modeState.set(sessionId, { mode: effective, planEnabled: false })
    // 与真实引擎同构：建会话即建 ring entry（eventCount 回 0 而不是 undefined）
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    return { session, requestedMode: effective }
  }

  async resumeSession({ sessionId, developerInstructions } = {}) {
    this.fake.calls.push({ method: 'resumeSession', args: [{ sessionId, developerInstructions }] })
    if (!sessionId) throw new Error('sessionId is required')
    return { sessionId }
  }

  async listSessions({ limit } = {}) {
    this.fake.calls.push({ method: 'listSessions', args: [{ limit }] })
    const list = [...this.sessionsById.values()].map(s => ({ ...s, workspace: { ...s.workspace } }))
    return typeof limit === 'number' && limit > 0 ? list.slice(0, limit) : list
  }

  /** 会话详情（真实引擎 async；未知会话抛「not found」，路由层据此回 404） */
  async readSession(sessionId) {
    this.fake.calls.push({ method: 'readSession', args: [sessionId] })
    return this.#detail(sessionId)
  }

  /** 会话详情（要求进程内活跃；未知会话抛「not found」→ 路由回 409 SESSION_NOT_LIVE） */
  async readSessionActive(sessionId) {
    this.fake.calls.push({ method: 'readSessionActive', args: [sessionId] })
    return this.#detail(sessionId)
  }

  #detail(sessionId) {
    const s = this.sessionsById.get(sessionId)
    if (!s) throw new Error(`session '${sessionId}' not found`)
    return {
      session: { ...s },
      settings: {
        model: { current: { providerId: this.currentModel.providerId, modelId: this.currentModel.modelId, options: { reasoningLevel: this.currentModel.reasoningLevel } } },
        permission: { mode: this.modeState.get(sessionId)?.mode || s.mode },
      },
      todos: this.todos.has(sessionId) ? this.todos.get(sessionId) : [],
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
    if (!PRESETS.has(mode)) throw new Error(`mode must be one of ${[...PRESETS.keys()].join('/')}`)
    const st = this.modeState.get(sessionId) || { mode, planEnabled: false }
    if (mode === 'plan') { st.planEnabled = true; st.baseMode = st.baseMode || st.mode }
    else { st.planEnabled = false; st.mode = mode; if (st.baseMode === mode) st.baseMode = undefined }
    this.modeState.set(sessionId, st)
    const s = this.sessionsById.get(sessionId)
    if (s) s.mode = this.effectiveMode(sessionId)
    this.pushEvent(sessionId, 'session.updated', { mode: st.mode, planEnabled: st.planEnabled })
    return { sessionId, mode }
  }

  effectiveMode(sessionId) {
    const st = this.modeState.get(sessionId)
    if (!st) return null
    return st.planEnabled ? 'plan' : st.mode
  }

  async setPlanMode(sessionId, active) {
    this.fake.calls.push({ method: 'setPlanMode', args: [sessionId, active] })
    if (active) return this.setMode(sessionId, 'plan')
    const st = this.modeState.get(sessionId) || { mode: 'workspace-write' }
    const base = st.baseMode && PRESETS.has(st.baseMode) && st.baseMode !== 'plan' ? st.baseMode : 'workspace-write'
    return this.setMode(sessionId, base)
  }

  /** thread/goal/* 语义（原生）：set|replace|pause|resume|clear|show；返回 {goal, cleared?, startedTurn?} */
  async goalAction(sessionId, action, objective) {
    this.fake.calls.push({ method: 'goalAction', args: [sessionId, action, objective] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not found`)
    if (action === 'show') return { goal: this.goals.get(sessionId) ?? null }
    if (action === 'clear') {
      this.goals.delete(sessionId)
      return { goal: null, cleared: true }
    }
    if (action === 'pause' || action === 'resume') {
      const goal = this.goals.get(sessionId)
      if (goal) goal.status = action === 'pause' ? 'paused' : 'active'
      return { goal: goal ? { ...goal } : null }
    }
    // set / replace
    const goal = this.goals.get(sessionId) || { objective: '', status: 'active', tokenBudget: null, tokensUsed: 0, timeUsedSeconds: 0, createdAt: Date.now(), updatedAt: Date.now() }
    goal.objective = objective
    goal.status = 'active'
    goal.updatedAt = Date.now()
    this.goals.set(sessionId, goal)
    return { goal: { ...goal }, startedTurn: false }
  }

  /** thread/compact/start：异步受理 */
  async compactSession(sessionId, instructions) {
    this.fake.calls.push({ method: 'compactSession', args: [sessionId, instructions] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not found`)
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  async setModel(sessionId, providerId, modelId) {
    this.fake.calls.push({ method: 'setModel', args: [sessionId, providerId, modelId] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not found`)
    this.currentModel = { providerId, modelId, reasoningLevel: this.currentModel.reasoningLevel }
    return { providerId, modelId }
  }

  /** 会话级推理档位（turn/start 的 effort；索引记账，下一轮生效） */
  setEffort(sessionId, effort) {
    this.fake.calls.push({ method: 'setEffort', args: [sessionId, effort] })
    if (!this.sessionsById.has(sessionId)) throw new Error(`session '${sessionId}' not found`)
    this.currentModel.reasoningLevel = effort
    return { effort }
  }

  /** thread/name/set 原生重命名 */
  async renameSession(sessionId, name) {
    this.fake.calls.push({ method: 'renameSession', args: [sessionId, name] })
    const s = this.sessionsById.get(sessionId)
    if (s) s.title = String(name)
    return { threadId: sessionId, name }
  }

  /** 通用反向请求（未知方法确定性成功） */
  async request(method, params = {}) {
    this.fake.calls.push({ method: 'request', args: [method, params] })
    if (method === 'thread/read' && params.threadId && !this.sessionsById.has(params.threadId)) {
      throw new Error(`session '${params.threadId}' not found`)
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

  /** 配置级默认模型（config/read 投影） */
  async defaultModel() {
    this.fake.calls.push({ method: 'defaultModel', args: [] })
    return { provider: this.currentModel.providerId, model: this.currentModel.modelId, reasoningEffort: this.currentModel.reasoningLevel }
  }

  /** 提供方列表（modelProvider/list 投影；无凭据字段） */
  async listProviders() {
    this.fake.calls.push({ method: 'listProviders', args: [] })
    return [{ id: this.currentModel.providerId, displayName: 'Fake Provider', canEdit: true }]
  }

  /** 全局默认模型写入（config/value/write 白名单键） */
  async setDefaultModel({ provider, model, effort } = {}) {
    this.fake.calls.push({ method: 'setDefaultModel', args: [{ provider, model, effort }] })
    const written = []
    if (model) { this.currentModel.modelId = model; written.push('model') }
    if (provider) { this.currentModel.providerId = provider; written.push('model_provider') }
    if (effort) { this.currentModel.reasoningLevel = effort; written.push('model_reasoning_effort') }
    return { written }
  }

  // ---------- systemPrompt / 插件 ----------

  /** 契约 3.1：原生生效（空闲即生效；回合进行中抛错 → applied:false + reason） */
  async applySystemPrompt(sessionId, text) {
    this.fake.calls.push({ method: 'applySystemPrompt', args: [sessionId, text] })
    const s = this.sessionsById.get(sessionId)
    if (!s) {
      await this.resumeSession({ sessionId, developerInstructions: text })
      return { applied: true }
    }
    s.systemPrompt = text || ''
    return { applied: true }
  }

  systemPromptOf(sessionId) {
    return this.sessionsById.get(sessionId)?.systemPrompt || ''
  }

  /** plugin/list 投影（两档固定插件） */
  async listPlugins() {
    this.fake.calls.push({ method: 'listPlugins', args: [] })
    return [
      { name: 'fake-plugin-a', version: '0.1.0', displayName: 'Fake Plugin A', sourcePath: '/tmp/fake-plugins/a', marketplace: 'fake-bundled' },
      { name: 'fake-plugin-b', version: '0.2.3', displayName: 'Fake Plugin B', sourcePath: '/tmp/fake-plugins/b', marketplace: 'fake-bundled' },
    ]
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

  /** 与真实引擎同形返回 {ok, batchId?, answered(number)|code, error?}（契约 3.3：answered 为答复条数） */
  answerQuestion(batchId, body) {
    for (const [sid, list] of this.fake.questions.entries()) {
      const idx = list.findIndex(b => b.batchId === batchId)
      if (idx < 0) continue
      const batch = list[idx]
      list.splice(idx, 1)
      if (!list.length) this.fake.questions.delete(sid)
      let answered = 1
      if (Array.isArray(body?.answers)) answered = body.answers.length
      return { ok: true, batchId, answered, sessionId: batch.sessionId || sid }
    }
    return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
  }
}
