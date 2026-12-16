// engine.mjs — Codex app-server（stdio JSON-RPC）客户端。
//
// Wire format（对照 codex-cli 0.172.0 `codex app-server` 实测 + JSON Schema /tmp/wsync/codex-schema）：
//   - newline-framed JSON，一行一条消息
//   - client→server request:  {"jsonrpc":"2.0","id":<n>,"method":"...","params":{...}}
//   - response:               {"id":<n>,"result":{...}} | {"id":<n>,"error":{code,message,data?}}
//   - notification:           {"method":"turn/started","params":{...}}（无 id）
//   - server→client request:  {"id":<n>,"method":"item/commandExecution/requestApproval"|…} —— 必须应答
//     （审批/提问类反向请求登记进 interactions 挂起队列，经 REST /sessions/:id/questions 与
//      /sessions/:id/answers 由远程调用方答复）
//
// 协议映射（v2）：REST sessionId == codex thread.id（一一对应）；
//   通知 → 每会话 ring 缓冲（zcode 同构事件形状：turn.started / model.streaming / tool.updated /
//   turn.completed / error），路由层（streaming/sessions 的 fold*）无需感知宿主差异。
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'

const DELIVERY_KIND = 'web-remote-replayable'

/**
 * 权限预设（dsh 预设别名 + zcode 风格别名）→ codex {sandbox, approvalPolicy} 组合。
 * sandbox: read-only | workspace-write | danger-full-access（v2 SandboxMode 枚举）
 * approvalPolicy: untrusted | on-request | never（v2 AskForApproval 枚举，granular 不在此暴露）
 */
export const PRESETS = new Map([
  // dsh 预设名（直映 sandbox 三档）
  ['read-only', { sandbox: 'read-only', approvalPolicy: 'on-request' }],
  ['workspace-write', { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
  ['danger-full-access', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  // dsh/claude 风格别名
  ['full-access', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['full', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['acceptEdits', { sandbox: 'workspace-write', approvalPolicy: 'never' }],
  ['default', { sandbox: 'workspace-write', approvalPolicy: 'untrusted' }],
  // zcode 风格
  ['plan', { sandbox: 'read-only', approvalPolicy: 'on-request' }],
  ['bypassPermissions', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  ['yolo', { sandbox: 'danger-full-access', approvalPolicy: 'never' }],
  // zcode build/edit 近似映射到 workspace-write
  ['build', { sandbox: 'workspace-write', approvalPolicy: 'on-request' }],
  ['edit', { sandbox: 'workspace-write', approvalPolicy: 'never' }],
])

/** REST 层可用的权限模式集合（zcode MODES 同名导出，路由层用 MODES.has() 校验） */
export const MODES = new Set(PRESETS.keys())

export class EngineError extends Error {
  constructor(message, { code, data } = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.data = data
  }
}

/** unix 秒 → ms（codex 时间戳是秒；无效值原样返回） */
const msOf = v => (typeof v === 'number' && v > 0 && v < 1e12 ? v * 1000 : v)

/** dsh goal 视图投影（对齐 dsh src/collaboration.ts 的 target 形状） */
function goalView(goal) {
  if (!goal || typeof goal !== 'object') return null
  return {
    objective: goal.objective ?? '',
    status: goal.status ?? 'active',
    tokenBudget: goal.tokenBudget ?? undefined,
    tokensUsed: goal.tokensUsed ?? undefined,
    timeUsedSeconds: goal.timeUsedSeconds ?? undefined,
    createdAt: msOf(goal.createdAt) ?? undefined,
    updatedAt: msOf(goal.updatedAt) ?? undefined,
  }
}

export class CodexEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.codexBin  codex 可执行文件（缺省 'codex'，按 PATH 解析）
   * @param {string} [opts.cwd]     引擎进程 cwd（会话自带 workspace）
   * @param {(level,msg,extra?)=>void} opts.log
   * @param {number} [opts.requestTimeoutMs]
   * @param {number} [opts.turnStallTimeoutMs]
   */
  constructor({ codexBin, cwd, log, requestTimeoutMs = 120000, turnStallTimeoutMs = 180_000, interactionTimeoutMs = 10 * 60_000 } = {}) {
    super()
    this.codexBin = codexBin || 'codex'
    this.cwd = cwd
    this.log = log || (() => {})
    this.requestTimeoutMs = requestTimeoutMs
    /** 一轮「无事件停滞」判定间隔（停滞看门狗，语义对齐 pi/zcode 修复） */
    this.turnStallTimeoutMs = Number(turnStallTimeoutMs) > 0 ? Number(turnStallTimeoutMs) : 180_000
    /** 反向请求（审批/提问）挂起超时：到点自动 decline，防队列悬挂 */
    this.interactionTimeoutMs = Number(interactionTimeoutMs) > 0 ? Number(interactionTimeoutMs) : 10 * 60_000
    this.child = null
    this.nextId = 1
    this.pending = new Map() // id -> {resolve,reject,timer}
    this.ring = new Map()    // threadId -> {events: [], eventSeq: 0}
    /** threadId -> 会话索引 {threadId, cwd, title, mode, planEnabled, baseMode, model, effort, systemPrompt, activeTurnId, createdAt, updatedAt} */
    this.threads = new Map()
    /** threadId -> {items:[{content,status}], explanation}（item/plan/delta 与 turn/plan/updated 聚合） */
    this.planState = new Map()
    /** server→client 审批/提问挂起队列：msgId -> {msgId, method, params, sessionId, kind, at, timer} */
    this.interactions = new Map()
    this.catalogCache = null
    this.ringLimit = 4000
    this.startingPromise = null
    this.handshakeDone = false
    this.stopping = false
    this.restartTimer = null
    this.exitInfo = null
    /** 契约 3.1：codex 原生支持会话级 systemPrompt（developerInstructions） */
    this.supportsSystemPrompt = true
  }

  get running() {
    return !!this.child && this.child.exitCode === null
  }

  /** zcode 兼容视图：threads 索引同时充当 modeState（条目含 {mode, planEnabled}） */
  get modeState() {
    return this.threads
  }

  start() {
    if (this.running) return
    if (this.startingPromise) return this.startingPromise
    this.stopping = false
    this.exitInfo = null
    this.handshakeDone = false
    this.log('info', `engine spawning: ${this.codexBin} app-server`)
    const child = spawn(this.codexBin, ['app-server'], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    })
    this.child = child
    let stdoutBuf = ''
    child.stdout.on('data', d => {
      stdoutBuf += d.toString('utf8')
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx)
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (line.trim()) this.#handleLine(line)
      }
      if (stdoutBuf.length > 1 << 20) stdoutBuf = '' // defensive: unframed garbage
    })
    let stderrTail = []
    child.stderr.on('data', d => {
      stderrTail.push(d.toString('utf8'))
      if (stderrTail.length > 50) stderrTail.shift()
    })
    this.stderrTail = stderrTail
    // spawn 失败（ENOENT/EACCES 等）只触发 'error'、不触发 'exit'：必须单独兜住，
    // 否则未处理的 'error' 事件会把整个服务进程打崩。清理动作与 exit 路径同款。
    let errorHandled = false
    child.on('error', err => {
      if (errorHandled) return
      errorHandled = true
      const tail = (stderrTail || []).join('').trim()
      if (tail) this.log('warn', `engine stderr tail: ${tail.slice(-800)}`)
      this.log('warn', `engine spawn failed: ${err.message}（agent CLI 路径不可用？请检查配置 codexBin）`)
      this.exitInfo = { code: null, signal: 'spawn-error', at: Date.now() }
      this.child = null
      const e = new EngineError(`engine spawn failed: ${err.message}`, { code: 'ENGINE_EXITED' })
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(e)
      }
      this.pending.clear()
      this.emit('engine-exit', this.exitInfo)
      this.startingPromise = null
      // CLI 路径不存在时按 3s 自动重启只会无限失败刷屏：不自动重启，
      // 留给下一次请求的 ensureReady() 按需重试。
    })
    child.on('exit', (code, signal) => {
      const tail = (stderrTail || []).join('').trim()
      if (tail) this.log('warn', `engine stderr tail: ${tail.slice(-800)}`)
      this.log('warn', `engine exited code=${code} signal=${signal}`)
      this.exitInfo = { code, signal, at: Date.now() }
      this.child = null
      const err = new EngineError(`engine exited (code=${code} signal=${signal})`, { code: 'ENGINE_EXITED' })
      for (const p of this.pending.values()) {
        clearTimeout(p.timer)
        p.reject(err)
      }
      this.pending.clear()
      this.emit('engine-exit', this.exitInfo)
      if (!this.stopping) {
        const delay = 3000
        this.log('info', `engine restart in ${delay}ms`)
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          try { this.start() } catch (e) { this.log('error', `engine restart failed: ${e.message}`) }
        }, delay)
      }
    })
    const starting = this.#handshake().then(() => { this.startingPromise = null })
      .catch(e => { this.startingPromise = null; throw e })
    starting.catch(() => {}) // 防「未处理拒绝」告警；调用方 await startingPromise 仍能拿到真实错误
    this.startingPromise = starting
  }

  /** 握手：initialize → initialized 通知。失败只影响首个请求（pending reject），不崩溃进程。 */
  async #handshake(timeoutMs = 30000) {
    await this.request('initialize', {
      clientInfo: { name: 'codex-web-service', title: 'codex-web-service', version: '0.1.0' },
    }, { timeoutMs })
    // initialized 是通知（无 id、无响应），发出后握手完成
    try {
      this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n')
    } catch { /* gone */ }
    this.handshakeDone = true
  }

  /** Spawn + 等握手完成 + 用廉价请求证明 JSON-RPC 回路可用。 */
  async ensureReady(timeoutMs = 30000) {
    if (this.running && this.handshakeDone) return
    this.start()
    if (this.startingPromise) {
      const t = setTimeout(() => { /* 防呆：ensureReady 超时不 reject，交给具体请求的 timeout */ }, timeoutMs)
      clearTimeout(t)
      try { await this.startingPromise } catch { /* 由下面的探测请求给出真实错误 */ }
    }
    await this.request('thread/list', { limit: 1 }, { timeoutMs })
  }

  stop() {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    // 反向请求（审批/提问）的自动 decline 定时器随子进程一起作废：
    // 不清的话每个挂起交互的 10 分钟 setTimeout 都会吊住事件循环（测试进程不退出）
    for (const it of this.interactions.values()) {
      if (it.timer) clearTimeout(it.timer)
    }
    this.interactions.clear()
    if (!this.child) return
    try { this.child.stdin.end() } catch { /* already gone */ }
    const child = this.child
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 3000)
    child.once('exit', () => clearTimeout(killTimer))
  }

  #handleLine(line) {
    let msg
    try { msg = JSON.parse(line) } catch {
      this.log('warn', `non-JSON engine line dropped: ${line.slice(0, 120)}`)
      return
    }
    if (msg.method && msg.id !== undefined) {
      this.#handleServerRequest(msg)
      return
    }
    if (msg.id !== undefined) {
      const p = this.pending.get(msg.id)
      if (!p) return
      this.pending.delete(msg.id)
      clearTimeout(p.timer)
      if (msg.error) {
        p.reject(new EngineError(msg.error.message || 'engine error', { code: msg.error.code, data: msg.error.data }))
      } else {
        p.resolve(msg.result)
      }
      return
    }
    if (msg.method && typeof msg.method === 'string' && /\/|^[a-z]/.test(msg.method)) {
      this.#handleNotification(msg.method, msg.params || {})
      return
    }
    this.emit('engine-notify', msg)
  }

  /** server→client 反向请求：审批/提问类登记挂起队列，其余未知请求回答 {} */
  #handleServerRequest(msg) {
    const respond = result => {
      try { this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n') } catch { /* gone */ }
    }
    const QUESTION_METHODS = new Set([
      'item/tool/requestUserInput',
      'mcpServer/elicitation/request',
    ])
    const APPROVAL_METHODS = new Set([
      'item/commandExecution/requestApproval',
      'item/fileChange/requestApproval',
      'item/permissions/requestApproval',
      // 旧版（legacy turns）审批方法
      'execCommandApproval',
      'applyPatchApproval',
    ])
    if (QUESTION_METHODS.has(msg.method) || APPROVAL_METHODS.has(msg.method)) {
      const params = msg.params || {}
      const sessionId = params.threadId || params.conversationId
      const entry = {
        msgId: msg.id, // 原始类型（codex RequestId 可为 string 或 int64），回写时原样使用
        method: msg.method,
        kind: APPROVAL_METHODS.has(msg.method) ? 'approval' : 'user_input',
        params,
        sessionId,
        at: Date.now(),
      }
      // Map 键统一字符串化（数字 id 与 REST batchId 字符串能对上）
      this.interactions.set(String(msg.id), entry)
      entry.timer = setTimeout(() => {
        if (this.interactions.delete(String(msg.id))) {
          this.log('warn', `interaction ${msg.method} timed out, auto-declining`)
          respond(this.#declineAnswer(msg.method))
        }
      }, this.interactionTimeoutMs)
      this.emit('interaction', entry)
      return
    }
    // 未知 server→client 请求（如 account/chatgptAuthTokens/refresh、item/tool/call）：空对象应答
    this.log('info', `engine svc-request ${msg.method} answered {}`)
    respond({})
  }

  /** 超时/全空答复时的默认否定应答（按方法给协议正确的形状） */
  #declineAnswer(method) {
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval'
      || method === 'execCommandApproval' || method === 'applyPatchApproval') return { decision: 'decline' }
    if (method === 'item/tool/requestUserInput') return { answers: {} }
    if (method === 'mcpServer/elicitation/request') return { action: 'decline' }
    return { decision: 'decline' }
  }

  /** 挂起的提问/授权批次（对齐 dsh /sessions/:id/questions 的 batches 形状） */
  listQuestions(sessionId) {
    const out = []
    for (const it of this.interactions.values()) {
      if (sessionId && it.sessionId !== sessionId) continue
      const isQuestion = it.kind === 'user_input'
      out.push({
        batchId: String(it.msgId),
        kind: it.kind,
        at: it.at,
        sessionId: it.sessionId,
        prompt: isQuestion ? (it.params?.questions?.map(q => q.question).filter(Boolean).join('\n') || undefined) : (it.params?.reason || undefined),
        toolName: it.params?.tool || (it.kind === 'approval' ? (it.method.includes('fileChange') ? 'fileChange' : 'commandExecution') : undefined),
        questions: isQuestion && Array.isArray(it.params?.questions)
          ? it.params.questions.map(q => ({
            id: q.id,
            question: q.question,
            header: q.header,
            ...(q.options ? { options: q.options } : {}),
            ...(typeof q.isSecret === 'boolean' ? { isSecret: q.isSecret } : {}),
          }))
          : [],
        ...(it.kind === 'approval' ? { approval: { method: it.method, command: it.params?.command, reason: it.params?.reason, cwd: it.params?.cwd } } : {}),
      })
    }
    return out
  }

  /**
   * 答复挂起批次。接受两种形状：
   *  - 原生客户端形式 {action:'accept'|'decline', content?, freeText?, optionId?, reason?}
   *  - dsh 兼容形式 {answers:[{id, selected[], custom?}]}（全空答复视为 decline）
   * 返回 {ok, batchId?, answered|code, error?}；answered 为答复条数（number，契约 3.3）。
   */
  answerQuestion(batchId, body) {
    const it = this.interactions.get(batchId)
    if (!it) return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
    let result
    let answeredCount = 0
    if (body && typeof body === 'object' && Array.isArray(body.answers)) {
      if (body.answers.length === 0) return { ok: false, code: 'BAD_REQUEST', error: 'answers 不能为空' }
      const meaningful = body.answers.some(a => (Array.isArray(a?.selected) && a.selected.length > 0) || (typeof a?.custom === 'string' && a.custom))
      if (!meaningful) result = this.#declineAnswer(it.method)
      else if (it.method === 'item/tool/requestUserInput') {
        // {answers: {<questionId>: {answers: [选中项...]}}}
        const byId = {}
        for (const a of body.answers) {
          const sel = []
          if (Array.isArray(a?.selected)) for (const s of a.selected) sel.push(String(s))
          if (typeof a?.custom === 'string' && a.custom) sel.push(a.custom)
          byId[String(a?.id ?? '')] = { answers: sel }
          answeredCount += 1
        }
        result = { answers: byId }
      } else if (it.method === 'mcpServer/elicitation/request') {
        const content = {}
        for (const a of body.answers) {
          if (typeof a?.id === 'string' && a.id) {
            const sel = Array.isArray(a?.selected) ? a.selected.map(String) : []
            content[a.id] = sel.length === 1 ? sel[0] : sel
            answeredCount += 1
          }
        }
        result = { action: 'accept', content }
      } else {
        // 审批类收到 dsh 选项式答复：有任意选择即 accept
        result = { decision: 'accept' }
        answeredCount = 1
      }
    } else if (body && typeof body === 'object' && typeof body.action === 'string') {
      const action = body.action === 'accept' ? 'accept' : body.action === 'acceptForSession' ? 'acceptForSession' : body.action === 'cancel' ? 'cancel' : 'decline'
      if (it.method === 'item/tool/requestUserInput') {
        // 原生形状经 action 通道到达：content.answers 直接透传
        const content = body?.content?.answers
        result = content && typeof content === 'object' ? { answers: content } : this.#declineAnswer(it.method)
        // action 形状按「本批次已答复」计 1 条（decline 也算一次答复）
        answeredCount = 1
      } else if (it.method === 'mcpServer/elicitation/request') {
        result = { action }
        if (body.content !== undefined) result.content = body.content
        answeredCount = 1
      } else {
        result = { decision: action }
        answeredCount = 1
      }
    } else {
      return { ok: false, code: 'BAD_REQUEST', error: '需要 {action,...} 或 {answers:[...]} 形状的答复' }
    }
    clearTimeout(it.timer)
    this.interactions.delete(batchId)
    try {
      this.child?.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: it.msgId, result }) + '\n')
    } catch (e) {
      return { ok: false, code: 'ENGINE_ERROR', error: e.message }
    }
    return { ok: true, batchId, answered: answeredCount, sessionId: it.sessionId }
  }

  // ---------- 通知 → ring 事件翻译 ----------

  #handleNotification(method, params) {
    const threadId = params.threadId || params.conversationId
    switch (method) {
      case 'turn/started': {
        if (!threadId) return
        const st = this.threads.get(threadId)
        if (st) { st.activeTurnId = params.turn?.id; st.updatedAt = Date.now() }
        this.#ring(threadId, 'turn.started', { turnId: params.turn?.id, turnNumber: undefined })
        return
      }
      case 'turn/completed': {
        if (!threadId) return
        const st = this.threads.get(threadId)
        const turn = params.turn || {}
        const failed = turn.status === 'failed'
        if (st) { st.activeTurnId = null; st.updatedAt = Date.now() }
        this.#ring(threadId, failed ? 'turn.failed' : 'turn.completed', {
          turnId: turn.id,
          response: this.#drainTurnText(threadId, turn.id),
          usage: this.#usageOf(threadId),
          duration: Number(turn.durationMs) || undefined,
          resultType: failed ? 'error' : (turn.status === 'interrupted' ? 'interrupted' : 'completed'),
          error: turn.error?.message,
        })
        return
      }
      case 'item/agentMessage/delta': {
        if (!threadId) return
        this.#pushTurnText(threadId, params.turnId, params.delta || '')
        this.#ring(threadId, 'model.streaming', { kind: 'text_delta', delta: params.delta || '', turnId: params.turnId })
        return
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta': {
        if (!threadId) return
        this.#ring(threadId, 'model.streaming', { kind: 'reasoning_delta', delta: params.delta || '', turnId: params.turnId })
        return
      }
      case 'item/reasoning/summaryPartAdded':
        return
      case 'item/started': {
        if (!threadId || !params.item) return
        const item = params.item
        if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
          this.#ring(threadId, 'model.streaming', {
            kind: 'tool_call',
            toolCallId: item.id,
            toolName: item.type,
            input: item.type === 'commandExecution' ? { command: item.command, cwd: item.cwd } : (item.query ?? item.tool ?? {}),
            turnId: params.turnId,
          })
        }
        return
      }
      case 'item/completed': {
        if (!threadId || !params.item) return
        const item = params.item
        if (['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch', 'dynamicToolCall'].includes(item.type)) {
          const content = item.type === 'commandExecution' ? (item.aggregatedOutput ?? '')
            : item.type === 'fileChange' ? JSON.stringify(item.changes ?? [])
              : item.type === 'webSearch' ? (item.query ?? '')
                : JSON.stringify(item.result ?? item.output ?? {})
          this.#ring(threadId, 'tool.updated', {
            kind: 'result',
            toolCallId: item.id,
            result: { success: !item.error, content: typeof content === 'string' ? content : JSON.stringify(content ?? '') },
            duration: Number(item.durationMs) || undefined,
            turnId: params.turnId,
          })
        }
        if (item.type === 'agentMessage') {
          // item/completed 的全文兜底（有 delta 流时 drain 已收，去重交给路由层）
          if (params.turnId && typeof item.text === 'string' && item.text && !this.#turnText(threadId, params.turnId)) {
            this.#setTurnText(threadId, params.turnId, item.text)
          }
        }
        return
      }
      case 'item/plan/delta': {
        if (!threadId) return
        this.#appendPlan(threadId, params.itemId, params.delta || '')
        return
      }
      case 'turn/plan/updated': {
        if (!threadId) return
        const todos = Array.isArray(params.plan) ? params.plan.map(x => ({
          content: typeof x?.task === 'string' ? x.task : String(x?.text ?? x ?? ''),
          status: x?.status === 'completed' ? 'completed' : x?.status === 'inProgress' || x?.status === 'in_progress' ? 'in_progress' : 'pending',
        })) : undefined
        this.#setPlan(threadId, todos, params.explanation)
        this.#ring(threadId, 'plan.updated', { todos: todos ?? [], explanation: params.explanation, turnId: params.turnId })
        return
      }
      case 'thread/tokenUsage/updated': {
        if (!threadId || !params.tokenUsage) return
        this.usageByThread = this.usageByThread || new Map()
        this.usageByThread.set(threadId, params.tokenUsage)
        this.#ring(threadId, 'turn.usage', { usage: this.#usageOf(threadId), turnId: params.turnId })
        return
      }
      case 'thread/name/updated': {
        if (!threadId) return
        const st = this.threads.get(threadId)
        if (st) st.title = params.threadName || st.title
        return
      }
      case 'thread/compacted': {
        if (!threadId) return
        this.#ring(threadId, 'thread.compacted', {})
        return
      }
      case 'error': {
        // 全局错误通知：message 直接透传（无 threadId 归属）
        if (threadId) this.#ring(threadId, 'error', { message: params.message || 'Execution error' })
        return
      }
      case 'thread/started':
      case 'thread/status/changed':
      case 'thread/archived':
      case 'thread/goal/updated':
      case 'thread/goal/cleared':
      case 'turn/diff/updated':
      case 'item/fileChange/patchUpdated':
      case 'item/fileChange/outputDelta':
      case 'item/commandExecution/outputDelta':
      case 'item/commandExecution/terminalInteraction':
      case 'item/mcpToolCall/progress':
      case 'warning':
      case 'configWarning':
      case 'deprecationNotice':
      case 'fs/changed':
      case 'project/changed':
      case 'process/exited':
      case 'thread/environment/connected':
      case 'thread/environment/disconnected':
      case 'thread/queue/changed':
      case 'thread/readState/changed':
      case 'thread/prediction/updated':
      case 'thread/project/updated':
      case 'thread/settings/updated':
      case 'remoteControl/status/changed':
      case 'model/rerouted':
      case 'model/safetyBuffering/updated':
      case 'model/verification':
      case 'account/updated':
      case 'account/login/completed':
      case 'account/rateLimits/updated':
        // 对 REST 消费者无意义或已单独处理的通知：静默（engine-notify 事件保留给调试）
        this.emit('engine-notify', { method, params })
        return
      default:
        this.emit('engine-notify', { method, params })
    }
  }

  // ----- turn 文本聚合（response 兜底）：delta 累积，turn/completed 时 drain -----

  #turnTexts = new Map() // `${threadId}:${turnId}` -> string

  #turnText(threadId, turnId) {
    return this.#turnTexts.get(`${threadId}:${turnId}`) || ''
  }

  #pushTurnText(threadId, turnId, delta) {
    if (!turnId) return
    const key = `${threadId}:${turnId}`
    this.#turnTexts.set(key, (this.#turnTexts.get(key) || '') + delta)
    // 防泄漏：只保留最近 32 轮文本
    if (this.#turnTexts.size > 32) {
      const first = this.#turnTexts.keys().next().value
      this.#turnTexts.delete(first)
    }
  }

  #setTurnText(threadId, turnId, text) {
    this.#turnTexts.set(`${threadId}:${turnId}`, text)
  }

  #drainTurnText(threadId, turnId) {
    const key = `${threadId}:${turnId}`
    const text = this.#turnTexts.get(key) || ''
    this.#turnTexts.delete(key)
    return text.trim()
  }

  // ----- 计划（todos）聚合 -----

  #planDeltas = new Map() // `${threadId}:${itemId}` -> string

  #appendPlan(threadId, itemId, delta) {
    if (!itemId) return
    const key = `${threadId}:${itemId}`
    this.#planDeltas.set(key, (this.#planDeltas.get(key) || '') + delta)
    const plan = this.planState.get(threadId) || { items: [], explanation: undefined }
    const text = this.#planDeltas.get(key).trim()
    const content = text.replace(/^[-*\d.\s]+/, '').trim()
    const found = plan.items.find(x => x.itemId === itemId)
    if (found) found.content = content
    else plan.items.push({ itemId, content, status: 'pending' })
    this.planState.set(threadId, plan)
    this.#ring(threadId, 'plan.updated', { todos: this.#todosOf(threadId) })
  }

  #setPlan(threadId, todos, explanation) {
    const plan = this.planState.get(threadId) || { items: [] }
    if (todos) plan.items = todos.map(t => ({ content: t.content, status: t.status }))
    if (explanation !== undefined) plan.explanation = explanation
    this.planState.set(threadId, plan)
  }

  #todosOf(threadId) {
    const plan = this.planState.get(threadId)
    if (!plan) return []
    return plan.items
      .filter(x => typeof x.content === 'string' && x.content.trim())
      .map(x => ({
        content: x.content.trim(),
        status: x.status === 'completed' || x.status === 'in_progress' ? x.status : 'pending',
      }))
  }

  // ----- token 用量投影（codex TokenUsageBreakdown → zcode 路由消费的字段名） -----

  #usageOf(threadId) {
    const u = this.usageByThread?.get(threadId)
    if (!u) return undefined
    const pick = t => {
      if (!t || typeof t !== 'object') return undefined
      return {
        inputTokens: Number(t.inputTokens) || 0,
        cacheReadTokens: Number(t.cachedInputTokens) || 0,
        cacheWriteTokens: Number(t.cacheWriteInputTokens) || 0,
        outputTokens: (Number(t.outputTokens) || 0) + (Number(t.reasoningOutputTokens) || 0),
        totalTokens: Number(t.totalTokens) || undefined,
        reasoningOutputTokens: Number(t.reasoningOutputTokens) || undefined,
      }
    }
    return pick(u.total) || pick(u.last)
  }

  /** 追加一条 ring 事件并广播（zcode 同构：{sessionId, seq, eventId, type, payload, timestamp}） */
  #ring(threadId, type, payload = {}) {
    let entry = this.ring.get(threadId)
    if (!entry) {
      entry = { events: [], eventSeq: 0 }
      this.ring.set(threadId, entry)
    }
    entry.eventSeq += 1
    if (entry.events.length > this.ringLimit) entry.events.splice(0, entry.events.length - this.ringLimit)
    const ev = {
      sessionId: threadId,
      seq: entry.eventSeq,
      eventId: `${threadId}:${entry.eventSeq}`,
      type,
      payload,
      timestamp: Date.now(),
    }
    entry.events.push(ev)
    this.emit('session-event', ev)
    return ev
  }

  /**
   * @returns {Promise<any>} result payload
   */
  request(method, params = {}, { timeoutMs } = {}) {
    if (!this.running) this.start()
    const id = this.nextId++
    const child = this.child
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new EngineError(`engine request timeout: ${method}`, { code: 'TIMEOUT' }))
      }, timeoutMs ?? this.requestTimeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new EngineError(`engine write failed: ${e.message}`, { code: 'WRITE_FAILED' }))
      }
    })
  }

  // ---- session-facing helpers -------------------------------------------

  /** 预设名 → {sandbox, approvalPolicy}（未知返回 undefined） */
  resolvePreset(mode) {
    return PRESETS.get(mode)
  }

  /** 会话索引投影（REST 层与 zcode session 形状兼容的视图） */
  #threadView(threadId) {
    const st = this.threads.get(threadId)
    if (!st) return undefined
    return {
      sessionId: threadId,
      id: threadId,
      title: st.title || '',
      mode: this.effectiveMode(threadId) || st.mode,
      status: st.activeTurnId ? 'running' : 'idle',
      workspace: { workspacePath: st.cwd },
      createdAt: st.createdAt,
      updatedAt: st.updatedAt,
      model: st.model,
    }
  }

  /**
   * 创建会话：thread/start（原生 developerInstructions = 会话级 systemPrompt）。
   * 返回 {session, requestedMode, thread}（session 投影与 zcode 同形）。
   */
  async createSession({ workspacePath, mode, model, thoughtLevel, developerInstructions, effort } = {}) {
    if (!workspacePath) throw new EngineError('workspacePath is required', { code: 'INVALID_PARAMS' })
    await this.ensureReady()
    const preset = mode ? (PRESETS.get(mode) || PRESETS.get('workspace-write')) : PRESETS.get('workspace-write')
    const params = {
      cwd: workspacePath,
      ephemeral: false,
      approvalPolicy: preset.approvalPolicy,
      sandbox: preset.sandbox,
    }
    if (developerInstructions) params.developerInstructions = developerInstructions
    if (model?.model) {
      params.model = model.model
      if (model.provider) params.modelProvider = model.provider
    }
    const eff = effort || thoughtLevel
    // thread/start 无 effort 参数（effort 属 turn 级）；先记入索引，首轮 turn/start 生效
    const result = await this.request('thread/start', params)
    const thread = result?.thread
    const threadId = thread?.id
    if (!threadId) throw new EngineError('thread/start returned no thread id', { code: 'PROTOCOL', data: result })
    const now = Date.now()
    this.threads.set(threadId, {
      threadId,
      cwd: thread.cwd || workspacePath,
      title: thread.name || thread.preview || '',
      mode: mode && PRESETS.has(mode) ? mode : 'workspace-write',
      planEnabled: false,
      model: model?.model || thread.model || null,
      provider: model?.provider || thread.modelProvider || null,
      effort: eff || null,
      systemPrompt: developerInstructions || '',
      activeTurnId: null,
      createdAt: msOf(thread.createdAt) || now,
      updatedAt: msOf(thread.updatedAt) || now,
    })
    if (!this.ring.has(threadId)) this.ring.set(threadId, { events: [], eventSeq: 0 })
    const session = this.#threadView(threadId)
    return { session, requestedMode: session.mode, thread: thread ?? undefined }
  }

  /** 恢复（加载）既有线程：thread/resume。opts.developerInstructions 覆盖开发者指令。 */
  async resumeSession({ sessionId, developerInstructions } = {}) {
    if (!sessionId) throw new EngineError('sessionId is required', { code: 'INVALID_PARAMS' })
    await this.ensureReady()
    const params = { threadId: sessionId, excludeTurns: true }
    const st = this.threads.get(sessionId)
    if (developerInstructions) params.developerInstructions = developerInstructions
    if (st) {
      const preset = PRESETS.get(st.planEnabled ? 'plan' : st.mode)
      if (preset) {
        params.approvalPolicy = preset.approvalPolicy
        params.sandbox = preset.sandbox
      }
      if (st.model) params.model = st.model
    }
    const result = await this.request('thread/resume', params)
    const thread = result?.thread
    if (!st) {
      const now = Date.now()
      this.threads.set(sessionId, {
        threadId: sessionId,
        cwd: thread?.cwd || undefined,
        title: thread?.name || thread?.preview || '',
        mode: 'workspace-write',
        planEnabled: false,
        model: thread?.model || null,
        provider: thread?.modelProvider || null,
        effort: thread?.reasoningEffort || null,
        systemPrompt: developerInstructions || '',
        activeTurnId: null,
        createdAt: msOf(thread?.createdAt) || now,
        updatedAt: msOf(thread?.updatedAt) || now,
      })
    } else if (developerInstructions !== undefined) {
      st.systemPrompt = developerInstructions
    }
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    return result
  }

  /** SandboxMode 字符串 → turn/start 的 sandboxPolicy 对象（v2 是 tagged union） */
  #sandboxPolicyOf(sandboxMode) {
    switch (sandboxMode) {
      case 'read-only': return { type: 'readOnly' }
      case 'danger-full-access': return { type: 'dangerFullAccess' }
      case 'workspace-write':
      default: return { type: 'workspaceWrite' }
    }
  }

  async send(sessionId, content, extra = {}) {
    const st = this.threads.get(sessionId)
    const params = {
      threadId: sessionId,
      input: [{ type: 'text', text: String(content) }],
    }
    if (st?.model) params.model = st.model
    if (st?.effort) params.effort = st.effort
    const preset = st ? PRESETS.get(st.planEnabled ? 'plan' : st.mode) : undefined
    if (preset) {
      params.approvalPolicy = preset.approvalPolicy
      params.sandboxPolicy = this.#sandboxPolicyOf(preset.sandbox)
    }
    return this.request('turn/start', { ...params, ...extra })
  }

  /** 发送消息；线程未加载/未知时报错则先 resume 再重试一次。 */
  async sendActive(sessionId, content, extra = {}) {
    try {
      return await this.send(sessionId, content, extra)
    } catch (e) {
      const msg = String(e.message).toLowerCase()
      if (!msg.includes('not found') && !msg.includes('not loaded') && !msg.includes('no such')) throw e
      await this.resumeSession({ sessionId })
      return this.send(sessionId, content, extra)
    }
  }

  /**
   * 等待一轮完成并收集文本/思考/工具调用/token 账本（停滞看门狗语义与 zcode 一致）。
   * 游标语义：只处理订阅之后的事件；未见 turn.started 前的 turn.completed 属于上一轮，忽略。
   */
  waitTurn(sessionId, { timeoutMs = 0, stallTimeoutMs } = {}) {
    const stallGap = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs)
      : Number(timeoutMs) > 0 ? Number(timeoutMs)
        : (this.turnStallTimeoutMs || 180_000)
    return new Promise(resolve => {
      const cursor = this.ringEventSeq(sessionId)
      let content = ''
      let reasoning = ''
      let toolCalls = []
      let usage
      let sawTurnStart = false
      let settled = false
      let timer = null

      const finish = (result) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.off('session-event', onEvent)
        resolve({
          content: (result?.response ?? content).trim(),
          reasoning: reasoning || undefined,
          toolCalls,
          usage,
          resultType: result?.resultType,
          stalled: result?.stalled === true,
        })
      }

      /** 重置停滞看门狗：任何一条新的本会话事件都证明这轮还活着 */
      const armStall = () => {
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          // 尽力 stop 当前轮；引擎已退出/不可写时静默跳过（不能反过来触发引擎重启）
          try {
            if (this.running) this.stopSession(sessionId).catch(() => {})
          } catch { /* gone */ }
          finish({ response: content, stalled: true })
        }, stallGap)
      }

      const onEvent = ev => {
        if (ev.sessionId !== sessionId) return
        const seq = ev.seq
        if (typeof seq === 'number' && seq <= cursor) return
        armStall()
        const t = ev.type
        const p = ev.payload || {}
        if (t === 'turn.started') { sawTurnStart = true; return }
        if (t === 'model.streaming' && p.kind === 'text_delta') { content += p.delta || ''; return }
        if (t === 'model.streaming' && p.kind === 'reasoning_delta') { reasoning += p.delta || ''; return }
        // 工具调用（item/started 恰一次）；item/completed 是执行结果
        if (t === 'model.streaming' && p.kind === 'tool_call' && p.toolCallId) {
          toolCalls.push({ id: p.toolCallId, name: p.toolName, arguments: p.input ?? {} })
          return
        }
        if (t === 'tool.updated' && p.kind === 'result' && p.toolCallId) {
          const r = p.result || {}
          const last = [...toolCalls].reverse().find(x => x.id === p.toolCallId)
          if (last) {
            last.result = typeof r.content === 'string' ? r.content : JSON.stringify(r ?? '')
            last.isError = r.success === false
          }
          return
        }
        if (p && typeof p.usage === 'object' && p.usage !== null) usage = p.usage
        if (t === 'turn.completed' || t === 'turn.failed') {
          if (!sawTurnStart) return // 上一轮的收尾，不属于本次提交
          finish(p)
        }
      }

      armStall()
      this.on('session-event', onEvent)
    })
  }

  /**
   * 模型目录：model/list + config/read 投影；缓存 5 分钟（纯 TTL）。
   * available 形状与 zcode 路由消费一致：[{ref:{providerId,modelId}, label, providerLabel,
   *   contextWindow?, reasoning:{levels:[{value,label}], defaultLevel}}]
   */
  async modelCatalog() {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 5 * 60_000 && this.catalogCache.available.length) {
      return { available: this.catalogCache.available, current: this.catalogCache.current }
    }
    await this.ensureReady()
    const [list, cfg, providers] = await Promise.all([
      this.request('model/list', {}).catch(() => ({ data: [] })),
      this.request('config/read', { includeLayers: false }).catch(() => ({})),
      this.request('modelProvider/list', {}).catch(() => ({ data: [] })),
    ])
    const providerName = new Map()
    for (const p of providers?.data ?? []) providerName.set(p.id, p.name || p.id)
    const defaultProvider = cfg?.config?.model_provider || providers?.defaultProviderId || 'codex'
    const available = (list?.data ?? []).filter(m => !m.hidden).map(m => ({
      ref: { providerId: defaultProvider, modelId: m.id },
      label: m.displayName || m.id,
      providerLabel: providerName.get(defaultProvider) || defaultProvider,
      description: m.description || undefined,
      reasoning: Array.isArray(m.supportedReasoningEfforts) && m.supportedReasoningEfforts.length
        ? {
          levels: m.supportedReasoningEfforts.map(x => ({ value: x.reasoningEffort, label: x.description || x.reasoningEffort })),
          defaultLevel: m.defaultReasoningEffort || undefined,
        }
        : undefined,
    }))
    const currentCfg = cfg?.config || {}
    const current = currentCfg.model
      ? {
        providerId: currentCfg.model_provider || defaultProvider,
        modelId: currentCfg.model,
        options: currentCfg.model_reasoning_effort ? { reasoningLevel: currentCfg.model_reasoning_effort } : {},
      }
      : (available[0] ? { providerId: available[0].ref.providerId, modelId: available[0].ref.modelId, options: {} } : undefined)
    this.catalogCache = { at: Date.now(), available, current }
    return { available, current }
  }

  /** 配置级默认模型（config/read 的 model/model_provider/model_reasoning_effort） */
  async defaultModel() {
    await this.ensureReady()
    const cfg = await this.request('config/read', { includeLayers: false }).catch(() => ({}))
    const c = cfg?.config || {}
    if (!c.model) return undefined
    return {
      provider: c.model_provider || 'codex',
      model: c.model,
      reasoningEffort: c.model_reasoning_effort || undefined,
    }
  }

  /** 提供方列表（modelProvider/list；绝不回显 settings/凭据字段） */
  async listProviders() {
    await this.ensureReady()
    const result = await this.request('modelProvider/list', {}).catch(() => ({ data: [] }))
    return (result?.data ?? []).map(p => ({
      id: p.id,
      displayName: p.name || p.id,
      baseUrl: typeof p.baseUrl === 'string' && p.baseUrl ? p.baseUrl : undefined,
      canEdit: p.canEdit === true,
    }))
  }

  /** 全局默认模型写入：config/value/write 白名单键（model / model_provider / model_reasoning_effort） */
  async setDefaultModel({ provider, model, effort } = {}) {
    await this.ensureReady()
    const written = []
    if (model !== undefined && model !== null && String(model).trim()) {
      await this.request('config/value/write', { keyPath: 'model', value: String(model).trim(), mergeStrategy: 'replace' })
      written.push('model')
      this.catalogCache = null
    }
    if (provider !== undefined && provider !== null && String(provider).trim()) {
      await this.request('config/value/write', { keyPath: 'model_provider', value: String(provider).trim(), mergeStrategy: 'replace' })
      written.push('model_provider')
      this.catalogCache = null
    }
    if (effort !== undefined && effort !== null && String(effort).trim()) {
      await this.request('config/value/write', { keyPath: 'model_reasoning_effort', value: String(effort).trim(), mergeStrategy: 'replace' })
      written.push('model_reasoning_effort')
      this.catalogCache = null
    }
    return { written }
  }

  /**
   * 会话级切模型/推理档位：记入会话索引，下一次 turn/start 生效
   * （codex 无 session/setModel 等价物；turn/start 的 model/effort 是 per-turn 参数）。
   */
  async setModel(sessionId, providerId, modelId) {
    const st = this.threads.get(sessionId)
    if (!st) {
      await this.readSession(sessionId) // 未知线程：让 thread/read 给出真实错误
      throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    }
    st.model = modelId || st.model
    if (providerId) st.provider = providerId
    return { providerId: st.provider, modelId: st.model }
  }

  /** 会话级推理档位（turn/start 的 effort 参数，生效时机同 setModel） */
  setEffort(sessionId, effort) {
    const st = this.threads.get(sessionId)
    if (!st) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    st.effort = effort || null
    return { effort: st.effort }
  }

  /** 原生重命名：thread/name/set */
  async renameSession(sessionId, name) {
    const st = this.threads.get(sessionId)
    if (st) st.title = name
    return this.request('thread/name/set', { threadId: sessionId, name: String(name) })
  }

  /** 长期目标操作（原生 thread/goal/*）：action ∈ show|set|replace|pause|resume|clear */
  async goalAction(sessionId, action, objective) {
    await this.ensureReady()
    if (action === 'clear') {
      await this.request('thread/goal/clear', { threadId: sessionId })
      return { goal: null, cleared: true }
    }
    if (action === 'show') {
      const result = await this.request('thread/goal/get', { threadId: sessionId })
      return { goal: goalView(result?.goal) }
    }
    if (action === 'pause' || action === 'resume') {
      const result = await this.request('thread/goal/set', { threadId: sessionId, status: action === 'pause' ? 'paused' : 'active' })
      return { goal: goalView(result?.goal) }
    }
    // set / replace：objective 必填（路由层已校验）
    const params = { threadId: sessionId, objective: String(objective || '') }
    const result = await this.request('thread/goal/set', params)
    return { goal: goalView(result?.goal), startedTurn: false }
  }

  /** 手动压缩会话历史（原生 thread/compact/start，异步受理；完成时 thread/compacted 通知） */
  async compactSession(sessionId, _instructions) {
    await this.ensureReady()
    await this.request('thread/compact/start', { threadId: sessionId })
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  /** 会话当前工作目录（索引优先，thread/read 兜底） */
  async sessionCwd(sessionId) {
    const st = this.threads.get(sessionId)
    if (st?.cwd) return st.cwd
    try {
      const detail = await this.readSession(sessionId)
      return detail?.session?.workspace?.workspacePath
    } catch { /* fallthrough */ }
    const sessions = await this.listSessions({}).catch(() => [])
    const found = sessions.find(s => s.sessionId === sessionId)
    return found?.workspace?.workspacePath
  }

  /** 权限模式：记入会话索引，下一次 turn/start 以 {approvalPolicy, sandbox} 生效 */
  async setMode(sessionId, mode) {
    if (!PRESETS.has(mode)) {
      throw new EngineError(`mode must be one of ${[...PRESETS.keys()].join('/')}`, { code: 'INVALID_PARAMS' })
    }
    const st = this.threads.get(sessionId)
    if (!st) {
      await this.readSession(sessionId).catch(() => {})
    }
    const cur = this.threads.get(sessionId)
    if (cur) {
      if (mode === 'plan') { cur.planEnabled = true; cur.baseMode = cur.baseMode || cur.mode }
      else {
        cur.planEnabled = false
        cur.mode = mode
        if (cur.baseMode === mode) cur.baseMode = undefined
      }
    }
    return { sessionId, mode }
  }

  /**
   * 计划模式开关：v2 协议没有会话级计划模式开关——本服务以「read-only sandbox + on-request
   * 审批」的预设组合近似 plan 模式，状态由本服务记账（modeState），下一轮 turn/start 生效。
   */
  async setPlanMode(sessionId, active) {
    if (active) return this.setMode(sessionId, 'plan')
    const st = this.threads.get(sessionId)
    const base = st?.baseMode && PRESETS.has(st.baseMode) && st.baseMode !== 'plan' ? st.baseMode : 'workspace-write'
    return this.setMode(sessionId, base)
  }

  /** 取消当前轮：turn/interrupt {threadId, turnId}（无活动轮 → alreadyIdle） */
  stopSession(sessionId) {
    const st = this.threads.get(sessionId)
    const turnId = st?.activeTurnId
    if (!turnId) return Promise.resolve({ stopped: true, alreadyIdle: true })
    return this.request('turn/interrupt', { threadId: sessionId, turnId })
      .then(r => ({ stopped: true, ...(r ?? {}) }))
      .catch(e => {
        if (String(e.message).toLowerCase().includes('not found')) return { stopped: true, alreadyIdle: true }
        throw e
      })
  }

  /** 关闭会话：thread/archive（失败降级 thread/unsubscribe），ring 尽力清理 */
  async closeSession(sessionId) {
    this.ring.delete(sessionId)
    await this.ensureReady()
    try {
      await this.request('thread/archive', { threadId: sessionId })
    } catch (e) {
      // 归档失败（线程不存在/未持久化等）：尽力退订，让本服务侧状态先行清理
      this.log('warn', `thread/archive ${sessionId} failed (${e.message}); trying unsubscribe`)
      await this.request('thread/unsubscribe', { threadId: sessionId }).catch(() => {})
    }
    return { closed: true }
  }

  /** 会话列表：thread/list（updated_at 倒序）投影成 zcode 兼容条目 */
  async listSessions({ limit } = {}) {
    await this.ensureReady()
    const params = { sortKey: 'updated_at', sortDirection: 'desc' }
    if (limit != null) params.limit = limit
    const result = await this.request('thread/list', params)
    const data = Array.isArray(result?.data) ? result.data : []
    return data.map(t => {
      const threadId = t.id
      const st = this.threads.get(threadId)
      const view = this.#threadView(threadId)
      return {
        ...(view || {}),
        sessionId: threadId,
        id: threadId,
        title: st?.title || t.name || t.preview || 'Untitled Session',
        status: (st?.activeTurnId || t.status?.type === 'inProgress') ? 'running' : 'idle',
        workspace: { workspacePath: st?.cwd || t.cwd || undefined },
        createdAt: msOf(t.createdAt) || st?.createdAt,
        updatedAt: msOf(t.recencyAt) || msOf(t.updatedAt) || st?.updatedAt,
        preview: t.preview || undefined,
      }
    })
  }

  /** 会话详情：thread/read 投影（未知线程抛 message 含 'not found' 的错，路由层据此回 404） */
  async readSession(sessionId) {
    await this.ensureReady()
    const result = await this.request('thread/read', { threadId: sessionId, includeTurns: false })
    const t = result?.thread
    if (!t) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    const st = this.threads.get(sessionId)
    if (!st) {
      const now = Date.now()
      this.threads.set(sessionId, {
        threadId: sessionId,
        cwd: t.cwd,
        title: t.name || t.preview || '',
        mode: 'workspace-write',
        planEnabled: false,
        model: t.model || null,
        provider: t.modelProvider || null,
        effort: t.reasoningEffort || null,
        systemPrompt: '',
        activeTurnId: null,
        createdAt: msOf(t.createdAt) || now,
        updatedAt: msOf(t.updatedAt) || now,
      })
    } else {
      if (t.cwd && !st.cwd) st.cwd = t.cwd
      if (t.name && !st.title) st.title = t.name
      st.updatedAt = msOf(t.updatedAt) || st.updatedAt
    }
    const view = this.#threadView(sessionId)
    const cur = this.catalogCache?.current
    return {
      session: view,
      settings: {
        model: {
          current: st?.model
            ? { providerId: st.provider || cur?.providerId || 'codex', modelId: st.model, options: st.effort ? { reasoningLevel: st.effort } : {} }
            : (cur ? { ...cur } : undefined),
        },
        permission: { mode: this.effectiveMode(sessionId) || 'workspace-write' },
      },
      todos: this.#todosOf(sessionId),
      projection: { status: st?.activeTurnId ? 'running' : 'idle' },
    }
  }

  /** 会话详情（活跃度语义与 readSession 相同：codex 无卸载概念） */
  async readSessionActive(sessionId) {
    return this.readSession(sessionId)
  }

  /** ring 读取兜底（codex 无磁盘事件存储 API：重放只来自本进程 ring） */
  async events(sessionId, { afterSeq, limit } = {}) {
    const all = this.ring.get(sessionId)?.events || []
    let list = afterSeq != null ? all.filter(ev => (ev.seq ?? 0) > afterSeq) : all.slice()
    if (typeof limit === 'number' && limit > 0) list = list.slice(-limit)
    return { sessionId, events: list, eventSeq: this.ringEventSeq(sessionId) }
  }

  ringEventSeq(sessionId) {
    return this.ring.get(sessionId)?.eventSeq ?? 0
  }

  /** Effective permission mode: plan toggle wins over base mode. */
  effectiveMode(sessionId) {
    const st = this.threads.get(sessionId)
    if (!st) return null
    return st.planEnabled ? 'plan' : st.mode
  }

  /**
   * 契约 3.1：原生生效手段 —— developerInstructions。
   * 线程空闲（或尚未加载）时立即 thread/resume 覆盖开发者指令（等价 appendSystemPrompt 语义）；
   * 回合进行中拒绝：抛错（路由层转 applied:false + reason），不得谎报 applied。
   */
  async applySystemPrompt(sessionId, text) {
    const st = this.threads.get(sessionId)
    if (!st) {
      // 尚未在本进程登记（如重启后的恢复路径）：resume 携带新 developerInstructions
      await this.resumeSession({ sessionId, developerInstructions: text || undefined })
      return { applied: true }
    }
    if (st.activeTurnId) {
      throw new EngineError('当前回合进行中，systemPrompt 将在下一回合生效', { code: 'TURN_IN_PROGRESS' })
    }
    // createSession 已带同样的 developerInstructions 时无需再次 resume
    if ((st.systemPrompt || '') === (text || '')) return { applied: true }
    st.systemPrompt = text || ''
    await this.resumeSession({ sessionId, developerInstructions: text || undefined })
    return { applied: true }
  }

  /** 会话级 systemPrompt 当前值（尚未登记的线程返回 ''） */
  systemPromptOf(sessionId) {
    return this.threads.get(sessionId)?.systemPrompt || ''
  }

  /** 已装插件清单（plugin/list → dsh /plugins 形状投影；绝不带凭据字段） */
  async listPlugins() {
    await this.ensureReady()
    const result = await this.request('plugin/list', {}).catch(() => ({ marketplaces: [] }))
    const out = []
    for (const mp of result?.marketplaces ?? []) {
      for (const p of mp?.plugins ?? []) {
        if (!p?.name) continue
        out.push({
          name: p.name,
          version: p.localVersion || p.version || undefined,
          displayName: mp.interface?.displayName || undefined,
          description: p.description || undefined,
          sourcePath: p.source?.path || undefined,
          marketplace: mp.name || undefined,
          enabled: p.enabled !== false,
        })
      }
    }
    return out
  }
}

export { DELIVERY_KIND, goalView }
