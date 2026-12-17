// engine.mjs — opencode serve（HTTP + SSE）客户端。
//
// Wire format（对照 opencode 1.19.6 `opencode serve` 实测 + `GET /doc` OpenAPI 3.1）：
//   - 子进程：`opencode serve --port <自挑空闲端口> --hostname 127.0.0.1`
//     （opencode 的 `--port 0` 不是随机端口而是回落默认 4096，所以由本服务先探一个空闲端口再传入）
//   - 口令：env OPENCODE_SERVER_PASSWORD=<每次启动随机>；未设时 opencode 明确告警 server is unsecured，
//     设后全部端点要求 `Authorization: Basic base64("opencode:" + 口令)`（Bearer 被拒）
//   - 请求：JSON 进出；新面错误体 `{_tag:"…Error", message}`，旧面 `{name:"…Error", data:{message}}`
//   - 事件：GET /api/event → text/event-stream；帧为 `data: {id,type,data,…}\n\n`
//     （没有 event: 名，类型在 JSON 的 type 字段里）
//
// 协议映射（REST sessionId == opencode session.id，形如 ses_…）：
//   - 会话：POST /api/session（建）、GET /api/session（列）、GET /api/session/{id}（详情）、
//     PATCH /session/{id}（标题 / 归档）、DELETE /session/{id}（真删，本服务不用）
//   - 回合：POST /api/session/{id}/prompt（异步受理）；会话带 systemPrompt 时改走
//     POST /session/{id}/message 并逐轮携带 `system`（opencode 的 per-message 系统提示词覆盖）
//   - 事件翻译：session.next.*（新回合管线）/ message.*（旧消息族，仅在本轮未见 session.next.* 时启用）
//     → 每会话 ring 缓冲（家族同构事件形状：turn.started / model.streaming / tool.updated /
//     turn.completed / turn.failed / error），路由层无需感知宿主差异
//   - 问答/审批桥：question.v2.asked / permission.v2.asked 登记为挂起批次，
//     经 REST /sessions/:id/questions 与 /sessions/:id/answers 由远程调用方答复
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'

/**
 * 权限预设（dsh 预设别名 + zcode 风格别名）→ opencode agent 映射。
 *
 * opencode 1.19.6 实测：会话级 permission 规则集（PATCH /session/{id}）可写可读，但求值端点并不据此
 * 判 deny；真正被强制的是会话的 agent——内置 `plan`（"Plan mode. Disallows all edit tools."）对
 * edit 判 deny，`build` 判 allow。因此预设只做如实的 agent 映射：
 *   - plan / read-only → 原生 `plan` agent（禁编辑类工具；bash 等仍受宿主 permission 配置约束）
 *   - 其余            → `build` agent（工作区内可写；审批遵循用户 opencode 配置，本服务不放宽也不收紧）
 * sandbox / approvalPolicy 只是家族形状的标签位，不代表本服务施加了沙箱。
 */
const PLAN_AGENT = { agent: 'plan', sandbox: 'read-only', approvalPolicy: 'on-request' }
const BUILD_AGENT = { agent: 'build', sandbox: 'workspace-write', approvalPolicy: 'host-config' }
const FULL_AGENT = { agent: 'build', sandbox: 'danger-full-access', approvalPolicy: 'host-config' }

export const PRESETS = new Map([
  // dsh 预设名
  ['read-only', PLAN_AGENT],
  ['workspace-write', BUILD_AGENT],
  ['danger-full-access', FULL_AGENT],
  // dsh/claude 风格别名
  ['full-access', FULL_AGENT],
  ['full', FULL_AGENT],
  ['acceptEdits', BUILD_AGENT],
  ['default', BUILD_AGENT],
  // zcode 风格
  ['plan', PLAN_AGENT],
  ['bypassPermissions', FULL_AGENT],
  ['yolo', FULL_AGENT],
  // zcode build/edit
  ['build', BUILD_AGENT],
  ['edit', BUILD_AGENT],
])

/** REST 层可用的权限模式集合（路由层用 MODES.has() 校验） */
export const MODES = new Set(PRESETS.keys())

export class EngineError extends Error {
  constructor(message, { code, data } = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.data = data
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/** 探一个空闲端口（bind 0 取号后立即释放；opencode 启动占用之间存在极小竞争，失败会走重启路径） */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/** 路径 basename（单点功能，不必 import node:path） */
function pathBasename(p) {
  const s = String(p).replace(/\/+$/, '')
  return s.slice(s.lastIndexOf('/') + 1)
}

/** opencode token 账本 → 家族路由消费的字段名 */
function usageOf(tokens, cost) {
  if (!tokens || typeof tokens !== 'object') return undefined
  const cache = tokens.cache && typeof tokens.cache === 'object' ? tokens.cache : {}
  const input = num(tokens.input)
  const output = num(tokens.output)
  const reasoning = num(tokens.reasoning)
  return {
    inputTokens: input,
    cacheReadTokens: num(cache.read),
    cacheWriteTokens: num(cache.write),
    outputTokens: output,
    reasoningTokens: reasoning || undefined,
    totalTokens: num(tokens.total) || input + output + reasoning,
    ...(cost != null ? { cost: num(cost) } : {}),
  }
}

function addUsage(a, b) {
  if (!b) return a
  if (!a) return { ...b }
  const out = {
    inputTokens: num(a.inputTokens) + num(b.inputTokens),
    cacheReadTokens: num(a.cacheReadTokens) + num(b.cacheReadTokens),
    cacheWriteTokens: num(a.cacheWriteTokens) + num(b.cacheWriteTokens),
    outputTokens: num(a.outputTokens) + num(b.outputTokens),
    totalTokens: num(a.totalTokens) + num(b.totalTokens),
  }
  if (a.reasoningTokens != null || b.reasoningTokens != null) out.reasoningTokens = num(a.reasoningTokens) + num(b.reasoningTokens)
  if (a.cost != null || b.cost != null) out.cost = num(a.cost) + num(b.cost)
  return out
}

/** 工具结果 content：优先文本片段拼接，其次结构化 JSON */
function contentOf(content, structured) {
  if (Array.isArray(content)) {
    const text = content.filter(c => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string').map(c => c.text).join('')
    if (text) return text
  }
  if (structured && typeof structured === 'object' && Object.keys(structured).length) {
    try { return JSON.stringify(structured) } catch { /* fallthrough */ }
  }
  return ''
}

/** "provider/model" 或 {provider, model} → {providerId, modelId} */
export function defaultModelRef(raw) {
  if (raw && typeof raw === 'object') {
    if (raw.model || raw.modelId) return { providerId: raw.providerId ?? raw.provider, modelId: raw.modelId ?? raw.model }
    return undefined
  }
  const s = String(raw || '').trim()
  if (!s) return undefined
  const slash = s.indexOf('/')
  return slash > 0 ? { providerId: s.slice(0, slash), modelId: s.slice(slash + 1) } : { providerId: undefined, modelId: s }
}

export class OpencodeEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.opencodeBin  opencode 可执行文件（缺省 'opencode'，按 PATH 解析）
   * @param {string} [opts.cwd]        引擎进程 cwd（服务数据目录；会话自带 location.directory）
   * @param {(level,msg,extra?)=>void} opts.log
   * @param {number} [opts.requestTimeoutMs]
   * @param {number} [opts.turnStallTimeoutMs]
   * @param {() => any} [opts.getDefaultModel]  服务配置级默认模型读取器（"provider/model" 或对象）
   */
  constructor({ opencodeBin, cwd, log, requestTimeoutMs = 120000, turnStallTimeoutMs = 180_000, interactionTimeoutMs = 10 * 60_000, getDefaultModel } = {}) {
    super()
    this.opencodeBin = opencodeBin || 'opencode'
    this.cwd = cwd
    this.log = log || (() => {})
    this.requestTimeoutMs = requestTimeoutMs
    /** 一轮「无事件停滞」判定间隔（停滞看门狗，语义对齐 zcode/pi/codex 修复） */
    this.turnStallTimeoutMs = Number(turnStallTimeoutMs) > 0 ? Number(turnStallTimeoutMs) : 180_000
    /** 反向请求（审批/提问）挂起超时：到点自动拒绝，防队列悬挂 */
    this.interactionTimeoutMs = Number(interactionTimeoutMs) > 0 ? Number(interactionTimeoutMs) : 10 * 60_000
    this.getDefaultModel = typeof getDefaultModel === 'function' ? getDefaultModel : () => undefined
    this.child = null
    this.baseUrl = ''
    this.password = ''
    this.ready = false
    this.startingPromise = null
    this.stopping = false
    this.restartTimer = null
    this.exitInfo = null
    this.engineVersion = null
    this.ringLimit = 4000
    this.ring = new Map()       // sessionId -> {events: [], eventSeq: 0}
    /** sessionId -> 会话索引 {title, directory, agent, model, mode, planEnabled, baseMode, systemPrompt, todos, turn, createdAt, updatedAt} */
    this.sessions = new Map()
    /** 挂起的提问/审批批次：requestId -> {msgId, method, kind, sessionId, at, timer, …} */
    this.interactions = new Map()
    /** callID -> 开始时间（工具耗时） */
    this.toolCalls = new Map()
    /** partID -> {type, messageID}（旧消息族的 delta 需要回查 part 类型；有界缓存） */
    this.partTypes = new Map()
    /** assistant messageID 集合（旧消息族只取 assistant 消息的 delta；有界） */
    this.assistantMessages = new Set()
    this.catalogCache = null
    this.configCache = null
    this.sseAbort = null
    /** 契约 3.1：opencode 有原生的 per-message 系统提示词覆盖（旧版 message 端点的 system 字段） */
    this.supportsSystemPrompt = true
  }

  get running() {
    return !!this.child && this.child.exitCode === null
  }

  /** 家族兼容视图：会话索引同时充当 modeState（条目含 {mode, planEnabled, baseMode}） */
  get modeState() {
    return this.sessions
  }

  // ---------- 子进程生命周期 ----------

  start() {
    if (this.running) return
    if (this.startingPromise) return this.startingPromise
    this.stopping = false
    this.exitInfo = null
    const password = randomBytes(24).toString('hex')
    this.password = password
    const starting = this.#boot(password)
      .then(() => { if (this.password === password) this.startingPromise = null })
      .catch(e => { if (this.password === password) this.startingPromise = null; throw e })
    starting.catch(() => {}) // 防「未处理拒绝」告警；调用方 await startingPromise 仍能拿到真实错误
    this.startingPromise = starting
    return starting
  }

  /** 探端口 → spawn → 轮询 /api/health 直到就绪（上限 30s）→ 开事件流 */
  async #boot(password) {
    const port = await freePort()
    this.log('info', `engine spawning: ${this.opencodeBin} serve (127.0.0.1:${port})`)
    const child = spawn(this.opencodeBin, ['serve', '--port', String(port), '--hostname', '127.0.0.1'], {
      cwd: this.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
    })
    this.child = child
    this.ready = false
    this.baseUrl = `http://127.0.0.1:${port}`
    let stdout = ''
    child.stdout.on('data', d => {
      stdout += d.toString('utf8')
      if (stdout.length > 16384) stdout = stdout.slice(-8192)
      // opencode 可能回落到别的端口：以它自己打印的监听地址为准
      const m = stdout.match(/https?:\/\/127\.0\.0\.1:(\d+)/)
      if (m && this.child === child) this.baseUrl = `http://127.0.0.1:${m[1]}`
    })
    const stderrTail = []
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
      this.log('warn', `engine spawn failed: ${err.message}（agent CLI 路径不可用？请检查配置 opencodeBin）`)
      this.exitInfo = { code: null, signal: 'spawn-error', at: Date.now() }
      this.child = null
      this.ready = false
      this.emit('engine-exit', this.exitInfo)
      // CLI 路径不存在时自动重启只会无限失败刷屏：不自动重启，留给下一次请求的 ensureReady() 按需重试
    })
    child.on('exit', (code, signal) => {
      if (errorHandled) return
      const tail = (stderrTail || []).join('').trim()
      if (tail) this.log('warn', `engine stderr tail: ${tail.slice(-800)}`)
      this.log('warn', `engine exited code=${code} signal=${signal}`)
      this.exitInfo = { code, signal, at: Date.now() }
      if (this.child === child) { this.child = null; this.ready = false }
      this.#stopEventStream()
      this.#failActiveTurns(`engine exited (code=${code} signal=${signal})`)
      this.emit('engine-exit', this.exitInfo)
      if (!this.stopping && this.child === null) {
        const delay = 3000
        this.log('info', `engine restart in ${delay}ms`)
        this.restartTimer = setTimeout(() => {
          this.restartTimer = null
          try { this.start().catch(() => {}) } catch (e) { this.log('error', `engine restart failed: ${e.message}`) }
        }, delay)
      }
    })

    const deadline = Date.now() + 30000
    for (;;) {
      if (this.child !== child) {
        // 已被 spawn-error 路径清理：exitInfo 记录了原因
        throw new EngineError('engine spawn failed', { code: 'ENGINE_EXITED' })
      }
      try {
        const r = await this.#fetch('GET', '/api/health', undefined, 2000, child)
        if (r.ok) {
          this.ready = true
          this.log('info', `engine ready at ${this.baseUrl}`)
          this.#startEventStream()
          this.#probeVersion().catch(() => {})
          return
        }
      } catch { /* 尚未监听：继续轮询 */ }
      if (this.child !== child) throw new EngineError('engine spawn failed', { code: 'ENGINE_EXITED' })
      if (Date.now() > deadline) {
        try { child.kill('SIGKILL') } catch { /* gone */ }
        throw new EngineError('engine start timeout (30s without /api/health)', { code: 'TIMEOUT' })
      }
      await sleep(100)
    }
  }

  /** Spawn + 等就绪 + 用廉价请求证明 HTTP 回路可用 */
  async ensureReady(timeoutMs = 30000) {
    if (this.running && this.ready) return
    await this.start()
    await this.request('GET', '/api/health', undefined, { timeoutMs: Math.min(timeoutMs, 10000) })
  }

  stop() {
    this.stopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.#stopEventStream()
    // 反向请求（审批/提问）的自动拒绝定时器随子进程一起作废：
    // 不清的话每个挂起交互的 10 分钟 setTimeout 都会吊住事件循环（测试进程不退出）
    for (const it of this.interactions.values()) {
      if (it.timer) clearTimeout(it.timer)
    }
    this.interactions.clear()
    const child = this.child
    if (!child) return
    this.ready = false
    try { child.kill('SIGTERM') } catch { /* already gone */ }
    const killTimer = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* gone */ } }, 3000)
    killTimer.unref?.()
    child.once('exit', () => clearTimeout(killTimer))
  }

  #headers(password = this.password) {
    return {
      Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
      'Content-Type': 'application/json',
    }
  }

  /** 裸 fetch（带口令、超时、子进程代际校验）。网络错误向上抛 */
  async #fetch(method, path, body, timeoutMs, childRef = this.child) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), timeoutMs ?? this.requestTimeoutMs)
    try {
      return await fetch(this.baseUrl + path, {
        method,
        headers: this.#headers(),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      })
    } catch (e) {
      if (childRef && this.child !== childRef) throw new EngineError('engine exited', { code: 'ENGINE_EXITED' })
      if (e?.name === 'AbortError') throw new EngineError(`engine request timeout: ${method} ${path}`, { code: 'TIMEOUT' })
      throw new EngineError(`engine unreachable: ${method} ${path} (${e?.message || e})`, { code: 'ENGINE_EXITED' })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 请求 opencode HTTP API。非 2xx → EngineError（code 取 _tag / name；NotFound* 统一 NOT_FOUND 且 message 含 "not found"）。
   * opts.raw=true 时不抛错，返回 { status, json }。
   */
  async request(method, path, body, { timeoutMs, raw = false } = {}) {
    if (!this.running || !this.ready) await this.ensureReady()
    const res = await this.#fetch(method, path, body, timeoutMs)
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch { /* 非 JSON（如 204）*/ }
    if (raw) return { status: res.status, json }
    if (!res.ok) {
      const tag = (json && (json._tag || json.name)) || `HTTP_${res.status}`
      const message = (json && (json.message || json.data?.message)) || text.slice(0, 200) || `http ${res.status}`
      const notFound = /notfound/i.test(tag) || /not found/i.test(String(message))
      throw new EngineError(String(message), { code: notFound ? 'NOT_FOUND' : tag, data: { status: res.status } })
    }
    return json
  }

  async #probeVersion() {
    try {
      const r = await this.request('GET', '/global/health', undefined, { timeoutMs: 3000 })
      this.engineVersion = r?.version || null
    } catch { /* 版本探测失败不影响功能 */ }
  }

  // ---------- 事件流 ----------

  #startEventStream() {
    this.#stopEventStream()
    const ac = new AbortController()
    this.sseAbort = ac
    const password = this.password
    const loop = async () => {
      let backoff = 500
      while (!ac.signal.aborted && this.sseAbort === ac) {
        try {
          const res = await fetch(this.baseUrl + '/api/event', { headers: this.#headers(password), signal: ac.signal })
          if (!res.ok) throw new EngineError(`event stream http ${res.status}`, { code: 'ENGINE_EXITED' })
          backoff = 500
          await this.#pump(res.body, ev => this.#handleEvent(ev), ac.signal)
        } catch (e) {
          if (ac.signal.aborted) break
          this.log('warn', `event stream dropped: ${e?.message || e}`)
        }
        if (ac.signal.aborted || this.sseAbort !== ac) break
        await sleep(backoff)
        backoff = Math.min(backoff * 2, 8000)
        if (ac.signal.aborted || this.sseAbort !== ac) break
        // 重连间隔里可能漏掉 session.idle：用状态端点对账，把本服务记账的在途回合收口
        this.#reconcileActiveTurns().catch(() => {})
      }
    }
    loop().catch(() => {})
  }

  #stopEventStream() {
    if (this.sseAbort) {
      try { this.sseAbort.abort() } catch { /* already */ }
      this.sseAbort = null
    }
  }

  /** 读 SSE 流体：按 `\n\n` 切帧，拼接 data: 行后 JSON 解析交给 onEvent */
  async #pump(body, onEvent, signal) {
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    for (;;) {
      if (signal.aborted) { try { await reader.cancel() } catch { /* gone */ } return }
      const { value, done } = await reader.read()
      if (done) return
      buf += decoder.decode(value, { stream: true })
      let idx
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const data = frame.split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, ''))
          .join('\n')
        if (!data) continue
        let ev
        try { ev = JSON.parse(data) } catch { continue }
        if (ev && typeof ev === 'object' && typeof ev.type === 'string') {
          try { onEvent(ev) } catch (e) { this.log('warn', `event handler error: ${e?.message || e}`) }
        }
      }
      if (buf.length > 1 << 20) buf = '' // defensive: unframed garbage
    }
  }

  async #reconcileActiveTurns() {
    const active = [...this.sessions.values()].filter(st => st.turn).map(st => st.sessionId)
    if (!active.length) return
    let status
    try { status = await this.request('GET', '/session/status', undefined, { timeoutMs: 5000 }) } catch { return }
    if (!status || typeof status !== 'object') return
    for (const sessionId of active) {
      const s = status[sessionId]
      if (!s || !s.busy) this.#endTurn(sessionId, this.#resultTypeOf(sessionId))
    }
  }

  // ---------- 事件 → ring 事件翻译 ----------

  #handleEvent(ev) {
    const type = ev.type
    const d = ev.data || {}
    const sessionId = d.sessionID || d.sessionId
    const st = sessionId ? this.sessions.get(sessionId) : undefined

    switch (type) {
      // ----- 会话生命周期 -----
      case 'session.created':
      case 'session.updated': {
        const info = d.info
        if (!sessionId || !info) return
        this.#remember(info)
        return
      }
      case 'session.deleted': {
        if (!sessionId) return
        if (st?.turn) this.#endTurn(sessionId, 'interrupted')
        this.sessions.delete(sessionId)
        this.ring.delete(sessionId)
        return
      }
      case 'session.next.agent.switched': {
        if (st && d.agent) { st.agent = d.agent; st.updatedAt = Date.now() }
        return
      }
      case 'session.next.model.switched': {
        if (st && d.model) this.#setModelIndex(st, d.model)
        return
      }
      case 'session.next.prompted':
      case 'session.next.prompt.admitted': {
        const turn = this.#beginTurnFromEvent(sessionId, { ...d, input: d.prompt?.text })
        if (turn && d.prompt?.text && !turn.input) turn.input = d.prompt.text
        return
      }

      // ----- 回合推进（session.next.* 新回合管线）-----
      case 'session.next.step.started': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn) return
        turn.nextSeen = true
        if (d.model) { turn.model = d.model; if (st) this.#setModelIndex(st, d.model) }
        return
      }
      case 'session.next.step.ended': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn) return
        turn.nextSeen = true
        turn.usage = addUsage(turn.usage, usageOf(d.tokens, d.cost))
        this.#ring(sessionId, 'turn.usage', { usage: turn.usage })
        return
      }
      case 'session.next.step.failed': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn) return
        turn.nextSeen = true
        turn.error = d.error?.message || 'step failed'
        return
      }
      case 'session.next.retried': {
        if (!sessionId) return
        this.#ring(sessionId, 'model.streaming', { kind: 'retry', attempt: d.attempt, message: d.error?.message })
        return
      }
      case 'session.next.text.delta': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn) return
        turn.nextSeen = true
        turn.text += d.delta || ''
        this.#ring(sessionId, 'model.streaming', { kind: 'text_delta', delta: d.delta || '' })
        return
      }
      case 'session.next.text.ended': {
        const turn = this.#turnOf(sessionId, d)
        // 个别提供商不发 delta 只发 ended：补一条完整文本，保证同步对话拿得到回复
        if (turn && !turn.text && d.text) {
          turn.text = d.text
          this.#ring(sessionId, 'model.streaming', { kind: 'text_delta', delta: d.text })
        }
        return
      }
      case 'session.next.reasoning.delta': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn) return
        turn.nextSeen = true
        turn.reasoning += d.delta || ''
        this.#ring(sessionId, 'model.streaming', { kind: 'reasoning_delta', delta: d.delta || '' })
        return
      }
      case 'session.next.reasoning.ended': {
        const turn = this.#turnOf(sessionId, d)
        if (turn && !turn.reasoning && d.text) {
          turn.reasoning = d.text
          this.#ring(sessionId, 'model.streaming', { kind: 'reasoning_delta', delta: d.text })
        }
        return
      }
      case 'session.next.tool.called': {
        const turn = this.#turnOf(sessionId, d)
        if (!turn || !d.callID) return
        turn.nextSeen = true
        this.toolCalls.set(d.callID, Date.now())
        this.#ring(sessionId, 'model.streaming', { kind: 'tool_call', toolCallId: d.callID, toolName: d.tool, input: d.input ?? {} })
        return
      }
      case 'session.next.tool.input.delta':
      case 'session.next.tool.input.ended':
        return // 输入流式对 REST 消费者无意义（tool.called 已带完整 input）
      case 'session.next.tool.progress': {
        if (!sessionId || !d.callID) return
        this.#ring(sessionId, 'tool.updated', { kind: 'progress', toolCallId: d.callID, progress: contentOf(d.content, d.structured) })
        return
      }
      case 'session.next.tool.success': {
        if (!sessionId || !d.callID) return
        this.#ring(sessionId, 'tool.updated', { kind: 'result', toolCallId: d.callID, result: { success: true, content: contentOf(d.content, d.structured) }, duration: this.#durationOf(d.callID) })
        return
      }
      case 'session.next.tool.failed': {
        if (!sessionId || !d.callID) return
        this.#ring(sessionId, 'tool.updated', { kind: 'result', toolCallId: d.callID, result: { success: false, content: d.error?.message || 'tool failed' }, duration: this.#durationOf(d.callID) })
        return
      }
      case 'session.next.shell.started': {
        if (!sessionId || !d.callID) return
        this.toolCalls.set(d.callID, Date.now())
        this.#ring(sessionId, 'model.streaming', { kind: 'tool_call', toolCallId: d.callID, toolName: 'bash', input: { command: d.command } })
        return
      }
      case 'session.next.shell.ended': {
        if (!sessionId || !d.callID) return
        this.#ring(sessionId, 'tool.updated', { kind: 'result', toolCallId: d.callID, result: { success: true, content: d.output || '' }, duration: this.#durationOf(d.callID) })
        return
      }
      case 'session.next.compaction.started':
      case 'session.next.compaction.ended':
      case 'session.compacted': {
        if (sessionId) this.#ring(sessionId, 'thread.compacted', { reason: d.reason, manual: d.reason === 'manual' || type === 'session.compacted' })
        return
      }
      case 'session.status': {
        if (!sessionId) return
        const t = d.status?.type
        if (t === 'idle') this.#endTurn(sessionId, this.#resultTypeOf(sessionId))
        else if (t === 'retry') this.#ring(sessionId, 'model.streaming', { kind: 'retry', attempt: d.status.attempt, message: d.status.message })
        else if (t === 'busy') this.#beginTurnFromEvent(sessionId, d)
        return
      }
      case 'session.idle': {
        if (sessionId) this.#endTurn(sessionId, this.#resultTypeOf(sessionId))
        return
      }
      case 'session.error': {
        if (!sessionId) { this.emit('engine-notify', { type, data: d }); return }
        const message = d.error?.data?.message || d.error?.name || 'Execution error'
        if (st?.turn) st.turn.error = message
        this.#ring(sessionId, 'error', { message, name: d.error?.name })
        return
      }
      case 'todo.updated': {
        if (!sessionId || !Array.isArray(d.todos)) return
        if (st) st.todos = d.todos
        this.#ring(sessionId, 'plan.updated', { todos: this.#todosOf(sessionId) })
        return
      }

      // ----- 问答 / 审批桥 -----
      case 'question.v2.asked':
      case 'question.asked': {
        if (!d.id) return
        this.#registerInteraction({
          kind: 'user_input', id: d.id, sessionId, questions: Array.isArray(d.questions) ? d.questions : [],
          tool: d.tool, method: 'question/asked',
        })
        return
      }
      case 'permission.v2.asked': {
        if (!d.id) return
        this.#registerInteraction({
          kind: 'approval', id: d.id, sessionId, action: d.action, resources: Array.isArray(d.resources) ? d.resources : [],
          metadata: d.metadata, tool: d.source, save: d.save, method: 'permission/asked',
        })
        return
      }
      case 'permission.asked': {
        if (!d.id) return
        this.#registerInteraction({
          kind: 'approval', id: d.id, sessionId, action: d.permission,
          resources: Array.isArray(d.patterns) ? d.patterns : [], metadata: d.metadata, tool: d.tool, save: d.always, method: 'permission/asked',
        })
        return
      }
      case 'question.v2.replied':
      case 'question.v2.rejected':
      case 'question.replied':
      case 'question.rejected':
      case 'permission.v2.replied':
      case 'permission.replied': {
        const key = String(d.requestID ?? '')
        const it = this.interactions.get(key)
        if (it) { if (it.timer) clearTimeout(it.timer); this.interactions.delete(key) }
        return
      }

      // ----- 旧消息族（message.*）：仅在本轮未见 session.next.* 时作为流式来源 -----
      case 'message.updated': {
        if (!sessionId || !d.info) return
        const info = d.info
        if (info.role === 'user') { this.#beginTurnFromEvent(sessionId); return }
        if (info.role === 'assistant') {
          this.assistantMessages.add(info.id)
          if (this.assistantMessages.size > 4000) this.assistantMessages.delete(this.assistantMessages.values().next().value)
          const turn = st?.turn
          if (turn && !turn.assistantMessageID) turn.assistantMessageID = info.id
          if (turn && info.time?.completed) turn.final = info
        }
        return
      }
      case 'message.removed':
      case 'message.part.removed':
        return
      case 'message.part.updated': {
        if (!sessionId || !d.part) return
        const part = d.part
        if (this.partTypes.size > 5000) this.partTypes.delete(this.partTypes.keys().next().value)
        this.partTypes.set(part.id, { type: part.type, messageID: part.messageID })
        const turn = st?.turn
        if (!turn || turn.nextSeen || part.messageID !== turn.assistantMessageID) return
        if (part.type === 'tool') this.#legacyToolPart(sessionId, part)
        return
      }
      case 'message.part.delta': {
        if (!sessionId) return
        const turn = st?.turn
        if (!turn || turn.nextSeen) return
        const meta = this.partTypes.get(d.partID)
        if (!meta || meta.messageID !== turn.assistantMessageID) return
        if (d.field && d.field !== 'text' && d.field !== 'content') return
        if (meta.type === 'text') {
          turn.text += d.delta || ''
          this.#ring(sessionId, 'model.streaming', { kind: 'text_delta', delta: d.delta || '' })
        } else if (meta.type === 'reasoning') {
          turn.reasoning += d.delta || ''
          this.#ring(sessionId, 'model.streaming', { kind: 'reasoning_delta', delta: d.delta || '' })
        }
        return
      }
      case 'server.connected': {
        this.log('info', 'engine event stream connected')
        return
      }
      default:
        // 对 REST 消费者无意义的事件（plugin/file/pty/project/tui/mcp/…）：静默（engine-notify 事件保留给调试）
        this.emit('engine-notify', { type, data: d })
    }
  }

  /** 旧消息族的工具 part 状态 → tool_call / result */
  #legacyToolPart(sessionId, part) {
    const state = part.state || {}
    if (!part.callID) return
    if (state.status === 'pending' || state.status === 'running') {
      if (this.toolCalls.has(part.callID)) return
      this.toolCalls.set(part.callID, Date.now())
      this.#ring(sessionId, 'model.streaming', { kind: 'tool_call', toolCallId: part.callID, toolName: part.tool, input: state.input ?? {} })
      return
    }
    if (state.status === 'completed') {
      this.#ring(sessionId, 'tool.updated', { kind: 'result', toolCallId: part.callID, result: { success: true, content: typeof state.output === 'string' ? state.output : JSON.stringify(state.output ?? '') }, duration: this.#durationOf(part.callID) })
    } else if (state.status === 'error') {
      this.#ring(sessionId, 'tool.updated', { kind: 'result', toolCallId: part.callID, result: { success: false, content: state.error || 'tool failed' }, duration: this.#durationOf(part.callID) })
    }
  }

  #durationOf(callID) {
    const t = this.toolCalls.get(callID)
    this.toolCalls.delete(callID)
    return t ? Date.now() - t : undefined
  }

  // ----- 回合状态机 -----

  /** 取（或按需开启）本轮回合状态；未知会话不建回合 */
  #turnOf(sessionId, d) {
    const st = sessionId ? this.sessions.get(sessionId) : undefined
    if (!st) return undefined
    if (!st.turn) this.#beginTurn(sessionId, { input: '' })
    const turn = st.turn
    if (d?.assistantMessageID && !turn.assistantMessageID) turn.assistantMessageID = d.assistantMessageID
    return turn
  }

  /** 事件先于本服务 send() 到达（如外部发起的回合）：有会话就开回合，已开则复用 */
  #beginTurnFromEvent(sessionId, d = {}) {
    const st = sessionId ? this.sessions.get(sessionId) : undefined
    if (!st) return undefined
    if (st.turn) return st.turn
    return this.#beginTurn(sessionId, { input: typeof d.input === 'string' ? d.input : '' })
  }

  #beginTurn(sessionId, { input = '', legacy = false } = {}) {
    const st = this.sessions.get(sessionId)
    if (!st) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    if (st.turn) this.#endTurn(sessionId, this.#resultTypeOf(sessionId)) // 上一轮没等到收口信号：先行收口
    const turn = {
      turnId: `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      input, startedAt: Date.now(), text: '', reasoning: '', usage: undefined,
      nextSeen: false, legacy, error: undefined, abortRequested: false,
      assistantMessageID: undefined, model: undefined, final: undefined,
    }
    st.turn = turn
    st.lastTurn = undefined
    st.updatedAt = Date.now()
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    this.#ring(sessionId, 'turn.started', { turnId: turn.turnId, turnNumber: undefined, input })
    return turn
  }

  #resultTypeOf(sessionId) {
    const st = this.sessions.get(sessionId)
    const turn = st?.turn
    if (!turn) return 'completed'
    if (turn.abortRequested) return 'interrupted'
    if (turn.error) return 'error'
    if (turn.final?.error) return turn.final.error.name === 'MessageAbortedError' ? 'interrupted' : 'error'
    return 'completed'
  }

  #endTurn(sessionId, resultType = 'completed', extra = {}) {
    const st = this.sessions.get(sessionId)
    const turn = st?.turn
    if (!st || !turn) return
    const type = resultType === 'error' ? 'turn.failed' : 'turn.completed'
    const response = (extra.response ?? turn.text).trim()
    const error = turn.error || (turn.final?.error ? (turn.final.error.data?.message || turn.final.error.name) : undefined)
    st.turn = undefined
    st.lastTurn = turn
    st.activeTurnId = null
    st.updatedAt = Date.now()
    this.#ring(sessionId, type, {
      turnId: turn.turnId,
      response,
      usage: turn.usage,
      duration: Date.now() - turn.startedAt,
      resultType,
      error: resultType === 'error' ? (error || 'turn failed') : undefined,
      reasoning: turn.reasoning || undefined,
    })
  }

  /** 本服务发起的回合失败（受理被拒、引擎断连等）：error 事件 + turn.failed 收口 */
  #failTurn(sessionId, err) {
    const message = err?.message || String(err)
    const st = this.sessions.get(sessionId)
    if (!st) return
    if (st.turn) { st.turn.error = message; st.turn.nextSeen = true }
    this.#ring(sessionId, 'error', { message })
    this.#endTurn(sessionId, 'error')
  }

  #failActiveTurns(message) {
    for (const sessionId of [...this.sessions.keys()]) {
      if (this.sessions.get(sessionId)?.turn) this.#failTurn(sessionId, new Error(message))
    }
  }

  /** 旧版 message 端点的响应体是本轮最终 assistant 消息：到达即收口 */
  #onLegacyMessage(sessionId, res) {
    const st = this.sessions.get(sessionId)
    const turn = st?.turn
    if (!turn || !turn.legacy) return
    if (res.status >= 400) {
      this.#failTurn(sessionId, new EngineError(res.json?.data?.message || res.json?._tag || `http ${res.status}`, { code: 'ENGINE_ERROR' }))
      return
    }
    const info = res.json?.info
    const parts = Array.isArray(res.json?.parts) ? res.json.parts : []
    if (!turn.text) {
      const text = parts.filter(p => p?.type === 'text' && !p.synthetic && typeof p.text === 'string').map(p => p.text).join('')
      if (text) { turn.text = text; this.#ring(sessionId, 'model.streaming', { kind: 'text_delta', delta: text }) }
    }
    if (info) {
      turn.usage = turn.usage || usageOf(info.tokens, info.cost)
      turn.final = info
    }
    this.#endTurn(sessionId, this.#resultTypeOf(sessionId))
  }

  // ---------- 问答 / 审批桥 ----------

  #registerInteraction(entry) {
    const key = String(entry.id)
    const it = { msgId: entry.id, method: entry.method, kind: entry.kind, sessionId: entry.sessionId, at: Date.now(), ...entry }
    this.interactions.set(key, it)
    it.timer = setTimeout(() => {
      if (this.interactions.delete(key)) {
        this.log('warn', `interaction ${entry.method} timed out, auto-rejecting`)
        const base = `/api/session/${entry.sessionId}`
        const [path, body] = entry.kind === 'user_input'
          ? [`${base}/question/${encodeURIComponent(key)}/reject`, {}]
          : [`${base}/permission/${encodeURIComponent(key)}/reply`, { reply: 'reject' }]
        this.request('POST', path, body, { timeoutMs: 5000 }).catch(() => {})
      }
    }, this.interactionTimeoutMs)
    it.timer.unref?.()
    this.emit('interaction', it)
  }

  /** 挂起的提问/授权批次（对齐 dsh /sessions/:id/questions 的 batches 形状） */
  listQuestions(sessionId) {
    const out = []
    for (const it of this.interactions.values()) {
      if (sessionId && it.sessionId !== sessionId) continue
      if (it.kind === 'user_input') {
        const questions = it.questions.map((q, i) => ({
          id: String(i),
          question: q?.question,
          header: q?.header,
          options: Array.isArray(q?.options) ? q.options : [],
          multiSelect: q?.multiple === true,
          allowCustom: q?.custom === true,
        }))
        out.push({
          batchId: String(it.msgId),
          kind: 'user_input',
          at: it.at,
          sessionId: it.sessionId,
          prompt: questions.map(q => q.question).filter(Boolean).join('\n') || undefined,
          toolName: it.tool?.callID ? 'question' : undefined,
          questions,
        })
      } else {
        const command = (it.resources || []).join(' ')
        out.push({
          batchId: String(it.msgId),
          kind: 'approval',
          at: it.at,
          sessionId: it.sessionId,
          prompt: `${it.action || 'permission'} ${command}`.trim(),
          toolName: it.action,
          questions: [],
          approval: {
            method: it.method,
            action: it.action,
            command: command || undefined,
            reason: it.metadata?.description || it.metadata?.reason,
            cwd: it.metadata?.cwd,
          },
        })
      }
    }
    return out
  }

  /** dsh 风格 {answers:[{id, selected[], custom?}]} → opencode 按问题顺序的 string[][]；全空返回 undefined */
  #answersOf(questions, list) {
    const answers = questions.map((_q, i) => {
      const a = list[i] ?? (Array.isArray(list) ? list.find(x => String(x?.id) === String(i)) : undefined)
      if (Array.isArray(a)) return a.map(String).filter(Boolean)
      const picked = [...(Array.isArray(a?.selected) ? a.selected.map(String) : [])]
      if (typeof a?.custom === 'string' && a.custom.trim()) picked.push(a.custom.trim())
      return picked.filter(Boolean)
    })
    return answers.every(a => a.length === 0) ? undefined : answers
  }

  /**
   * 答复挂起批次。接受两种形状：
   *  - 原生客户端形式 {action:'accept'|'acceptForSession'|'decline'|'cancel', content?, reason?, message?}
   *  - dsh 兼容形式 {answers:[{id, selected[], custom?}]}（全空答复视为拒绝）
   * 返回 {ok, batchId?, answered|code, error?}；answered 为答复条数（number，契约 3.3）。
   */
  async answerQuestion(batchId, body) {
    const key = String(batchId)
    const it = this.interactions.get(key)
    if (!it) return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` }
    const isAnswers = !!body && typeof body === 'object' && Array.isArray(body.answers)
    const action = !!body && typeof body === 'object' && typeof body.action === 'string' ? body.action : undefined
    if (!isAnswers && !action) return { ok: false, code: 'BAD_REQUEST', error: '需要 {action,...} 或 {answers:[...]} 形状的答复' }
    if (isAnswers && body.answers.length === 0) return { ok: false, code: 'BAD_REQUEST', error: 'answers 不能为空' }

    let path
    let payload
    let answered = 0
    const base = `/api/session/${it.sessionId}`
    if (it.kind === 'user_input') {
      let answers
      if (isAnswers) answers = this.#answersOf(it.questions, body.answers)
      else if (action === 'accept') answers = this.#answersOf(it.questions, Array.isArray(body.content?.answers) ? body.content.answers : body.answers)
      if (answers) {
        path = `${base}/question/${encodeURIComponent(it.msgId)}/reply`
        payload = { answers }
        answered = answers.filter(a => a.length > 0).length
      } else if (isAnswers || action === 'decline' || action === 'cancel') {
        // 全空答复 / decline / cancel → 拒绝提问（opencode 的 question 只有 reply 与 reject 两种出口）
        path = `${base}/question/${encodeURIComponent(it.msgId)}/reject`
        payload = {}
        answered = 1 // 拒绝亦视为答复一条（与家族口径一致）
      } else {
        return { ok: false, code: 'BAD_REQUEST', error: 'accept 需要提供 answers' }
      }
    } else {
      // 审批：accept → once；acceptForSession → always；decline/cancel → reject；dsh 选项式答复有任意选择即 accept
      let reply = 'reject'
      if (action) reply = action === 'accept' ? 'once' : action === 'acceptForSession' ? 'always' : 'reject'
      else if (isAnswers && this.#answersOf(it.questions, body.answers)) reply = 'once'
      path = `${base}/permission/${encodeURIComponent(it.msgId)}/reply`
      payload = { reply, ...(body.message || body.reason ? { message: String(body.message || body.reason) } : {}) }
      answered = 1
    }
    try {
      await this.request('POST', path, payload, { timeoutMs: 10000 })
    } catch (e) {
      // 已被外部答复/超时自动拒绝：批次不复存在，按已处理对待
      if (e.code === 'NOT_FOUND') { if (it.timer) clearTimeout(it.timer); this.interactions.delete(key); return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复` } }
      return { ok: false, code: 'ENGINE_ERROR', error: e.message }
    }
    if (it.timer) clearTimeout(it.timer)
    this.interactions.delete(key)
    return { ok: true, batchId: key, answered, sessionId: it.sessionId }
  }

  // ---------- ring ----------

  /** 追加一条 ring 事件并广播（家族同构：{sessionId, seq, eventId, type, payload, timestamp}） */
  #ring(sessionId, type, payload = {}) {
    let entry = this.ring.get(sessionId)
    if (!entry) {
      entry = { events: [], eventSeq: 0 }
      this.ring.set(sessionId, entry)
    }
    entry.eventSeq += 1
    if (entry.events.length > this.ringLimit) entry.events.splice(0, entry.events.length - this.ringLimit)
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

  ringEventSeq(sessionId) {
    return this.ring.get(sessionId)?.eventSeq ?? 0
  }

  /** ring 读取兜底（opencode 无跨进程事件重放 API：重放只来自本进程 ring） */
  async events(sessionId, { afterSeq, limit } = {}) {
    const all = this.ring.get(sessionId)?.events || []
    let list = afterSeq != null ? all.filter(ev => (ev.seq ?? 0) > afterSeq) : all.slice()
    if (typeof limit === 'number' && limit > 0) list = list.slice(-limit)
    return { sessionId, events: list, eventSeq: this.ringEventSeq(sessionId) }
  }

  // ---------- 会话生命周期 ----------

  /** 预设名 → {agent, sandbox, approvalPolicy}（未知返回 undefined） */
  resolvePreset(mode) {
    return PRESETS.get(mode)
  }

  #remember(info) {
    if (!info?.id) return undefined
    const sessionId = info.id
    let st = this.sessions.get(sessionId)
    if (!st) {
      st = { sessionId, title: '', directory: undefined, agent: undefined, model: undefined, mode: 'workspace-write', planEnabled: false, baseMode: undefined, systemPrompt: '', todos: [], turn: undefined, lastTurn: undefined, createdAt: Date.now(), updatedAt: Date.now(), archived: undefined }
      this.sessions.set(sessionId, st)
      if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    }
    if (typeof info.title === 'string') st.title = info.title
    if (info.directory) st.directory = info.directory
    if (info.location?.directory) st.directory = info.location.directory
    if (info.agent) st.agent = info.agent
    if (info.model) this.#setModelIndex(st, info.model)
    if (info.time?.created) st.createdAt = info.time.created
    if (info.time?.updated) st.updatedAt = info.time.updated
    if (info.time && 'archived' in info.time) st.archived = info.time.archived
    return st
  }

  #setModelIndex(st, model) {
    if (!model) return
    st.model = {
      providerId: model.providerID ?? model.providerId,
      modelId: model.id ?? model.modelId,
      variant: model.variant && model.variant !== 'default' ? model.variant : undefined,
    }
  }

  /** 会话索引投影（REST 层与家族 session 形状兼容的视图） */
  #view(sessionId) {
    const st = this.sessions.get(sessionId)
    if (!st) return undefined
    return {
      sessionId,
      id: sessionId,
      title: st.title || 'Untitled Session',
      mode: this.effectiveMode(sessionId) || st.mode,
      status: st.turn ? 'running' : 'idle',
      workspace: { workspacePath: st.directory },
      createdAt: st.createdAt,
      updatedAt: st.updatedAt,
      model: st.model?.modelId,
    }
  }

  effectiveMode(sessionId) {
    const st = this.sessions.get(sessionId)
    if (!st) return null
    return st.planEnabled ? 'plan' : st.mode
  }

  /**
   * 创建会话：POST /api/session {location, agent, model}。
   * 显式带 agent：未指定 agent 的新会话在 opencode 权限求值里走向不确定（实测判 deny），固定为预设对应的 agent。
   * 返回 {session, requestedMode}。
   */
  async createSession({ workspacePath, mode, model, thoughtLevel, developerInstructions, effort } = {}) {
    if (!workspacePath) throw new EngineError('workspacePath is required', { code: 'INVALID_PARAMS' })
    await this.ensureReady()
    const presetName = mode && PRESETS.has(mode) ? mode : 'workspace-write'
    const body = { location: { directory: String(workspacePath) }, agent: PRESETS.get(presetName).agent }
    const variant = effort || thoughtLevel
    if (model?.model) {
      const providerId = model.provider || await this.#providerOf(String(model.model))
      if (providerId) body.model = { providerID: providerId, id: String(model.model), ...(variant ? { variant: String(variant) } : {}) }
    }
    const result = await this.request('POST', '/api/session', body)
    const info = result?.data
    const sessionId = info?.id
    if (!sessionId) throw new EngineError('POST /api/session returned no session id', { code: 'PROTOCOL', data: result })
    const st = this.#remember({ ...info, title: '' })
    if (st) {
      st.mode = presetName
      st.planEnabled = presetName === 'plan'
      st.systemPrompt = developerInstructions || ''
      if (variant && st.model) st.model.variant = String(variant)
    }
    return { session: this.#view(sessionId), requestedMode: presetName }
  }

  /** 模型 id → 提供方 id（目录里按 id 查；查不到返回 undefined 由宿主取默认） */
  async #providerOf(modelId) {
    try {
      const { available } = await this.modelCatalog()
      return available.find(m => m.ref.modelId === modelId)?.ref.providerId
    } catch { return undefined }
  }

  /** 恢复（登记）既有会话：opencode 会话持久在宿主库里，任何 id 都可直接续聊；未知会话由宿主判 404 */
  async resumeSession({ sessionId, developerInstructions } = {}) {
    if (!sessionId) throw new EngineError('sessionId is required', { code: 'INVALID_PARAMS' })
    await this.ensureReady()
    const result = await this.request('GET', `/api/session/${encodeURIComponent(sessionId)}`)
    const info = result?.data
    if (!info?.id) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    const st = this.#remember(info)
    if (st && developerInstructions !== undefined) st.systemPrompt = developerInstructions
    return { sessionId }
  }

  /** 发送消息：无 systemPrompt 走新面异步受理；有 systemPrompt 走旧版 message 端点逐轮携带 system */
  async send(sessionId, content, _extra = {}) {
    await this.ensureReady()
    const text = String(content ?? '')
    let st = this.sessions.get(sessionId)
    if (!st?.systemPrompt) {
      const result = await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/prompt`, { prompt: { text } })
      st = this.sessions.get(sessionId)
      let turn
      if (st?.turn) { // 受理事件先于响应到达：复用事件开的回合
        if (text && !st.turn.input) st.turn.input = text
        turn = st.turn
      } else if (st?.lastTurn) {
        turn = st.lastTurn // 事件已把这一轮开又收口（极快回合）：不再开新回合
      } else {
        turn = this.#beginTurn(sessionId, { input: text })
      }
      if (result?.data?.id && turn) turn.turnId = result.data.id
      return { sessionId, accepted: true, admitted: result?.data ?? undefined }
    }
    if (!st) await this.resumeSession({ sessionId })
    this.#beginTurn(sessionId, { input: text, legacy: true })
    // 该端点的响应体是本轮最终 assistant 消息（回合结束才返回）：不在这里 await 整轮，
    // 由「响应到达」与「session.idle 事件」两条路径共同收口（先到者收口，幂等）
    this.request('POST', `/session/${encodeURIComponent(sessionId)}/message`, { system: st.systemPrompt, parts: [{ type: 'text', text }] }, { raw: true })
      .then(res => this.#onLegacyMessage(sessionId, res))
      .catch(e => this.#failTurn(sessionId, e))
    return { sessionId, accepted: true, systemPrompt: true }
  }

  /** 发送消息；会话未登记/未知时先 resume 再重试一次。 */
  async sendActive(sessionId, content, extra = {}) {
    try {
      return await this.send(sessionId, content, extra)
    } catch (e) {
      if (!String(e.message).toLowerCase().includes('not found')) throw e
      await this.resumeSession({ sessionId })
      return this.send(sessionId, content, extra)
    }
  }

  /**
   * 等待一轮完成并收集文本/思考/工具调用/token 账本（停滞看门狗语义与家族一致）。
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

      const finish = result => {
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
        timer.unref?.()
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
        // 工具调用恰一次；tool.updated 是执行结果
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

  /** 取消当前轮：POST /api/session/{id}/interrupt（空闲为 no-op；收口信号是 session.idle，1.5s 内未到则本地收口） */
  async stopSession(sessionId) {
    const st = this.sessions.get(sessionId)
    if (!st?.turn) return { stopped: true, alreadyIdle: true }
    st.turn.abortRequested = true
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/interrupt`, {}).catch(e => {
      if (e.code !== 'NOT_FOUND') throw e
    })
    const turn = st.turn
    setTimeout(() => { if (st.turn === turn) this.#endTurn(sessionId, 'interrupted') }, 1500).unref?.()
    return { stopped: true }
  }

  /** 关闭会话：原生归档（PATCH time.archived，不删历史）；ring 尽力清理。未知会话幂等收口（不抛错） */
  async closeSession(sessionId) {
    await this.ensureReady()
    try {
      await this.request('PATCH', `/session/${encodeURIComponent(sessionId)}`, { time: { archived: Date.now() } })
    } catch (e) {
      if (e.code !== 'NOT_FOUND') throw e // 未知会话视为已关闭（幂等）；其余错误如实上抛
    }
    this.ring.delete(sessionId)
    const st = this.sessions.get(sessionId)
    if (st) st.archived = Date.now()
    return { closed: true, archived: true }
  }

  /** 会话列表：GET /api/session（updated 倒序）投影成家族兼容条目；已归档会话默认不列 */
  async listSessions({ limit, includeArchived } = {}) {
    await this.ensureReady()
    const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 500) : 200
    const result = await this.request('GET', `/api/session?limit=${n}&order=desc`)
    const data = Array.isArray(result?.data) ? result.data : []
    return data
      .filter(info => includeArchived || !info.time?.archived)
      .map(info => {
        const st = this.#remember(info)
        const view = this.#view(info.id)
        return {
          ...view,
          title: st?.title || info.title || 'Untitled Session',
          status: st?.turn ? 'running' : 'idle',
          workspace: { workspacePath: st?.directory || info.location?.directory || undefined },
          createdAt: info.time?.created || st?.createdAt,
          updatedAt: info.time?.updated || st?.updatedAt,
          archived: info.time?.archived || undefined,
          model: st?.model,
        }
      })
  }

  /** 会话详情：GET /api/session/{id} 投影（未知会话抛 message 含 'not found' 的错，路由层据此回 404） */
  async readSession(sessionId) {
    await this.ensureReady()
    const result = await this.request('GET', `/api/session/${encodeURIComponent(sessionId)}`)
    const info = result?.data
    if (!info?.id) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    const st = this.#remember(info)
    const cur = this.#currentModel()
    return {
      session: this.#view(sessionId),
      settings: {
        model: {
          current: st?.model
            ? { providerId: st.model.providerId, modelId: st.model.modelId, options: st.model.variant ? { reasoningLevel: st.model.variant } : {} }
            : cur,
        },
        permission: { mode: this.effectiveMode(sessionId) || 'workspace-write' },
      },
      todos: await this.todos(sessionId),
      projection: { status: st?.turn ? 'running' : 'idle' },
    }
  }

  /** 会话详情（活跃度语义与 readSession 相同：opencode 无卸载概念） */
  async readSessionActive(sessionId) {
    return this.readSession(sessionId)
  }

  /** 会话当前工作目录（索引优先，详情兜底） */
  async sessionCwd(sessionId) {
    const st = this.sessions.get(sessionId)
    if (st?.directory) return st.directory
    try {
      const detail = await this.readSession(sessionId)
      return detail?.session?.workspace?.workspacePath
    } catch { /* fallthrough */ }
    const sessions = await this.listSessions({}).catch(() => [])
    const found = sessions.find(s => s.sessionId === sessionId)
    return found?.workspace?.workspacePath
  }

  /** 原生重命名：PATCH /session/{id} {title} */
  async renameSession(sessionId, name) {
    await this.ensureReady()
    await this.request('PATCH', `/session/${encodeURIComponent(sessionId)}`, { title: String(name) })
    const st = this.sessions.get(sessionId)
    if (st) st.title = String(name)
    return { sessionId, name: String(name) }
  }

  /** 权限模式：如实映射到 agent（plan/read-only → 内置 plan；其余 → build），立即生效 */
  async setMode(sessionId, mode) {
    if (!PRESETS.has(mode)) {
      throw new EngineError(`mode must be one of ${[...PRESETS.keys()].join('/')}`, { code: 'INVALID_PARAMS' })
    }
    await this.ensureReady()
    let st = this.sessions.get(sessionId)
    if (!st) {
      await this.readSession(sessionId) // 未知会话：让宿主给出真实错误
      st = this.sessions.get(sessionId)
    }
    const target = PRESETS.get(mode)
    if (st) {
      if (mode === 'plan') {
        if (!st.planEnabled) { st.planEnabled = true; st.baseMode = st.mode && st.mode !== 'plan' ? st.mode : undefined }
      } else {
        st.planEnabled = false
        st.mode = mode
        st.baseMode = undefined
      }
    }
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/agent`, { agent: target.agent })
    if (st) {
      st.agent = target.agent
      this.#ring(sessionId, 'session.updated', { mode: this.effectiveMode(sessionId) || mode, planEnabled: st.planEnabled, agent: target.agent })
    }
    return { sessionId, mode }
  }

  /** 计划模式开关：opencode 原生 plan agent（禁编辑类工具）。开启 = 切到 plan；关闭 = 切回基础预设的 agent */
  async setPlanMode(sessionId, active) {
    if (active) return this.setMode(sessionId, 'plan')
    const st = this.sessions.get(sessionId)
    const base = st?.baseMode && PRESETS.has(st.baseMode) && st.baseMode !== 'plan' ? st.baseMode : 'workspace-write'
    return this.setMode(sessionId, base)
  }

  /** 长期目标操作：opencode 无目标运行时 → 恒 SERVICE_UNAVAILABLE（契约 2 节 degraded）；未知会话 NOT_FOUND */
  async goalAction(sessionId, action) {
    if (!this.sessions.has(sessionId)) await this.readSession(sessionId) // 未知会话：让宿主给出真实错误
    if (action === 'show') return { goal: null }
    throw new EngineError('goals service unavailable on this host: opencode 无长期目标运行时', { code: 'SERVICE_UNAVAILABLE' })
  }

  /** 手动压缩会话历史（原生 POST /api/session/{id}/compact，异步受理；完成时 session.compacted 事件进 ring） */
  async compactSession(sessionId, _instructions) {
    await this.ensureReady()
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/compact`, {})
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  /** 会话级切模型：原生 POST /api/session/{id}/model（后续回合生效） */
  async setModel(sessionId, providerId, modelId, variant) {
    await this.ensureReady()
    let st = this.sessions.get(sessionId)
    if (!st) {
      await this.readSession(sessionId) // 未知会话：让宿主给出真实错误
      st = this.sessions.get(sessionId)
    }
    const model = {
      providerID: providerId || st?.model?.providerId,
      id: modelId || st?.model?.modelId,
      variant: variant || st?.model?.variant || 'default',
    }
    if (!model.providerID || !model.id) throw new EngineError('providerId and modelId are required', { code: 'INVALID_PARAMS' })
    await this.request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, { model })
    if (st) this.#setModelIndex(st, model)
    return { providerId: model.providerID, modelId: model.id }
  }

  /** 会话级推理档位：opencode 的 model.variant（原生，后续回合生效） */
  async setEffort(sessionId, effort) {
    let st = this.sessions.get(sessionId)
    if (!st) {
      await this.readSession(sessionId)
      st = this.sessions.get(sessionId)
    }
    if (!st?.model) throw new EngineError(`session '${sessionId}' has no model to set variant on`, { code: 'INVALID_PARAMS' })
    await this.setModel(sessionId, st.model.providerId, st.model.modelId, effort || undefined)
    return { effort: effort || undefined }
  }

  /**
   * 契约 3.1：原生生效手段 —— 旧版 message 端点的 per-message `system`。
   * 会话空闲（或尚未登记）时记入索引，下一轮起每条消息携带；回合进行中拒绝：抛错
   * （路由层转 applied:false + reason），不得谎报 applied。
   */
  async applySystemPrompt(sessionId, text) {
    const st = this.sessions.get(sessionId)
    if (!st) {
      // 尚未在本进程登记（如重启后的恢复路径）：先登记，新提示词从下一轮生效
      await this.resumeSession({ sessionId, developerInstructions: text || '' })
      return { applied: true }
    }
    if (st.turn) {
      throw new EngineError('当前回合进行中，systemPrompt 将在下一轮生效', { code: 'TURN_IN_PROGRESS' })
    }
    st.systemPrompt = text || ''
    return { applied: true }
  }

  /** 会话级 systemPrompt 当前值（尚未登记的会话返回 ''） */
  systemPromptOf(sessionId) {
    return this.sessions.get(sessionId)?.systemPrompt || ''
  }

  #todosOf(sessionId) {
    const raw = this.sessions.get(sessionId)?.todos
    if (!Array.isArray(raw)) return []
    return raw
      .filter(x => typeof x?.content === 'string' && x.content.trim())
      .map(x => ({
        content: x.content.trim(),
        status: x.status === 'completed' || x.status === 'in_progress' ? x.status : 'pending',
      }))
  }

  /** 当前任务清单：事件缓存的 todos 优先，宿主 GET /session/{id}/todo 兜底 */
  async todos(sessionId) {
    if (this.sessions.get(sessionId)?.todos) return this.#todosOf(sessionId)
    try {
      const list = await this.request('GET', `/session/${encodeURIComponent(sessionId)}/todo`, undefined, { timeoutMs: 5000 })
      const st = this.sessions.get(sessionId)
      if (st && Array.isArray(list)) st.todos = list
      return this.#todosOf(sessionId)
    } catch { return [] }
  }

  // ---------- 模型 / 提供方 / 配置 ----------

  /** 配置（GET /config；限时且失败可降级为空对象；缓存 60s）。只在本模块内取 model/plugin，绝不回显凭据字段 */
  async #config() {
    if (this.configCache && Date.now() - this.configCache.at < 60_000) return this.configCache.value
    let value = {}
    try { value = await this.request('GET', '/config', undefined, { timeoutMs: 4000 }) || {} } catch { value = {} }
    this.configCache = { at: Date.now(), value }
    return value
  }

  #currentModel() {
    const ref = defaultModelRef(this.getDefaultModel?.())
    return ref?.modelId ? { providerId: ref.providerId, modelId: ref.modelId, options: {} } : undefined
  }

  /**
   * 模型目录：GET /api/model + GET /api/provider 投影；缓存 5 分钟（纯 TTL）。
   * available 形状与家族路由消费一致：[{ref:{providerId,modelId}, label, providerLabel,
   *   contextWindow?, reasoning:{levels:[{value,label}], defaultLevel}}]
   * current = 服务配置 defaultModel，其次是 opencode 配置的 model；都没有则 undefined（不臆测默认）。
   */
  async modelCatalog() {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 5 * 60_000 && this.catalogCache.available.length) {
      return { available: this.catalogCache.available, current: this.catalogCache.current }
    }
    await this.ensureReady()
    const [models, providers] = await Promise.all([
      this.request('GET', '/api/model').catch(() => ({ data: [] })),
      this.request('GET', '/api/provider').catch(() => ({ data: [] })),
    ])
    const providerName = new Map()
    for (const p of providers?.data ?? []) if (p?.id) providerName.set(p.id, p.name || p.id)
    const available = (models?.data ?? [])
      .filter(m => m && m.id && m.providerID && m.enabled !== false)
      .map(m => ({
        ref: { providerId: m.providerID, modelId: m.id },
        label: m.name || m.id,
        providerLabel: providerName.get(m.providerID) || m.providerID,
        contextWindow: m.limit?.context,
        reasoning: Array.isArray(m.variants) && m.variants.length
          ? { levels: m.variants.map(v => ({ value: v.id, label: v.id })), defaultLevel: undefined }
          : undefined,
      }))
    let current = this.#currentModel()
    if (!current) {
      const ref = defaultModelRef((await this.#config()).model)
      if (ref?.modelId) current = { providerId: ref.providerId, modelId: ref.modelId, options: {} }
    }
    this.catalogCache = { at: Date.now(), available, current }
    return { available, current }
  }

  /** 配置级默认模型（服务配置 defaultModel 优先；其次是 opencode 配置的 model） */
  async defaultModel() {
    const own = defaultModelRef(this.getDefaultModel?.())
    const ref = own?.modelId ? own : defaultModelRef((await this.#config()).model)
    if (!ref?.modelId) return undefined
    return { provider: ref.providerId, model: ref.modelId, reasoningEffort: undefined }
  }

  /** 提供方列表（GET /api/provider 投影；绝不回显 request/apiKey 等凭据字段） */
  async listProviders() {
    await this.ensureReady()
    const result = await this.request('GET', '/api/provider').catch(() => ({ data: [] }))
    return (result?.data ?? [])
      .filter(p => p?.id)
      .map(p => ({ id: p.id, displayName: p.name || p.id, canEdit: false }))
  }

  /** 已装插件清单（配置 plugin 数组 → 家族 /plugins 形状；绝不带凭据字段） */
  async listPlugins() {
    await this.ensureReady()
    const cfg = await this.#config()
    const out = []
    const seen = new Set()
    for (const item of (Array.isArray(cfg.plugin) ? cfg.plugin : [])) {
      if (typeof item !== 'string' || !item) continue
      let name
      let sourcePath
      if (item.startsWith('file://')) {
        let file = item.slice('file://'.length)
        try { file = decodeURIComponent(file) } catch { /* 原样 */ }
        name = pathBasename(file).replace(/\.(mjs|cjs|js|ts)$/, '')
        sourcePath = file
      } else if (item.startsWith('/')) {
        name = pathBasename(item).replace(/\.(mjs|cjs|js|ts)$/, '')
        sourcePath = item
      } else {
        // npm 包名（可带版本/子路径）：取包名
        name = item.replace(/^@[^/]+\//, '').split(/[@/]/)[0] || item
      }
      if (seen.has(name)) continue
      seen.add(name)
      out.push({ name, sourcePath, marketplace: 'opencode-config', enabled: true })
    }
    return out
  }
}

export { PLAN_AGENT, BUILD_AGENT, FULL_AGENT }
