// fake-engine.mjs — 契约测试用确定性引擎替身（契约 4.2，pi 版）
//
// 方法面 = server/routes/*.mjs 实际调用的 PiRpcEngine / PiSession 方法全集；行为确定、同形返回：
//   - createSession({cwd, title, permission, …}) → FakeSession（路由读 ses.httpId），
//     sessionId 形如 sess_fake_<n>；同时登记进 engine.sessions / engine.registry（与真实引擎同构）；
//   - FakeSession.promptTurn() 把一组确定性事件写入 ring 并广播（turn.started → delta → tool_call
//     → tool.updated → turn.completed，事件形状与真实 pi 折叠流一致）；
//   - FakeSession.request() 支持 get_messages / get_session_stats / set_model / set_thinking_level /
//     set_session_name / abort / compact / get_state（路由折叠层实际用到的子集）；
//   - listQuestions()/answerUiRequest() 读 fake.questions（Map<sessionId, batches[]>）；
//   - fake.calls 记录每次方法调用，fake.queuePrompt(sessionId, events) 可自定义下一轮事件。
import { EventEmitter } from 'node:events'

const DEFAULT_TEXT = 'Hello from FakeEngine'

/** 与真实引擎 SessionError 同形（路由按 code 分支） */
class FakeSessionError extends Error {
  constructor(message, code) { super(message); this.code = code || 'INTERNAL_ERROR' }
}

/** 一个「pi --mode rpc 子进程」的替身：只实现路由层实际触碰的面 */
export class FakeSession {
  constructor(engine, { httpId, workDir, meta = {} }) {
    this.engine = engine
    this.httpId = httpId
    this.workDir = workDir
    this.child = null
    this.state = { isStreaming: false, ...(meta.piSessionId ? { sessionId: meta.piSessionId } : {}), ...(meta.piSessionFile ? { sessionFile: meta.piSessionFile } : {}) }
    this.ring = []
    this.ringSeq = 0
    this.subs = new Set()
    this.questions = new Map()
    this.firstUserText = undefined
    this.lastActivityAt = Date.now()
    this.effectivePermission = meta.requestedMode
    this.closed = false
    this.model = { provider: 'fake-provider', id: 'fake-model-a' }
    this.thinkingLevel = 'medium'
  }

  /** 会话事件入环 + 订阅回调 + 引擎级广播（与真实 PiSession.#record 同构） */
  record(type, payload = {}) {
    this.ringSeq += 1
    const rec = { seq: this.ringSeq, sessionId: this.httpId, type, payload, timestamp: Date.now() }
    this.ring.push(rec)
    if (this.ring.length > 5000) this.ring.splice(0, this.ring.length - 5000)
    this.lastActivityAt = Date.now()
    try { this.engine.emit('session-event', rec) } catch { /* 引擎已关闭 */ }
    for (const sub of this.subs) {
      try { sub(rec) } catch { this.subs.delete(sub) }
    }
    return rec
  }

  subscribe(fn) {
    this.subs.add(fn)
    return () => this.subs.delete(fn)
  }

  eventsAfter(afterSeq) {
    if (afterSeq === null || afterSeq === undefined) return [...this.ring]
    return this.ring.filter(e => e.seq > afterSeq)
  }

  /** 同步 prompt：播一轮确定性事件后返回与真实 #turnResult 同形的结果 */
  async promptTurn(message, _opts = {}) {
    if (this.closed) throw new FakeSessionError(`session '${this.httpId}' not active`, 'SESSION_NOT_ACTIVE')
    const queued = this.engine.fake.queued.get(this.httpId)
    const defs = queued || [
      { type: 'turn.started', payload: { input: String(message) } },
      { type: 'model.streaming', payload: { kind: 'text_delta', delta: DEFAULT_TEXT } },
      { type: 'model.streaming', payload: { kind: 'tool_call', toolCallId: `call_fake_${this.ringSeq + 1}`, toolName: 'read', input: { path: 'notes.md' } } },
      { type: 'tool.updated', payload: { kind: 'result', toolCallId: `call_fake_${this.ringSeq}`, result: { success: true, content: 'ok' } } },
      { type: 'turn.completed', payload: { response: DEFAULT_TEXT, usage: { inputTokens: 120, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 24, totalTokens: 184 }, resultType: 'completed' } },
    ]
    this.engine.fake.queued.delete(this.httpId)
    this.engine.fake.calls.push({ method: 'promptTurn', args: [this.httpId, String(message)] })
    if (this.firstUserText === undefined && message) this.firstUserText = String(message).slice(0, 200)
    for (const def of defs) this.record(def.type, def.payload)
    return {
      disposition: 'completed',
      content: DEFAULT_TEXT,
      reasoning: undefined,
      usage: { inputTokens: 120, cacheReadTokens: 40, cacheWriteTokens: 0, outputTokens: 24, totalTokens: 184 },
      resultType: 'completed',
      durationMs: 8,
      toolCalls: [],
    }
  }

  /** RPC 请求（路由折叠层实际用到的子集；形状与真实 pi 响应 data 一致） */
  async request(command, params = {}, _timeoutMs) {
    if (this.closed) throw new FakeSessionError(`session '${this.httpId}' not active`, 'SESSION_NOT_ACTIVE')
    this.engine.fake.calls.push({ method: 'request', args: [this.httpId, command, params] })
    switch (command) {
      case 'get_state':
        return {
          model: { ...this.model }, thinkingLevel: this.thinkingLevel, isStreaming: this.state.isStreaming,
          sessionFile: this.state.sessionFile, sessionId: this.state.sessionId, messageCount: this.ring.length,
        }
      case 'get_messages':
        return { messages: this.ring.filter(e => e.type === 'turn.started').map(e => ({ role: 'user', content: String(e.payload?.input || ''), timestamp: new Date(e.timestamp).toISOString() })) }
      case 'get_session_stats':
        return { tokens: { input: 120, cacheRead: 40, cacheWrite: 0, output: 24, total: 184 }, userMessages: 1, assistantMessages: 1, toolCalls: 1, totalMessages: 2, contextUsage: { tokens: 184, contextWindow: 128000, percent: 0.14 } }
      case 'set_model':
        this.model = { provider: params.provider || this.model.provider, id: params.id || params.model || this.model.id }
        this.state.model = { ...this.model }
        return {}
      case 'set_thinking_level':
        if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(params.level))) {
          throw new FakeSessionError(`invalid thinking level: ${params.level}`, 'RPC_ERROR')
        }
        this.thinkingLevel = String(params.level)
        return {}
      case 'set_session_name':
        return {}
      case 'abort':
        this.state.isStreaming = false
        return {}
      case 'compact':
        return { summary: 'fake compaction summary', tokensBefore: 1000, estimatedTokensAfter: 300 }
      default:
        return {}
    }
  }

  /** 挂起批次读取（与真实 PiSession.listQuestions 同形：batches 数组的数组） */
  listQuestions() {
    const list = this.engine.fake.questions.get(this.httpId)
    return list && list.length ? [list] : []
  }

  /** 答复（真实引擎按 extension_ui requestId；替身按 batchId，均从 fake.questions 摘除） */
  answerUiRequest(_idOrBatchId, body) {
    const list = this.engine.fake.questions.get(this.httpId)
    if (!list || !list.length) return { ok: false, error: 'question not found or already answered', code: 'NOT_FOUND' }
    const idx = typeof _idOrBatchId === 'string' ? list.findIndex(b => b.batchId === _idOrBatchId) : 0
    if (idx < 0) return { ok: false, error: 'question not found or already answered', code: 'NOT_FOUND' }
    list.splice(idx, 1)
    if (!list.length) this.engine.fake.questions.delete(this.httpId)
    return { ok: true, answered: 1 }
  }

  kill() {
    this.closed = true
  }
}

export class FakeEngine extends EventEmitter {
  constructor(opts = {}) {
    super()
    this.opts = opts
    this.log = opts.log || (() => {})
    this.cwd = opts.cwd || process.cwd()
    this.piCli = opts.piCli || '/nonexistent/pi-cli-for-contract-tests'
    /** httpId -> FakeSession（与真实引擎 sessions Map 同构） */
    this.sessions = new Map()
    /** httpId -> 持久元数据（与真实引擎 registry Map 同构） */
    this.registry = new Map()
    /** pi 磁盘会话别名（resumeSession 用；路由不直接读） */
    this.aliases = new Map()
    /** 当前模型选择（模型目录与详情接口共用） */
    this.currentModel = { provider: 'fake-provider', id: 'fake-model-a', thinkingLevel: 'medium' }
    this.child = null
    this._counter = 0
    this.fake = {
      /** 每次方法调用记录 [{method, args}]，供单测断言 */
      calls: [],
      /** Map<sessionId, batches[]> —— batches 与真实引擎 listQuestions 同形 */
      questions: new Map(),
      /** Map<sessionId, events[]> —— 自定义下一轮 promptTurn 的事件序列 */
      queued: new Map(),
      /** 置为错误文案后，applySystemPrompt 抛错（单测 onApply 失败路径） */
      failApplySystemPrompt: null,
    }
  }

  // ---------- 会话级 systemPrompt（契约 3.1）----------
  // pi 宿主真实能力：CLI --append-system-prompt 进程启动注入 → 引擎 supportsSystemPrompt=true。
  // 契约夹具缺省置 false（对齐 zcode 夹具口径，使「不支持宿主」分支也被覆盖）；
  // pi 专属单测可置 true 并观察 applySystemPrompt 被调用。

  supportsSystemPrompt = false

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

  async createSession({ cwd, title, permission, sessionId } = {}) {
    this.fake.calls.push({ method: 'createSession', args: [{ cwd, title, permission, sessionId }] })
    if (!cwd) throw new FakeSessionError('cwd does not exist: undefined', 'BAD_WORKSPACE')
    const fs = await import('node:fs')
    if (!fs.existsSync(cwd)) throw new FakeSessionError(`cwd does not exist: ${cwd}`, 'BAD_WORKSPACE')
    const httpId = sessionId && /^sess_[A-Za-z0-9._-]{3,80}$/.test(sessionId) ? sessionId : `sess_fake_${++this._counter}`
    return this.startSession({ httpId, cwd, title, requestedMode: permission || 'yolo' })
  }

  async resumeSession({ sessionId } = {}) {
    this.fake.calls.push({ method: 'resumeSession', args: [{ sessionId }] })
    if (!sessionId) throw new Error('sessionId required')
    const active = this.sessions.get(sessionId) || this.sessions.get(this.aliases.get(sessionId))
    if (active) return active
    const known = this.registry.get(sessionId) || this.registry.get(this.aliases.get(sessionId))
    if (!known) throw new Error(`session '${sessionId}' not found (unknown id; no matching pi session file on disk)`)
    return this.startSession({ httpId: sessionId, cwd: known.cwd, title: known.title, requestedMode: known.requestedMode, resumeFile: known.piSessionFile })
  }

  async startSession({ httpId, cwd, title, requestedMode } = {}) {
    const ses = new FakeSession(this, { httpId, workDir: cwd, meta: { requestedMode } })
    this.sessions.set(httpId, ses)
    const meta = this.registry.get(httpId) || { id: httpId, createdAt: Date.now() }
    meta.cwd = cwd
    meta.requestedMode = requestedMode || meta.requestedMode
    if (title) meta.title = String(title)
    meta.updatedAt = Date.now()
    this.registry.set(httpId, meta)
    return ses
  }

  async listSessions({ limit } = {}) {
    this.fake.calls.push({ method: 'listSessions', args: [{ limit }] })
    const list = []
    for (const [httpId, ses] of this.sessions) {
      const meta = this.registry.get(httpId) || {}
      list.push({
        sessionId: httpId,
        title: meta.title || 'Untitled Session',
        createdAt: meta.createdAt || Date.now(),
        updatedAt: meta.updatedAt || Date.now(),
        workspace: { workspacePath: ses.workDir },
        status: ses.state.isStreaming ? 'running' : 'idle',
        mode: meta.requestedMode,
      })
    }
    return typeof limit === 'number' && limit > 0 ? list.slice(0, limit) : list
  }

  async closeSession(httpId) {
    this.fake.calls.push({ method: 'closeSession', args: [httpId] })
    const ses = this.sessions.get(httpId)
    if (ses) { ses.kill(); this.sessions.delete(httpId) }
    this.registry.delete(httpId)
    for (const [k, v] of this.aliases) if (v === httpId) this.aliases.delete(k)
    return { deleted: true, sessionId: httpId }
  }

  get(httpId) { return this.sessions.get(httpId) }

  require(httpId) {
    const ses = this.sessions.get(httpId)
    if (!ses) throw new FakeSessionError(`session '${httpId}' not active`, 'SESSION_NOT_ACTIVE')
    return ses
  }

  isActive(httpId) { return this.sessions.has(httpId) }

  effectiveMode(httpId) { return this.registry.get(httpId)?.requestedMode || undefined }

  sessionCwd(httpId) { return this.registry.get(httpId)?.cwd || undefined }

  saveRegistry() { /* 磁盘注册表：测试内为空操作 */ }

  async shutdown() {
    for (const ses of this.sessions.values()) { try { ses.kill() } catch { /* ignore */ } }
    this.sessions.clear()
  }

  // ---------- 模型目录（两档固定模型；形状与真实 modelCatalog 一致）----------

  async modelCatalog() {
    this.fake.calls.push({ method: 'modelCatalog', args: [] })
    return {
      models: [
        { id: this.currentModel.id, provider: this.currentModel.provider, name: 'Fake Model A', contextWindow: 128000, reasoning: true },
        { id: 'fake-model-b', provider: 'fake-provider', name: 'Fake Model B', contextWindow: 128000, reasoning: false },
      ],
      default: { provider: this.currentModel.provider, id: this.currentModel.id, thinkingLevel: this.currentModel.thinkingLevel },
    }
  }

  // ---------- 事件注入（契约套件 /events 广播用例）----------

  /** 追加一条事件到目标会话 ring 并广播（事件形状与真实引擎一致） */
  pushEvent(sessionId, type, payload = {}) {
    const ses = this.sessions.get(sessionId)
    if (!ses) throw new Error(`session '${sessionId}' not active`)
    return ses.record(type, payload)
  }
}
