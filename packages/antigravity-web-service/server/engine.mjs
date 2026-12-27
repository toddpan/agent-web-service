// engine.mjs — Antigravity（agy CLI）会话引擎：每会话一个 `agy --input-format stream-json` 长驻进程。
//
// agy 契约（agy 1.6.x 实测 + 官方 docs/cli/headless）：
//   - spawn：`agy --input-format stream-json --output-format stream-json --print-timeout 0s`
//     [--dangerously-skip-permissions] [--mode accept-edits|auto|plan] [--model <id>]
//     [--effort none|low|medium|high|xhigh|max] [--agent <name>] [--conversation <uuid>] [--add-dir <dir>...]
//     ⚠ 不能用 -p：Go flag 的 -p 贪心吞掉后一个参数（"-p took \"--input-format\" as its prompt"）；
//     不带 -p 时提示词从 stdin 读（--input-format stream-json 的官方路径）
//   - stdin：每轮一行 `{"event":"user","message":{"content":"<text>"}}`；多轮复用同一进程（step_index 累计）；
//     stdin 关闭 → exit 0
//   - stdout：NDJSON 三类事件——
//       {"event":"init","conversation_id":"<uuid>","init":{cwd,tools[],permission_mode}}（进程生命周期一次）
//       {"event":"step_update","step_update":{conversation_id,step_index,state:"ACTIVE"|"DONE",
//         step_type:"user_input"|"agent_response"|"tool"|"checkpoint",tool_name?,text_delta?,
//         duration_seconds?,usage?{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens},
//         tool_info?{name,parameters,output}}}
//       {"event":"result","result":{conversation_id,status:"SUCCESS"|"ERROR"|"CANCELED"|"INTERRUPTED"|…,
//         response,error?,duration_seconds(进程累计),num_turns(进程累计),usage{…}}}
//     result.usage 是本回合各 step 之和（回合粒度）；step_update usage 是单 step 粒度
//   - 会话锁：同一 conversation 不能被两个进程同时打开（Hub / remote-control 亦然）
//     → 本引擎每会话至多一个进程，空闲回收后下次 send 以 `--conversation <uuid>` 复活
//   - 会话持久化：agy 侧 trajectory 落盘 ~/.gemini/antigravity-cli/conversations/<uuid>.db（本服务不读写）；
//     本服务侧 publicId↔agyId 映射与元数据持久化 dataDir/sessions-index.json（同 claude-code 引擎）
//   - SIGINT：中断当前轮（result INTERRUPTED 或进程退出）；stdin 关闭是正常结束出口
//
// 协议映射（REST sessionId == 本服务 publicId，形如 sess_agy_<hex>；agyId 为 agy conversation uuid）：
//   - 事件翻译到家族同构 ring：turn.started / model.streaming{text_delta|tool_call} /
//     tool.updated{result} / turn.usage / turn.completed / turn.failed / session.updated
//   - 停滞看门狗语义与家族一致（waitTurn 游标 + 每事件续期）
//   - 长期目标 / 会话级 systemPrompt / 提问审批桥：agy 无头通道无对应能力 → 契约退化形状
import { spawn } from 'node:child_process'
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { promisify } from 'node:util'
import path from 'node:path'

const execFileAsync = promisify(execFile)

const sleep = ms => new Promise(r => setTimeout(r, ms))
const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

/**
 * 权限预设（dsh 预设别名 + zcode 风格别名）→ agy --mode 映射。
 * agy 无头模式没有应答权限弹窗的通道：skipPermissions=true（默认）时 spawn 带
 * --dangerously-skip-permissions，preset 只是家族形状的标签位 + --mode 的选择依据。
 */
const PLAN_MODE = { agyMode: 'plan', sandbox: 'read-only', approvalPolicy: 'on-request' }
const EDIT_MODE = { agyMode: 'accept-edits', sandbox: 'workspace-write', approvalPolicy: 'never' }
const AUTO_MODE = { agyMode: 'auto', sandbox: 'danger-full-access', approvalPolicy: 'never' }

export const PRESETS = new Map([
  // dsh 预设名
  ['read-only', PLAN_MODE],
  ['workspace-write', EDIT_MODE],
  ['danger-full-access', AUTO_MODE],
  // dsh/claude 风格别名
  ['full-access', AUTO_MODE],
  ['full', AUTO_MODE],
  ['acceptEdits', EDIT_MODE],
  ['default', EDIT_MODE],
  // zcode 风格
  ['plan', PLAN_MODE],
  ['bypassPermissions', AUTO_MODE],
  ['yolo', AUTO_MODE],
  // zcode build/edit
  ['build', EDIT_MODE],
  ['edit', EDIT_MODE],
])

/** REST 层可用的权限模式集合（路由层用 MODES.has() 校验） */
export const MODES = new Set(PRESETS.keys())

/** agy --effort 合法值（agy -h 实测） */
export const EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
/** agy 模型 id 内嵌的档位后缀（agy models 实测：gemini-4-neon-high 等） */
const EFFORT_SUFFIXES = ['xhigh', 'high', 'medium', 'low']

export class EngineError extends Error {
  constructor(message, { code, data } = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    this.data = data
  }
}

/** agy usage → 家族 usage 形状 */
function usageOf(u) {
  if (!u || typeof u !== 'object') return undefined
  const input = num(u.input_tokens)
  const output = num(u.output_tokens)
  const reasoning = num(u.thinking_tokens)
  const cacheRead = num(u.cache_read_tokens)
  return {
    inputTokens: input,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: 0,
    outputTokens: output,
    reasoningTokens: reasoning || undefined,
    totalTokens: num(u.total_tokens) || input + output + reasoning,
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
  return out
}

/** dsh 风格 defaultModel 引用（"provider/model" 字符串或 {provider, model}） */
function defaultModelRef(raw) {
  if (!raw) return undefined
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const modelId = raw.model ?? raw.modelId
    if (!modelId) return undefined
    return { providerId: raw.provider ?? raw.providerId, modelId: String(modelId) }
  }
  const s = String(raw || '').trim()
  if (!s) return undefined
  const slash = s.indexOf('/')
  return slash > 0 ? { providerId: s.slice(0, slash), modelId: s.slice(slash + 1) } : { providerId: undefined, modelId: s }
}

/** 读 agy CLI 自身 settings.json 的默认模型（展示名，如 "Gemini Neon (High)"） */
function readAgySettingsModel() {
  try {
    const p = process.env.ANTIGRAVITY_CONFIG_DIR || path.join(homedir(), '.gemini', 'antigravity-cli', 'settings.json')
    if (!existsSync(p)) return undefined
    const cfg = JSON.parse(readFileSync(p, 'utf-8'))
    return typeof cfg?.model === 'string' && cfg.model.trim() ? cfg.model.trim() : undefined
  } catch { return undefined }
}

/** agy 模型 id 的档位后缀（无后缀 → undefined） */
function effortSuffixOf(modelId) {
  const s = String(modelId || '')
  return EFFORT_SUFFIXES.find(e => s.endsWith(`-${e}`))
}

// ---------------------------------------------------------------------------

/**
 * 单会话进程包装：一个 agy stream-json 进程 == 一个 conversation。
 * 生命周期完全由 AntigravityEngine 驱动（spawn / writeUser / interrupt / close）。
 */
class AgySession {
  #stdoutBuf = ''
  #stderrTail = ''
  #closing = false
  #hardKillTimer = null
  #interruptSent = false

  /**
   * @param {AntigravityEngine} engine
   * @param {object} opts cwd 必填；resumeId 提供时以 --conversation 续接；
   *   mode/model/effort/agent 转成对应 spawn 旗标（进程级，重启进程才生效）
   */
  constructor(engine, { publicId, cwd, resumeId, mode, model, effort, agent, addDirs } = {}) {
    this.engine = engine
    this.publicId = publicId
    this.cwd = cwd
    this.resumeId = resumeId || null
    this.mode = mode || undefined
    this.model = model || undefined
    this.effort = effort || undefined
    this.agent = agent || undefined
    this.addDirs = Array.isArray(addDirs) ? addDirs.filter(Boolean) : []
    /** agy 真实 conversation id（init 事件到达后才有；用于 --conversation 复活） */
    this.agyId = resumeId || null
    this.permissionMode = undefined
    this.tools = []
    this.child = null
    this.exitInfo = null
    /** 最近一次 stdout 输出时刻（空闲回收与启动看门狗用） */
    this.lastOutputAt = 0
  }

  get alive() {
    return !!this.child && this.exitInfo == null
  }

  /** spawn 旗标构建（family 配置 → agy CLI 参数；见文件头契约） */
  #args() {
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '0s']
    if (this.engine.skipPermissions) args.push('--dangerously-skip-permissions')
    const presetMode = this.mode && PRESETS.get(this.mode)
    if (presetMode?.agyMode) args.push('--mode', presetMode.agyMode)
    if (this.model) args.push('--model', String(this.model))
    if (this.effort && EFFORTS.has(String(this.effort))) args.push('--effort', String(this.effort))
    if (this.agent) args.push('--agent', String(this.agent))
    for (const d of this.addDirs) args.push('--add-dir', d)
    if (this.resumeId) args.push('--conversation', this.resumeId)
    return args
  }

  start() {
    const args = this.#args()
    this.engine.log('info', `agy spawn: ${this.engine.agyBin} ${args.join(' ')} (cwd=${this.cwd})`)
    let child
    try {
      child = spawn(this.engine.agyBin, args, {
        cwd: this.cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
      })
    } catch (e) {
      // spawn 同步失败（如二进制不存在）：以 exitInfo 形式呈现，让上层按引擎退出路径收口
      this.exitInfo = { code: -1, signal: null, error: e?.message || String(e) }
      this.engine.onSessionExit(this, -1, null, e?.message)
      return
    }
    this.child = child
    this.lastOutputAt = Date.now()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      this.lastOutputAt = Date.now()
      this.#stdoutBuf += chunk
      let idx
      while ((idx = this.#stdoutBuf.indexOf('\n')) >= 0) {
        const line = this.#stdoutBuf.slice(0, idx).trim()
        this.#stdoutBuf = this.#stdoutBuf.slice(idx + 1)
        if (line) this.engine.onAgyLine(this, line)
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', chunk => {
      this.#stderrTail = (this.#stderrTail + chunk).slice(-4096)
    })
    child.on('error', e => {
      // ENOENT 等异步 spawn 错误（无后续 exit 事件）：定过性并走统一退出路径，失败活跃回合
      if (this.exitInfo != null) return // 已由 exit / 重复 error 定过性
      this.exitInfo = { code: -1, signal: null, error: e?.message || String(e) }
      if (this.#hardKillTimer) { clearTimeout(this.#hardKillTimer); this.#hardKillTimer = null }
      this.engine.log('warn', `agy spawn error session=${this.publicId}: ${e?.message}`)
      this.engine.onSessionExit(this, -1, null, e?.message)
    })
    child.on('exit', (code, signal) => {
      if (this.exitInfo) return // spawn error 已定过性
      this.exitInfo = { code, signal }
      if (this.#hardKillTimer) { clearTimeout(this.#hardKillTimer); this.#hardKillTimer = null }
      const errText = this.#stderrTail.trim() || undefined
      this.engine.onSessionExit(this, code, signal, errText)
    })
  }

  /** 喂一轮用户消息（NDJSON user 事件） */
  writeUser(text) {
    if (!this.alive) throw new EngineError('agy session process is not running', { code: 'ENGINE_EXITED' })
    this.child.stdin.write(JSON.stringify({ event: 'user', message: { content: String(text ?? '') } }) + '\n')
  }

  /** 请求中断当前轮：SIGINT + 3s 后仍未退出的强杀兜底 */
  interrupt() {
    if (!this.alive || this.#interruptSent) return
    this.#interruptSent = true
    try { this.child.kill('SIGINT') } catch { /* gone */ }
    if (this.#hardKillTimer) clearTimeout(this.#hardKillTimer)
    this.#hardKillTimer = setTimeout(() => {
      if (this.alive) { try { this.child.kill('SIGKILL') } catch { /* gone */ } }
    }, 3000)
    this.#hardKillTimer.unref?.()
  }

  /** 干净关闭（空闲回收 / 会话关闭 / 服务停止）：stdin 收口 → SIGTERM → SIGKILL */
  close({ timeoutMs = 2000 } = {}) {
    if (this.#closing) return
    this.#closing = true
    if (this.#hardKillTimer) { clearTimeout(this.#hardKillTimer); this.#hardKillTimer = null }
    if (!this.child || !this.alive) return
    try { this.child.stdin.end() } catch { /* gone */ }
    const killer = setTimeout(() => {
      if (this.alive) { try { this.child.kill('SIGKILL') } catch { /* gone */ } }
    }, timeoutMs)
    killer.unref?.()
    try { this.child.kill('SIGTERM') } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------------------

export class AntigravityEngine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.agyBin        agy 可执行文件（绝对路径或 PATH 名）
   * @param {string} [opts.cwd]         引擎级默认工作目录（会话未带 cwd 时兜底）
   * @param {string} [opts.dataDir]     本服务数据目录（sessions-index.json 持久化位置）
   * @param {boolean} [opts.skipPermissions]  spawn 是否带 --dangerously-skip-permissions（默认 true）
   * @param {string} [opts.defaultEffort]     默认 --effort（空 = 不传）
   * @param {function} [opts.getDefaultModel] () => cfg.defaultModel（"provider/model" 或对象）
   */
  constructor({
    agyBin = 'agy', cwd, dataDir, log = () => {},
    requestTimeoutMs = 120000, turnStallTimeoutMs = 180_000,
    skipPermissions = true, defaultEffort = '', getDefaultModel,
    sessionIdleTimeoutMs = 10 * 60_000, maxSessions = 16, ringLimit = 4000,
  } = {}) {
    super()
    this.agyBin = agyBin
    this.cwd = cwd || process.cwd()
    this.dataDir = dataDir || this.cwd
    this.log = log
    this.requestTimeoutMs = requestTimeoutMs
    this.turnStallTimeoutMs = turnStallTimeoutMs
    this.skipPermissions = skipPermissions !== false
    this.defaultEffort = defaultEffort || ''
    this.getDefaultModel = getDefaultModel
    this.sessionIdleTimeoutMs = sessionIdleTimeoutMs
    this.maxSessions = maxSessions
    this.ringLimit = ringLimit

    /** publicId -> AgySession（活跃进程） */
    this.sessions = new Map()
    /** publicId -> in-flight spawn promise（并发启动去重） */
    this.starting = new Map()
    /** publicId -> 持久元数据 {title,cwd,agyId,mode,model,effort,agent,createdAt,updatedAt,archived} */
    this.index = new Map()
    /** publicId -> {turn, lastTurn}（回合状态机） */
    this.state = new Map()
    /** publicId -> {events:[], eventSeq:0}（内存 ring，与家族引擎同构） */
    this.ring = new Map()
    /** publicId -> {mode, planEnabled, baseMode}（权限模式当前值） */
    this.modeState = new Map()
    /** 挂起问答/授权批次（agy stream-json 无交互应答通道：恒空，桥退化） */
    this.interactions = new Map()
    /** publicId -> 创建时携带的 systemPrompt 期望值（agy 无注入通道：仅记录） */
    this.systemPrompts = new Map()

    this.catalogCache = null // {at, available, current, source}
    this.pluginsCache = null // {at, value}

    this.#loadIndex()
    this.idleTimer = this.sessionIdleTimeoutMs > 0
      ? setInterval(() => this.#reapIdle(), Math.min(60_000, this.sessionIdleTimeoutMs / 2)).unref()
      : null
  }

  get running() { return true } // 服务进程本身即引擎宿主（对齐 system/status 字段语义）

  /** 宿主能力位：agy 无头 stream-json 无 system prompt 注入通道 → 恒 false（契约 3.1 退化） */
  get supportsSystemPrompt() { return false }

  ensureReady() { return Promise.resolve() }

  stop() {
    if (this.idleTimer) clearInterval(this.idleTimer)
    for (const s of this.sessions.values()) s.close({ timeoutMs: 1000 })
  }

  // ---- index 持久化 --------------------------------------------------------

  #indexPath() { return path.join(this.dataDir, 'sessions-index.json') }

  #loadIndex() {
    try {
      const obj = JSON.parse(readFileSync(this.#indexPath(), 'utf-8'))
      for (const [id, meta] of Object.entries(obj.sessions || {})) this.index.set(id, meta)
    } catch { /* 首次无文件 */ }
  }

  #persistIndex() {
    try {
      mkdirSync(this.dataDir, { recursive: true })
      writeFileSync(this.#indexPath(), JSON.stringify({ sessions: Object.fromEntries(this.index) }, null, 2))
    } catch (e) { this.log('warn', `persist index failed: ${e.message}`) }
  }

  #meta(sessionId) {
    return this.index.get(sessionId)
  }

  #metaOrThrow(sessionId) {
    const meta = this.#meta(sessionId)
    if (!meta) throw new EngineError(`session '${sessionId}' not found`, { code: 'NOT_FOUND' })
    return meta
  }

  /** 会话索引投影（REST 层与家族 session 形状兼容的视图） */
  #view(sessionId) {
    const meta = this.#meta(sessionId)
    if (!meta) return undefined
    return {
      sessionId,
      id: sessionId,
      title: meta.title || 'Untitled Session',
      mode: this.effectiveMode(sessionId) || meta.mode,
      status: this.state.get(sessionId)?.turn ? 'running' : 'idle',
      workspace: { workspacePath: meta.cwd },
      createdAt: meta.createdAt,
      updatedAt: meta.updatedAt,
      archived: meta.archived || undefined,
      model: meta.model,
      agyConversationId: meta.agyId || undefined,
    }
  }

  #touchMeta(sessionId, patch) {
    const meta = this.#meta(sessionId)
    if (!meta) return
    Object.assign(meta, patch, { updatedAt: Date.now() })
    this.#persistIndex()
  }

  // ---- 事件 ring（家族同构）--------------------------------------------------

  pushEvent(sessionId, type, payload = {}) {
    if (!sessionId) return null
    let entry = this.ring.get(sessionId)
    if (!entry) { entry = { events: [], eventSeq: 0 }; this.ring.set(sessionId, entry) }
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

  /** ring 读取兜底（agy 无跨进程事件重放 API：重放只来自本进程 ring） */
  async events(sessionId, { afterSeq, limit } = {}) {
    const all = this.ring.get(sessionId)?.events || []
    let list = afterSeq != null ? all.filter(ev => (ev.seq ?? 0) > afterSeq) : all.slice()
    if (typeof limit === 'number' && limit > 0) list = list.slice(-limit)
    return { sessionId, events: list, eventSeq: this.ringEventSeq(sessionId) }
  }

  // ---- agy stdout NDJSON 分发 -------------------------------------------------

  /** AgySession stdout 每行回调（已 JSON.parse 前置在 session 侧） */
  onAgyLine(session, line) {
    let obj
    try { obj = JSON.parse(line) } catch { return } // 非 JSON 行（进度提示等）忽略
    const sessionId = session.publicId
    const ev = obj?.event
    if (ev === 'init') {
      const agyId = obj.conversation_id || obj.init?.conversation_id
      const meta = this.#meta(sessionId)
      if (agyId && meta && meta.agyId !== agyId) {
        meta.agyId = agyId
        meta.updatedAt = Date.now()
        this.#persistIndex()
      }
      session.agyId = agyId || session.agyId
      session.permissionMode = obj.init?.permission_mode
      session.tools = Array.isArray(obj.init?.tools) ? obj.init.tools.length : 0
      const presetMode = this.modeState.get(sessionId)?.mode
      this.pushEvent(sessionId, 'session.updated', {
        mode: this.effectiveMode(sessionId) || presetMode,
        planEnabled: this.modeState.get(sessionId)?.planEnabled === true,
        agyConversationId: agyId || undefined,
        permissionMode: session.permissionMode,
      })
      return
    }
    if (ev === 'step_update') return this.#onStep(sessionId, obj.step_update || {})
    if (ev === 'result') return this.#onResult(sessionId, obj.result || {})
    // 其余未知事件类型：忽略（agy 未来可能扩展）
  }

  #onStep(sessionId, s) {
    const st = this.state.get(sessionId)
    const stepType = s.step_type
    if (stepType === 'user_input') {
      // 回合准入兜底：send() 已先开回合；事件先到（理论不可能，stdin 同步写）则补开
      if (!st?.turn) this.#beginTurn(sessionId, { input: '' })
      return
    }
    if (!st?.turn) return // 无回合中的杂音 step（收尾后残留）：忽略
    const turn = st.turn
    if (stepType === 'agent_response') {
      if (typeof s.text_delta === 'string' && s.text_delta.length) {
        turn.text += s.text_delta
        this.pushEvent(sessionId, 'model.streaming', { kind: 'text_delta', delta: s.text_delta })
      }
      if (s.usage && typeof s.usage === 'object') {
        turn.usage = addUsage(turn.usage, usageOf(s.usage))
        this.pushEvent(sessionId, 'turn.usage', { usage: turn.usage })
      }
      return
    }
    if (stepType === 'tool') {
      const callId = `${sessionId}:t${num(s.step_index)}`
      const info = s.tool_info && typeof s.tool_info === 'object' ? s.tool_info : {}
      if (s.state === 'ACTIVE') {
        this.pushEvent(sessionId, 'model.streaming', {
          kind: 'tool_call',
          toolCallId: callId,
          toolName: s.tool_name || info.name || 'tool',
          input: info.parameters ?? {},
        })
      } else if (s.state === 'DONE') {
        const output = info.output
        this.pushEvent(sessionId, 'tool.updated', {
          kind: 'result',
          toolCallId: callId,
          result: { success: true, content: typeof output === 'string' ? output : JSON.stringify(output ?? '') },
          duration: s.duration_seconds != null ? Math.round(num(s.duration_seconds) * 1000) : undefined,
        })
      }
      return
    }
    // checkpoint 等其它 step 类型：无家族对应，忽略
  }

  #onResult(sessionId, r) {
    const meta = this.#meta(sessionId)
    if (meta) {
      if (r.conversation_id && meta.agyId !== r.conversation_id) {
        meta.agyId = r.conversation_id
        const session = this.sessions.get(sessionId)
        if (session) session.agyId = r.conversation_id
      }
      meta.updatedAt = Date.now()
      this.#persistIndex()
    }
    const st = this.state.get(sessionId)
    if (!st?.turn) return // 无回合的杂散 result（上一轮已看门狗收口）：忽略
    const turn = st.turn
    if (!turn.usage && r.usage && typeof r.usage === 'object') turn.usage = usageOf(r.usage)
    const status = String(r.status || '').toUpperCase()
    let resultType = 'completed'
    if (status === 'ERROR') {
      turn.error = r.error || `agy result status ${status}`
      resultType = 'error'
    } else if (status === 'INTERRUPTED' || status === 'CANCELED' || turn.abortRequested) {
      resultType = 'interrupted'
    } else if (status !== 'SUCCESS') {
      turn.error = turn.error || `agy result status ${status || 'UNKNOWN'}`
      resultType = 'error'
    }
    // result.response 是本回合权威全文（优先于累计 delta）
    const response = typeof r.response === 'string' && r.response.trim() ? r.response : turn.text
    this.#endTurn(sessionId, resultType, { response })
  }

  // ---- 回合状态机 ------------------------------------------------------------

  #stateOf(sessionId) {
    let st = this.state.get(sessionId)
    if (!st) { st = { turn: undefined, lastTurn: undefined }; this.state.set(sessionId, st) }
    return st
  }

  #beginTurn(sessionId, { input = '' } = {}) {
    const st = this.#stateOf(sessionId)
    if (st.turn) this.#endTurn(sessionId, this.#resultTypeOf(sessionId)) // 上一轮没等到收口信号：先行收口
    const turn = {
      turnId: `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
      input, startedAt: Date.now(), text: '', usage: undefined,
      error: undefined, abortRequested: false, final: undefined,
    }
    st.turn = turn
    st.lastTurn = undefined
    this.#touchMeta(sessionId, {})
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    this.pushEvent(sessionId, 'turn.started', { turnId: turn.turnId, turnNumber: undefined, input })
    return turn
  }

  #resultTypeOf(sessionId) {
    const turn = this.state.get(sessionId)?.turn
    if (!turn) return 'completed'
    if (turn.abortRequested) return 'interrupted'
    if (turn.error) return 'error'
    return 'completed'
  }

  #endTurn(sessionId, resultType = 'completed', extra = {}) {
    const st = this.state.get(sessionId)
    const turn = st?.turn
    if (!st || !turn) return
    const type = resultType === 'error' ? 'turn.failed' : 'turn.completed'
    const response = (extra.response ?? turn.text).trim()
    st.turn = undefined
    st.lastTurn = turn
    this.#touchMeta(sessionId, {})
    this.pushEvent(sessionId, type, {
      turnId: turn.turnId,
      response,
      usage: turn.usage,
      duration: Date.now() - turn.startedAt,
      resultType,
      error: resultType === 'error' ? (turn.error || 'turn failed') : undefined,
      reasoning: undefined,
    })
  }

  /** 本服务发起的回合失败（spawn 失败、进程异常退出等）：error 事件 + turn.failed 收口 */
  #failTurn(sessionId, err) {
    const message = err?.message || String(err)
    const st = this.state.get(sessionId)
    if (!st) return
    if (st.turn) st.turn.error = message
    this.pushEvent(sessionId, 'error', { message })
    this.#endTurn(sessionId, 'error')
  }

  // ---- agy 进程生命周期 --------------------------------------------------------

  /** 进程退出回调（AgySession exit / spawn error 都走这里） */
  onSessionExit(session, code, signal, errText) {
    const sessionId = session.publicId
    if (this.sessions.get(sessionId) === session) this.sessions.delete(sessionId)
    this.starting?.delete(sessionId)
    this.log('warn', `agy exited (signal=${signal || code}) session=${sessionId}${session.resumeId ? ` resume=${session.resumeId}` : ''}${errText ? ` stderr=${String(errText).slice(0, 200)}` : ''}`)
    this.emit('engine-exit', { sessionId, code, signal })
    const st = this.state.get(sessionId)
    if (st?.turn) {
      if (!st.turn.error) st.turn.error = errText || `agy process exited (signal=${signal || code})`
      if (st.turn.abortRequested) {
        // 用户取消路径：SIGINT 后进程退出，按 interrupted 收口（result INTERRUPTED 若已到则已收口）
        this.#endTurn(sessionId, 'interrupted')
      } else {
        this.#failTurn(sessionId, new Error(st.turn.error))
      }
    }
  }

  /** 确保会话进程存活（空闲回收 / 崩溃后以 --conversation 复活）；并发启动去重 */
  async #ensureProcess(sessionId) {
    const meta = this.#metaOrThrow(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing?.alive) return existing
    const inflight = this.starting?.get(sessionId)
    if (inflight) return inflight
    const p = (async () => {
      this.#enforceSessionCap()
      const ms = this.modeState.get(sessionId)
      const session = new AgySession(this, {
        publicId: sessionId,
        cwd: meta.cwd || this.cwd,
        resumeId: meta.agyId || undefined,
        mode: this.effectiveMode(sessionId) || meta.mode,
        model: meta.model,
        effort: meta.effort || this.defaultEffort || undefined,
        agent: meta.agent,
        addDirs: meta.addDirs,
      })
      this.sessions.set(sessionId, session)
      session.start()
      if (session.exitInfo) {
        // spawn 同步失败：已走退出路径；这里转成显式错误
        this.sessions.delete(sessionId)
        throw new EngineError(`failed to spawn agy: ${session.exitInfo.error || 'unknown error'}`, { code: 'ENGINE_ERROR' })
      }
      return session
    })()
    if (!this.starting) this.starting = new Map()
    this.starting.set(sessionId, p)
    try { return await p } finally { this.starting.delete(sessionId) }
  }

  /** 会话进程数量上限：超出时按 lastOutputAt 回收最旧的空闲进程（活跃回合不动） */
  #enforceSessionCap() {
    if (this.sessions.size < this.maxSessions) return
    const idle = [...this.sessions.values()]
      .filter(s => !this.state.get(s.publicId)?.turn)
      .sort((a, b) => a.lastOutputAt - b.lastOutputAt)
    for (const s of idle) {
      if (this.sessions.size < this.maxSessions) break
      s.close({ timeoutMs: 500 })
    }
  }

  /** 空闲回收：进程退出不影响会话历史，下次 send 自动 --conversation 复活 */
  #reapIdle() {
    const now = Date.now()
    for (const s of [...this.sessions.values()]) {
      if (this.state.get(s.publicId)?.turn) continue
      if (now - (s.lastOutputAt || 0) >= this.sessionIdleTimeoutMs) {
        this.log('info', `reaping idle agy process ${s.publicId}`)
        s.close({ timeoutMs: 1000 })
      }
    }
  }

  // ---- 对外方法面（与家族引擎同构；见 test/fake-engine.mjs 注释）-----------------

  /** 预设名 → {agyMode, sandbox, approvalPolicy}（未知返回 undefined） */
  resolvePreset(mode) {
    return PRESETS.get(mode)
  }

  /**
   * 创建会话：登记 publicId↔元数据并持久化；进程懒启动（首次 send 才 spawn）。
   * 返回 {session, requestedMode}。
   */
  async createSession({ workspacePath, mode, model, thoughtLevel, developerInstructions, effort, addDirs } = {}) {
    if (!workspacePath) throw new EngineError('workspacePath is required', { code: 'INVALID_PARAMS' })
    const presetName = mode && PRESETS.has(mode) ? mode : 'workspace-write'
    const variant = effort || thoughtLevel
    const publicId = `sess_agy_${randomBytes(6).toString('hex')}`
    const meta = {
      title: '',
      cwd: String(workspacePath),
      agyId: null,
      mode: presetName,
      model: model?.model ? String(model.model) : undefined,
      effort: variant ? String(variant) : (this.defaultEffort || undefined),
      agent: undefined,
      addDirs: Array.isArray(addDirs) ? addDirs.map(String).filter(Boolean) : undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    this.index.set(publicId, meta)
    this.#persistIndex()
    this.modeState.set(publicId, { mode: presetName, planEnabled: presetName === 'plan' })
    this.ring.set(publicId, { events: [], eventSeq: 0 })
    if (developerInstructions) this.systemPrompts.set(publicId, String(developerInstructions))
    return { session: this.#view(publicId), requestedMode: presetName }
  }

  /** 恢复既有会话（本服务 index 里有元数据即可续聊；未知会话 NOT_FOUND） */
  async resumeSession({ sessionId } = {}) {
    if (!sessionId) throw new EngineError('sessionId is required', { code: 'INVALID_PARAMS' })
    const meta = this.#metaOrThrow(sessionId)
    if (!this.ring.has(sessionId)) this.ring.set(sessionId, { events: [], eventSeq: 0 })
    if (!this.modeState.has(sessionId)) this.modeState.set(sessionId, { mode: meta.mode || 'workspace-write', planEnabled: false })
    // 恢复语义 = 元数据登记就绪；进程在下次 send 时按 --conversation 懒复活（会话锁：不抢 Hub 占用）
    return { sessionId }
  }

  /** 会话列表：本服务 index 投影（updatedAt 倒序；已归档默认不列） */
  async listSessions({ limit, includeArchived } = {}) {
    const n = typeof limit === 'number' && limit > 0 ? Math.min(limit, 500) : 200
    return [...this.index.entries()]
      .filter(([id, m]) => includeArchived || !m.archived)
      .sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0))
      .slice(0, n)
      .map(([id]) => this.#view(id))
  }

  /** 会话详情（index + 活跃进程状态投影；未知会话抛「not found」，路由层据此回 404） */
  async readSession(sessionId) {
    const meta = this.#metaOrThrow(sessionId)
    const current = await this.modelCatalog().then(c => c.current).catch(() => undefined)
    const modelId = meta.model || current?.modelId
    return {
      session: this.#view(sessionId),
      settings: {
        model: {
          current: {
            providerId: current?.providerId || 'antigravity',
            ...(modelId ? { modelId } : {}),
            options: meta.effort ? { reasoningLevel: meta.effort } : {},
          },
        },
        permission: { mode: this.effectiveMode(sessionId) || meta.mode || 'workspace-write' },
      },
      todos: [],
      projection: { status: this.state.get(sessionId)?.turn ? 'running' : 'idle' },
    }
  }

  /** 会话详情（要求进程内活跃：agy 语义下与 readSession 相同——进程可随时按需复活） */
  async readSessionActive(sessionId) {
    return this.readSession(sessionId)
  }

  /** 会话当前工作目录 */
  async sessionCwd(sessionId) {
    return this.#metaOrThrow(sessionId).cwd || this.cwd
  }

  /** 关闭会话：杀进程 + 标记归档（agy trajectory 保留）+ ring 清理。未知会话幂等收口（不抛错） */
  async closeSession(sessionId) {
    const session = this.sessions.get(sessionId)
    if (session) session.close({ timeoutMs: 1000 })
    const meta = this.#meta(sessionId)
    if (meta) {
      meta.archived = Date.now()
      meta.updatedAt = Date.now()
      this.#persistIndex()
    }
    this.ring.delete(sessionId)
    return { closed: true, archived: meta ? true : false }
  }

  /** 取消当前轮：SIGINT（agy result INTERRUPTED 或进程退出收口）；3s 内两者都未到则本地 interrupted 收口 */
  async stopSession(sessionId) {
    const st = this.state.get(sessionId)
    if (!st?.turn) return { stopped: true, alreadyIdle: true }
    st.turn.abortRequested = true
    const session = this.sessions.get(sessionId)
    if (session?.alive) session.interrupt()
    const turn = st.turn
    setTimeout(() => {
      if (this.state.get(sessionId)?.turn === turn) {
        // SIGINT 未生效（agy 无响应）：强杀进程兜底，本地 interrupted 收口
        session?.interrupt()
        this.#endTurn(sessionId, 'interrupted')
      }
    }, 3000).unref?.()
    return { stopped: true }
  }

  /** 发送消息：确保进程（空闲复活带 --conversation）→ 开回合 → stdin 喂 user 事件 */
  async send(sessionId, content, _extra = {}) {
    this.#metaOrThrow(sessionId) // 未知会话：真实 NOT_FOUND
    const text = String(content ?? '')
    const session = await this.#ensureProcess(sessionId)
    this.#beginTurn(sessionId, { input: text })
    try {
      session.writeUser(text)
    } catch (e) {
      this.#failTurn(sessionId, e)
      throw e
    }
    return { sessionId, accepted: true }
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
   * 等待一轮完成并收集文本/工具调用/token 账本（停滞看门狗语义与家族一致）。
   * 游标语义：只处理订阅之后的事件；未见 turn.started 前的 turn.completed 属于上一轮，忽略。
   */
  waitTurn(sessionId, { timeoutMs = 0, stallTimeoutMs } = {}) {
    const stallGap = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs)
      : Number(timeoutMs) > 0 ? Number(timeoutMs)
        : (this.turnStallTimeoutMs || 180_000)
    return new Promise(resolve => {
      const cursor = this.ringEventSeq(sessionId)
      let content = ''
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
          reasoning: undefined,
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

  // ---------- 模式 / 协作 / 模型 ----------

  /** 权限模式：映射到 agy --mode（进程级：空闲进程立即重启进程生效；回合中下一轮生效） */
  async setMode(sessionId, mode) {
    if (!PRESETS.has(mode)) {
      throw new EngineError(`mode must be one of ${[...PRESETS.keys()].join('/')}`, { code: 'INVALID_PARAMS' })
    }
    const meta = this.#metaOrThrow(sessionId)
    const ms = this.modeState.get(sessionId) || { mode, planEnabled: false }
    if (mode === 'plan') {
      if (!ms.planEnabled) { ms.planEnabled = true; ms.baseMode = ms.mode && ms.mode !== 'plan' ? ms.mode : undefined }
    } else {
      ms.planEnabled = false
      ms.mode = mode
      ms.baseMode = undefined
    }
    this.modeState.set(sessionId, ms)
    this.#touchMeta(sessionId, { mode })
    // --mode 是进程级旗标：空闲进程直接回收，下次 send 以新 mode 复活（回合中不动）
    const session = this.sessions.get(sessionId)
    if (session?.alive && !this.state.get(sessionId)?.turn) session.close({ timeoutMs: 1000 })
    this.pushEvent(sessionId, 'session.updated', { mode: this.effectiveMode(sessionId) || mode, planEnabled: ms.planEnabled })
    return { sessionId, mode }
  }

  effectiveMode(sessionId) {
    const ms = this.modeState.get(sessionId)
    if (!ms) return null
    return ms.planEnabled ? 'plan' : ms.mode
  }

  /** 计划模式开关：agy --mode plan（只读审查）。开启 = 切 plan；关闭 = 切回基础预设 */
  async setPlanMode(sessionId, active) {
    if (active) return this.setMode(sessionId, 'plan')
    const ms = this.modeState.get(sessionId)
    const base = ms?.baseMode && PRESETS.has(ms.baseMode) && ms.baseMode !== 'plan' ? ms.baseMode : 'workspace-write'
    return this.setMode(sessionId, base)
  }

  /** 长期目标操作：agy 无目标运行时 → 恒 SERVICE_UNAVAILABLE（契约 2 节 degraded）；未知会话 NOT_FOUND */
  async goalAction(sessionId, action) {
    this.#metaOrThrow(sessionId) // 未知会话：真实错误
    if (action === 'show') return { goal: null }
    throw new EngineError('goals service unavailable on this host: agy 无长期目标运行时', { code: 'SERVICE_UNAVAILABLE' })
  }

  /**
   * 手动压缩会话历史：agy 无头通道无 per-conversation compact API（trajectory 上下文由 agy
   * cascade 自管）。语义如实：受理请求 = 回收空闲进程（释放上下文驻留），agy 侧按自身策略压缩。
   */
  async compactSession(sessionId, _instructions) {
    this.#metaOrThrow(sessionId)
    const session = this.sessions.get(sessionId)
    if (session?.alive && !this.state.get(sessionId)?.turn) session.close({ timeoutMs: 1000 })
    return { compact: { state: 'accepted' }, response: { accepted: true } }
  }

  /** 会话级切模型：记录 meta.model（--model 进程级；空闲进程回收，下次 spawn 生效） */
  async setModel(sessionId, providerId, modelId) {
    const meta = this.#metaOrThrow(sessionId)
    if (!modelId) throw new EngineError('modelId is required', { code: 'INVALID_PARAMS' })
    const id = String(modelId)
    const suffix = effortSuffixOf(id)
    const patch = { model: id }
    if (suffix) patch.effort = suffix
    this.#touchMeta(sessionId, patch)
    const session = this.sessions.get(sessionId)
    if (session?.alive && !this.state.get(sessionId)?.turn) session.close({ timeoutMs: 1000 })
    this.pushEvent(sessionId, 'session.updated', { model: id })
    return { providerId: providerId || 'antigravity', modelId: id }
  }

  /** 会话级推理档位：agy 模型 id 内嵌档位（换后缀）；无后缀模型改传 --effort */
  async setEffort(sessionId, effort) {
    const meta = this.#metaOrThrow(sessionId)
    const e = String(effort || '').trim()
    if (!EFFORTS.has(e)) {
      throw new EngineError(`effort must be one of ${[...EFFORTS].join('/')}`, { code: 'INVALID_PARAMS' })
    }
    const patch = { effort: e === 'none' ? undefined : e }
    const cur = meta.model
    const suffix = effortSuffixOf(cur)
    if (suffix && EFFORT_SUFFIXES.includes(e)) {
      patch.model = `${cur.slice(0, -(suffix.length + 1))}-${e}` // 换 id 内嵌档位
    }
    this.#touchMeta(sessionId, patch)
    const session = this.sessions.get(sessionId)
    if (session?.alive && !this.state.get(sessionId)?.turn) session.close({ timeoutMs: 1000 })
    this.pushEvent(sessionId, 'session.updated', { model: patch.model || cur, effort: e })
    return { effort: e }
  }

  /** 原生重命名：本服务 index.title（agy 无头通道无 rename API） */
  async renameSession(sessionId, name) {
    this.#metaOrThrow(sessionId)
    this.#touchMeta(sessionId, { title: String(name) })
    return { sessionId, name: String(name) }
  }

  /**
   * 契约 3.1：agy 无头 stream-json 无 system prompt 注入通道 → 不谎报 applied。
   * 引擎 supportsSystemPrompt=false 时共享路由根本不会调到这里；文本仅按期望状态落盘（store）。
   */
  async applySystemPrompt(sessionId, text) {
    this.#metaOrThrow(sessionId)
    if (text) this.systemPrompts.set(sessionId, String(text))
    return { applied: false, reason: 'agy headless 不支持会话级 system prompt 注入' }
  }

  /** 会话级 systemPrompt 当前值（不支持注入：恒 ''，期望值在共享 store） */
  systemPromptOf(sessionId) {
    return ''
  }

  // ---------- 提问/审批桥（退化）----------

  /**
   * 挂起问答/授权批次。agy stream-json 无交互应答通道（无权审批弹窗也无法程序化答复），
   * 默认 skipPermissions 下也不产生审批批次 → 恒空数组（契约 3.3 退化形状）。
   * @param {string} [sessionId] 缺省 = 全部会话
   */
  listQuestions(sessionId) {
    void sessionId
    return []
  }

  /** 答复挂起批次：无批次可答 → 恒 NOT_FOUND（与家族 {ok, code} 形状一致） */
  answerQuestion(batchId, _body) {
    return { ok: false, code: 'NOT_FOUND', error: `批次 ${batchId} 不存在或已答复（agy 无头通道无交互应答）` }
  }

  // ---------- 模型 / 提供方 / 插件 ----------

  #currentModelFromCfg() {
    const ref = defaultModelRef(this.getDefaultModel?.())
    return ref?.modelId ? { providerId: ref.providerId || 'antigravity', modelId: ref.modelId } : undefined
  }

  /** `agy models` 实时清单（tab 分隔 id\tLabel；TTL 5 分钟；失败回落静态目录） */
  async #agyModels() {
    try {
      const { stdout } = await execFileAsync(this.agyBin, ['models'], { timeout: 20000, maxBuffer: 4 * 1024 * 1024 })
      const out = []
      for (const line of String(stdout || '').split('\n')) {
        const tab = line.indexOf('\t')
        if (tab <= 0) continue // 跳过 "Fetching available models..." 等进度行
        const id = line.slice(0, tab).trim()
        const label = line.slice(tab + 1).trim()
        if (id) out.push([id, label])
      }
      if (out.length) return { entries: out, source: 'live' }
    } catch { /* 未登录 / 超时 / 二进制不可用 → 静态回落 */ }
    return { entries: AGY_STATIC_MODELS, source: 'fallback' }
  }

  /**
   * 模型目录：`agy models` 投影（agy 的模型 id 内嵌档位，如 gemini-4-neon-high）。
   * available 形状与家族路由消费一致：[{ref:{providerId,modelId}, label, providerLabel}]；
   * current = 服务配置 defaultModel，其次是 agy settings.json 的展示名匹配；都没有取目录首个。
   */
  async modelCatalog() {
    if (this.catalogCache && Date.now() - this.catalogCache.at < 5 * 60_000 && this.catalogCache.available.length) {
      return { available: this.catalogCache.available, current: this.catalogCache.current }
    }
    const { entries, source } = await this.#agyModels()
    const available = entries.map(([id, label]) => ({
      ref: { providerId: 'antigravity', modelId: id },
      label: label || id,
      providerLabel: 'Antigravity',
      reasoning: undefined, // 档位内嵌在 modelId（-low/-medium/-high/-xhigh），不单列
    }))
    let current = this.#currentModelFromCfg()
    if (!current) {
      const settingsLabel = readAgySettingsModel()
      const byLabel = settingsLabel ? entries.find(([, label]) => label === settingsLabel) : undefined
      const first = entries[0]
      const id = byLabel?.[0] || first?.[0]
      if (id) current = { providerId: 'antigravity', modelId: id }
    }
    this.catalogCache = { at: Date.now(), available, current, source }
    return { available, current }
  }

  /** 配置级默认模型（服务配置 defaultModel 优先；其次是 agy settings.json 的模型展示名） */
  async defaultModel() {
    const own = this.#currentModelFromCfg()
    if (own) return { provider: own.providerId, model: own.modelId, reasoningEffort: undefined }
    const { current } = await this.modelCatalog().catch(() => ({ current: undefined }))
    if (!current?.modelId) return undefined
    return { provider: 'antigravity', model: current.modelId, reasoningEffort: undefined }
  }

  /** 提供方列表（agy 单一 provider：目录模型全在 antigravity 名下） */
  async listProviders() {
    return [{ id: 'antigravity', displayName: 'Antigravity', canEdit: false }]
  }

  /** 服务级默认模型写入（引擎侧 no-op：PUT /models/default 路由直接写本服务 config.json，不动 agy 配置） */
  async setDefaultModel({ model } = {}) {
    const written = []
    if (model) written.push('model')
    return { written }
  }

  /** 已装插件清单：`agy plugin list --json`（TTL 60s；失败上抛 → 路由落插件目录兜底） */
  async listPlugins() {
    if (this.pluginsCache && Date.now() - this.pluginsCache.at < 60_000) return this.pluginsCache.value
    const { stdout } = await execFileAsync(this.agyBin, ['plugin', 'list', '--json'], { timeout: 15000, maxBuffer: 4 * 1024 * 1024 })
    let raw
    try { raw = JSON.parse(String(stdout || '[]')) } catch { raw = [] }
    const out = []
    const seen = new Set()
    for (const item of Array.isArray(raw) ? raw : []) {
      let name
      let version
      let displayName
      let sourcePath
      if (typeof item === 'string') name = item
      else if (item && typeof item === 'object') {
        name = item.name || item.title || item.id
        version = typeof item.version === 'string' ? item.version : undefined
        displayName = typeof item.displayName === 'string' ? item.displayName : undefined
        sourcePath = typeof item.path === 'string' ? item.path
          : typeof item.source_path === 'string' ? item.source_path
            : typeof item.sourcePath === 'string' ? item.sourcePath : undefined
      }
      if (!name || seen.has(name)) continue
      seen.add(name)
      out.push({ name: String(name), version, displayName, sourcePath, marketplace: 'antigravity-plugin', enabled: true })
    }
    this.pluginsCache = { at: Date.now(), value: out }
    return out
  }
}

/**
 * agy 模型静态回落目录（agy 1.6.4 `agy models` 实测快照；登录态异常 / 超时兜底，
 * 保证 GET /models 恒可用。live 成功时以实时输出为准）。
 */
export const AGY_STATIC_MODELS = [
  ['gemini-4-neon-low', 'Gemini Neon (Low)'],
  ['gemini-4-neon-medium', 'Gemini Neon (Medium)'],
  ['gemini-4-neon-high', 'Gemini Neon (High)'],
  ['gemini-4-neon-xhigh', 'Gemini Neon (XHigh)'],
  ['gemini-4-carbon-low', 'Gemini Carbon (Low)'],
  ['gemini-4-carbon-medium', 'Gemini Carbon (Medium)'],
  ['gemini-4-carbon-high', 'Gemini Carbon (High)'],
  ['gemini-4-hydrogen-low', 'Gemini Hydrogen (Low)'],
  ['gemini-4-hydrogen-medium', 'Gemini Hydrogen (Medium)'],
  ['gemini-4-hydrogen-high', 'Gemini Hydrogen (High)'],
  ['gemini-4-hydrogen-xhigh', 'Gemini Hydrogen (XHigh)'],
  ['gemini-helium-low', 'Gemini Helium (Low)'],
  ['gemini-helium-medium', 'Gemini Helium (Medium)'],
  ['gemini-helium-high', 'Gemini Helium (High)'],
  ['gemini-helium-xhigh', 'Gemini Helium (XHigh)'],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)'],
  ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)'],
  ['claude-opus-5-5-low', 'Claude Opus 5.5 (Low)'],
  ['claude-opus-5-5-medium', 'Claude Opus 5.5 (Medium)'],
  ['claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
  ['claude-sonnet-5-5-low', 'Claude Sonnet 5.5 (Low)'],
  ['claude-sonnet-5-5-medium', 'Claude Sonnet 5.5 (Medium)'],
  ['claude-sonnet-5-5-high', 'Claude Sonnet 5.5 (High)'],
]

export { PLAN_MODE, EDIT_MODE, AUTO_MODE }
