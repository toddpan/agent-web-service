// engine.mjs — ZCode Protocol (app-server stdio JSON-RPC) client.
//
// Wire format (verified against ZCode 0.16.9 `zcode app-server --stdio`):
//   - newline-framed JSON, one message per line
//   - client→server request:  {"id":<n>,"method":"...","params":{...}}   (NO "jsonrpc" field)
//   - response:               {"id":<n>,"result":{...}} | {"id":<n>,"error":{code,message,data?}}
//   - notification:           {"method":"session/event","params":{...}}
//   - server→client request:  {"id":"server-N","method":"...","params":{...}} — MUST be answered,
//     otherwise the originating call never completes (e.g. session/create waits on
//     session/requestRuntimePreferences).
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { readdirSync, existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MODES = new Set(['build', 'edit', 'plan', 'yolo', 'guarded'])
const DELIVERY_KIND = 'web-remote-replayable'

export class EngineError extends Error {
  constructor(message, { code, data } = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.data = data
  }
}

export class AppServerEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.nodePath   absolute node binary used to run the CLI bundle
   * @param {string} opts.cliPath    path to zcode.cjs
   * @param {string} [opts.cwd]      engine process cwd (sessions carry their own workspace)
   * @param {object} opts.runtimePreferences  answers for session/requestRuntimePreferences
   * @param {(level,msg,extra?)=>void} opts.log
   * @param {number} [opts.requestTimeoutMs]
   */
  constructor({ nodePath, cliPath, cwd, runtimePreferences, log, requestTimeoutMs = 120000, turnStallTimeoutMs = 180_000 }) {
    super()
    this.nodePath = nodePath
    this.cliPath = cliPath
    this.cwd = cwd
    this.runtimePreferences = runtimePreferences
    this.log = log
    this.requestTimeoutMs = requestTimeoutMs
    /** 一轮「无事件停滞」判定间隔（停滞看门狗，详见 waitTurn；对齐 pi-web-service 修复语义） */
    this.turnStallTimeoutMs = Number(turnStallTimeoutMs) > 0 ? Number(turnStallTimeoutMs) : 180_000
    this.child = null
    this.nextId = 1
    this.pending = new Map() // id -> {resolve,reject,timer}
    this.ring = new Map()    // sessionId -> {events: [], eventSeq: 0}
    this.modeState = new Map() // sessionId -> {mode, planEnabled}
    /** server→client 提问/授权挂起队列：msgId -> {method, params, sessionId, at, timer} */
    this.interactions = new Map()
    this.interactionTimeoutMs = 10 * 60_000
    this.catalogCache = null // {at, available, current, sessionId}
    this.ringLimit = 4000
    this.startingPromise = null
    this.stopping = false
    this.restartTimer = null
    this.exitInfo = null
  }

  get running() {
    return !!this.child && this.child.exitCode === null
  }

  /**
   * The desktop host injects ZCODE_BUILTIN/PERSONAL_PROVIDER_CONFIG_FILE into
   * sessions; under launchd they are absent and the CLI exits complaining it
   * cannot locate the builtin provider config. Discover them from ~/.zcode.
   */
  #resolveProviderEnv() {
    const env = { ...process.env }
    if (!env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
      // The runtime dir uses Go-style arch names (darwin-aarch64), Node uses arm64.
      const arch = process.arch === 'arm64' ? 'aarch64' : process.arch
      const roots = [
        path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider', `${process.platform}-${arch}`),
        path.join(os.homedir(), '.zcode', 'v2', 'runtime', 'provider', `${process.platform}-${process.arch}`),
      ]
      try {
        outer: for (const root of roots) {
          if (!existsSync(root)) continue
          const versions = readdirSync(root)
            .filter(d => /^\d/.test(d))
            .sort((a, b) => String(b).localeCompare(String(a), undefined, { numeric: true }))
          for (const v of versions) {
            const vDir = path.join(root, v)
            const endpoints = readdirSync(vDir)
              .map(d => path.join(vDir, d))
              .filter(d => existsSync(path.join(d, 'zcode-builtin.json')))
            for (const ep of endpoints) {
              env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = path.join(ep, 'zcode-builtin.json')
              break outer
            }
          }
        }
      } catch { /* leave unset; the CLI will report its own error */ }
    }
    if (!env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) {
      const f = path.join(os.homedir(), '.zcode', 'v2', 'provider_config.json')
      if (existsSync(f)) env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = f
    }
    if (env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE) {
      this.log('info', `provider config: ${env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE}`)
    }
    return env
  }

  start() {
    if (this.running) return
    if (this.startingPromise) return this.startingPromise
    this.stopping = false
    this.exitInfo = null
    this.log('info', `engine spawning: ${this.nodePath} ${this.cliPath} app-server --stdio`)
    const child = spawn(this.nodePath, [this.cliPath, 'app-server', '--stdio'], {
      cwd: this.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.#resolveProviderEnv(),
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
  }

  /** Spawn and wait until the engine answers its first request. */
  async ensureReady(timeoutMs = 30000) {
    if (this.running) return
    this.start()
    // session/list is cheap and proves the JSON-RPC loop is live.
    // （CLI 0.17.0 起 session/list 为 strict schema：includeArchived 已不被接受）
    await this.request('session/list', { limit: 1 }, { timeoutMs })
  }

  stop() {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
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
    if (msg.method === 'session/event') {
      this.#handleSessionEvent(msg.params || {})
      return
    }
    // startup/*, process/mcpTelemetry, ... — noise for API consumers
    this.emit('engine-notify', msg)
  }

  #handleServerRequest(msg) {
    const respond = result => {
      try { this.child?.stdin.write(JSON.stringify({ id: msg.id, result }) + '\n') } catch { /* gone */ }
    }
    if (msg.method === 'session/requestRuntimePreferences') {
      respond(this.runtimePreferences)
      return
    }
    // 提问/授权类反向请求不入自动应答：登记进队列，经 REST /sessions/:id/questions
    // 与 /answers 由远程调用方答复（对齐 dsh-web-service 的 user-questions 桥）。
    if (msg.method === 'interaction/requestUserInput' || msg.method === 'interaction/requestPermission') {
      const entry = {
        msgId: msg.id,
        method: msg.method,
        params: msg.params || {},
        sessionId: msg.params?.sessionId,
        at: Date.now(),
      }
      this.interactions.set(msg.id, entry)
      entry.timer = setTimeout(() => {
        if (this.interactions.delete(msg.id)) {
          this.log('warn', `interaction ${msg.method} timed out, auto-declining`)
          respond({ action: 'decline' })
        }
      }, this.interactionTimeoutMs)
      this.emit('interaction', entry)
      return
    }
    // Unknown server→client requests (e.g. interaction/requestOfficialMcpAuthHeaders)
    // get an empty result — observed to be an accepted "nothing to offer" answer.
    this.log('info', `engine svc-request ${msg.method} answered {}`)
    respond({})
  }

  /** 挂起的提问/授权批次（对齐 dsh /sessions/:id/questions 的 batches 形状） */
  listQuestions(sessionId) {
    const out = []
    for (const it of this.interactions.values()) {
      if (sessionId && it.sessionId !== sessionId) continue
      out.push({
        batchId: String(it.msgId),
        kind: it.method === 'interaction/requestPermission' ? 'permission' : 'user_input',
        at: it.at,
        sessionId: it.sessionId,
        prompt: it.params?.prompt,
        toolName: it.params?.toolName,
        interaction: it.params?.schema?.interaction,
        questions: Array.isArray(it.params?.questions) ? it.params.questions : [],
      })
    }
    return out
  }

  /**
   * 答复挂起批次。接受两种形状：
   *  - 原生客户端形式 {action:'accept'|'decline', content?, freeText?, optionId?, reason?}
   *  - dsh 兼容形式 {answers:[{id, selected[], custom?}]}（映射为 accept+content.answers；
   *    全空答复视为 decline）
   */
  answerQuestion(batchId, body) {
    const it = this.interactions.get(batchId)
    if (!it) return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
    let answer
    if (body && typeof body === 'object' && Array.isArray(body.answers)) {
      const answers = body.answers.map(a => ({
        id: String(a?.id ?? ''),
        selected: Array.isArray(a?.selected) ? a.selected.map(String) : [],
        ...(typeof a?.custom === 'string' && a.custom ? { custom: a.custom } : {}),
      }))
      const meaningful = answers.some(a => a.selected.length > 0 || a.custom)
      answer = meaningful
        ? { action: 'accept', content: { answers } }
        : { action: 'decline', reason: body?.reason || 'all answers empty' }
    } else if (body && typeof body === 'object' && typeof body.action === 'string') {
      answer = {}
      if (body.action) answer.action = body.action
      if (body.content !== undefined) answer.content = body.content
      if (typeof body.freeText === 'string') answer.freeText = body.freeText
      if (typeof body.optionId === 'string') answer.optionId = body.optionId
      if (typeof body.reason === 'string') answer.reason = body.reason
    } else {
      return { ok: false, code: 'BAD_REQUEST', error: '需要 {action,...} 或 {answers:[...]} 形状的答复' }
    }
    clearTimeout(it.timer)
    this.interactions.delete(batchId)
    try {
      this.child?.stdin.write(JSON.stringify({ id: it.msgId, result: answer }) + '\n')
    } catch (e) {
      return { ok: false, code: 'ENGINE_ERROR', error: e.message }
    }
    return { ok: true, batchId, answered: answer }
  }

  #handleSessionEvent(params) {
    const sessionId = params.sessionId
    if (!sessionId) return
    // Track effective permission mode. In this runtime "plan" is a toggle
    // (planEnabled) layered on a base mode (build/edit/yolo/guarded/auto):
    // session.updated {mode, planEnabled} events carry it.
    const p = params.payload
    if (p && typeof p === 'object' && 'planEnabled' in p && 'mode' in p) {
      this.modeState.set(sessionId, { mode: p.mode, planEnabled: !!p.planEnabled })
    }
    let entry = this.ring.get(sessionId)
    if (!entry) {
      entry = { events: [], eventSeq: 0 }
      this.ring.set(sessionId, entry)
    }
    entry.events.push(params)
    if (entry.events.length > this.ringLimit) entry.events.splice(0, entry.events.length - this.ringLimit)
    const seq = params.eventSeq ?? params.seq
    if (typeof seq === 'number' && seq >= entry.eventSeq) entry.eventSeq = seq
    else entry.eventSeq += 1
    this.emit('session-event', params)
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
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      } catch (e) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new EngineError(`engine write failed: ${e.message}`, { code: 'WRITE_FAILED' }))
      }
    })
  }

  // ---- session-facing helpers -------------------------------------------

  /** Create a session. `mode` is applied afterwards via session/setMode because
   *  the create-time mode field is not always honored by the runtime. */
  async createSession({ workspacePath, mode, model, thoughtLevel } = {}) {
    if (!workspacePath) throw new EngineError('workspacePath is required', { code: 'INVALID_PARAMS' })
    const params = { workspace: { workspacePath, workspaceKey: workspacePath } }
    if (model) {
      params.model = await this.#completeModelRef(model)
      // 推理档位联动：部分模型（glm-5.3-flashx 等）运行时要求会话带显式 thoughtLevel，
      // 仅 model.options.reasoningLevel 过得了 create 校验但推理请求仍会被拒
      if (!thoughtLevel && params.model?.options?.reasoningLevel) {
        params.thoughtLevel = params.model.options.reasoningLevel
      }
    }
    if (thoughtLevel) params.thoughtLevel = thoughtLevel
    await this.ensureReady()
    const result = await this.request('session/create', params)
    const sessionId = result?.session?.sessionId
    if (!sessionId) throw new EngineError('session/create returned no sessionId', { code: 'PROTOCOL', data: result })
    // Subscribe BEFORE setMode: the server only pushes events to subscribed
    // sessions, and setMode emits the mode_changed event we want to observe.
    await this.#subscribe(sessionId).catch(e => this.log('warn', `subscribe ${sessionId} failed: ${e.message}`))
    const effective = mode && MODES.has(mode) ? mode : null
    if (effective) {
      try { await this.request('session/setMode', { sessionId, mode: effective }) }
      catch (e) { this.log('warn', `setMode ${effective} failed: ${e.message}`) }
    }
    return { ...result, requestedMode: effective ?? undefined }
  }

  async resumeSession({ sessionId, workspacePath } = {}) {
    if (!sessionId) throw new EngineError('sessionId is required', { code: 'INVALID_PARAMS' })
    await this.ensureReady()
    const params = { sessionId }
    if (workspacePath) params.workspace = { workspacePath, workspaceKey: workspacePath }
    const result = await this.request('session/resume', params)
    this.#subscribe(sessionId).catch(e => this.log('warn', `subscribe ${sessionId} failed: ${e.message}`))
    return result
  }

  async #subscribe(sessionId) {
    const result = await this.request('session/subscribe', {
      sessionId,
      deliveryKind: DELIVERY_KIND,
      includeSnapshot: false,
    })
    // Seed the ring with replayed events so late SSE subscribers see history.
    if (Array.isArray(result?.events) && result.events.length) {
      let entry = this.ring.get(sessionId)
      if (!entry) { entry = { events: [], eventSeq: 0 }; this.ring.set(sessionId, entry) }
      for (const ev of result.events) {
        if (!entry.events.some(x => x.eventId === ev.eventId)) entry.events.push(ev)
      }
      const last = result.eventSeq
      if (typeof last === 'number' && last >= entry.eventSeq) entry.eventSeq = last
    }
    return result
  }

  async send(sessionId, content, extra = {}) {
    const params = { sessionId, content, ...extra }
    return this.request('session/send', params)
  }

  /** 发送消息；空闲会话被运行时卸载时报 "not active"，自动 resume 后重试一次。 */
  async sendActive(sessionId, content, extra = {}) {
    try {
      return await this.send(sessionId, content, extra)
    } catch (e) {
      if (!String(e.message).includes('not active')) throw e
      await this.resumeSession({ sessionId })
      return this.send(sessionId, content, extra)
    }
  }

  /**
   * 等待一轮完成并收集文本/思考/工具调用/token 账本（对齐 dsh executePromptAndWait）。
   * 游标语义：只处理订阅之后的事件；未见 turn.started 前的 turn.completed 属于上一轮，忽略。
   *
   * 超时语义（重要，对齐 pi-web-service 的停滞看门狗修复）：
   *   - 不再使用「整轮总耗时」计时器（旧的 180s 总超时会掐断一切 >180s 的长文本/
   *     多轮工具调用）。改为「停滞看门狗」：每一个本会话的新事件都会重置计时，
   *     只有持续无事件停滞超过 stallGap（默认 180s，可由 stallTimeoutMs 覆盖；
   *     兼容旧参数 timeoutMs —— 同样按停滞间隔解释）才收口。
   *   - 停滞收口时尽力 stop 掉该轮（session/stop），返回已收集的部分内容，
   *     另附 stalled: true（不 reject，与 dsh 行为一致）。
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
        // 工具调用（kind=tool_call 带完整 input，恰一次）；tool.updated kind=result 是执行结果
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
   * 模型目录：惰性创建一个内部目录会话并读取 settings.model（available/current），
   * 缓存 5 分钟（纯 TTL；不回读刷新——read 返回的 available 会缩水成当前模型）。
   * 目录会话不接收提示词。
   */
  async modelCatalog() {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 5 * 60_000 && this.catalogCache.available.length) {
      return { available: this.catalogCache.available, current: this.catalogCache.current }
    }
    const created = await this.createSession({ workspacePath: this.cwd, mode: 'plan' })
    const sessionId = created.session.sessionId
    const s = created.settings
    this.catalogCache = { at: Date.now(), available: s?.model?.available ?? [], current: s?.model?.current, sessionId }
    return { available: this.catalogCache.available, current: this.catalogCache.current }
  }

  /**
   * 对空闲后被运行时卸载的会话执行请求：报 "not active" 时先 resume 再重试一次。
   * goal/compact/setMode 这类状态操作与 send 一样要求会话在进程内 live。
   */
  async requestActive(method, params = {}, opts = {}) {
    try {
      return await this.request(method, params, opts)
    } catch (e) {
      if (!String(e.message).includes('not active')) throw e
      await this.resumeSession({ sessionId: params.sessionId })
      return this.request(method, params, opts)
    }
  }

  /** 读会话快照（session/read），卸载会话自动 resume 重试。 */
  async readSessionActive(sessionId) {
    return this.requestActive('session/read', { sessionId }, { timeoutMs: 10000 })
  }

  /**
   * 计划模式开关：ZCode 里 plan 是叠加在基础模式（build/edit/yolo/guarded/auto）上的
   * 开关，setMode('plan') 即开启；关闭需把模式设回基础模式（modeState 记录的值，缺失兜底 build）。
   */
  async setPlanMode(sessionId, active) {
    if (active) return this.requestActive('session/setMode', { sessionId, mode: 'plan' })
    const st = this.modeState.get(sessionId)
    const base = st?.mode && MODES.has(st.mode) && st.mode !== 'plan' ? st.mode : 'build'
    return this.requestActive('session/setMode', { sessionId, mode: base })
  }

  /** 长期目标操作：action ∈ show|set|replace|pause|resume|clear（对齐 session/goal 协议）。 */
  async goalAction(sessionId, action, objective) {
    const params = { sessionId, action }
    if (objective) params.objective = objective
    return this.requestActive('session/goal', params)
  }

  /** 手动压缩会话历史（session/compact，异步受理：accepted / already_running）。 */
  async compactSession(sessionId, instructions) {
    const params = { sessionId }
    if (instructions) params.instructions = instructions
    return this.requestActive('session/compact', params)
  }

  /** 会话当前工作区路径（session/read 优先，列表兜底） */
  async sessionCwd(sessionId) {
    try {
      const detail = await this.request('session/read', { sessionId }, { timeoutMs: 10000 })
      const p = detail?.session?.workspace?.workspacePath
      if (p) return p
    } catch { /* fallthrough */ }
    const sessions = await this.listSessions({})
    const found = sessions.find(s => s.sessionId === sessionId)
    return found?.workspace?.workspacePath
  }

  async setMode(sessionId, mode) {
    if (!MODES.has(mode)) throw new EngineError(`mode must be one of ${[...MODES].join('/')}`, { code: 'INVALID_PARAMS' })
    return this.request('session/setMode', { sessionId, mode })
  }

  stopSession(sessionId) {
    return this.request('session/stop', { sessionId })
  }

  closeSession(sessionId) {
    this.ring.delete(sessionId)
    return this.request('session/close', { sessionId })
  }

  async listSessions({ limit } = {}) {
    await this.ensureReady()
    // CLI 0.17.0 的 session/list 是 strict schema：仅接受 limit（includeArchived/workspace
    // 已不被接受，传了整包被拒）；归档过滤在 REST 层仍接受查询参数但不再下传。
    const params = {}
    if (limit != null) params.limit = limit
    const result = await this.request('session/list', params)
    return result?.sessions ?? []
  }

  async readSession(sessionId) {
    return this.request('session/read', { sessionId })
  }

  /** Full replay from the engine store (not just the in-memory ring). */
  async events(sessionId, { afterSeq, limit } = {}) {
    const params = { sessionId }
    if (afterSeq != null) params.afterSeq = afterSeq
    if (limit != null) params.limit = limit
    const result = await this.request('session/events', params)
    return result
  }

  ringEventSeq(sessionId) {
    return this.ring.get(sessionId)?.eventSeq ?? 0
  }

  /** Effective permission mode: plan toggle wins over base mode. */
  effectiveMode(sessionId) {
    const st = this.modeState.get(sessionId)
    if (!st) return null
    return st.planEnabled ? 'plan' : st.mode
  }

  /**
   * 补全模型引用：部分模型（如 bigmodel-api/glm-5.3-flashx）要求显式推理档位，
   * 缺省时按模型目录的 defaultLevel 补上，否则 session/create|setModel 被
   * "Reasoning level is required" 拒绝。
   */
  async #completeModelRef(model) {
    const ref = { providerId: model.providerId, modelId: model.modelId }
    if (model.options?.reasoningLevel) return { ...ref, options: model.options }
    try {
      const { available } = await this.modelCatalog()
      const m = available.find(x => {
        const r = x.ref || x
        return r.providerId === ref.providerId && r.modelId === ref.modelId
      })
      const level = m?.reasoning?.defaultLevel
      if (level) return { ...ref, options: { ...(model.options || {}), reasoningLevel: level } }
    } catch { /* 目录不可用就按原样传，让 ZCode 自己报 */ }
    return model
  }

  /** 会话级切模型（带 reasoning 自动补齐） */
  async setModel(sessionId, providerId, modelId) {
    const model = await this.#completeModelRef({ providerId, modelId })
    return this.request('session/setModel', { sessionId, model })
  }
}

export { MODES, DELIVERY_KIND }