// engine.mjs — PiRpcEngine：把多个 `pi --mode rpc` 子进程封装成可远程调用的会话引擎。
//
// PI 的 RPC 进程启动时绑定 cwd、一个进程只跑一个活动会话，所以这里：
//   HTTP 会话 (sess_xxx) ── 1:1 ── pi --mode rpc 子进程
//   · 创建会话 = spawn（cwd 由 spawn 选项给定，会话默认持久化到 ~/.pi/agent/sessions/）
//   · 恢复会话 = spawn --session <sessionFile>（pi 磁盘会话为事实源）
//   · 空闲回收 = 无流式任务且超过 idleMinutes 自动退出子进程（磁盘会话保留，可用时复活）
//   · pi 子进程事件被折叠成 dsh/zcode-web-service 形状的事件流（ring + SSE 广播）
//
// 事件形状（对齐 dsh-web-service）：
//   turn.started            { input }
//   model.streaming         { kind: 'text_delta'|'reasoning_delta'|'tool_call', delta?, toolCallId?, toolName?, input? }
//   tool.updated            { kind: 'result', toolCallId, result:{success,content}, duration }
//   turn.completed          { usage, response, resultType, durationMs }
//   error                   { message }
//
// PI 原始 JSONL 协议见 pi 文档 rpc.md / rpc-commands.md / json.md。

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** 权限模式 → 工具白名单（undefined = PI 默认全工具集 read,bash,edit,write） */
const TOOL_MODES = {
  'yolo': undefined,
  'build': undefined,
  'edit': undefined,
  'auto': undefined,
  'ask': undefined,
  'danger-full-access': undefined, // dsh 别名
  'full-access': undefined,
  'full': undefined,
  'workspace-write': undefined,    // dsh 别名（pi 无审批层，等同全工具）
  'read-only': ['read', 'grep', 'find', 'ls'],
  'plan': null, // plan 在 pi 无叠加模式；通过 sdk /prompt? 不可行 → 由路由层拒绝
}

export const MODES = new Set(Object.keys(TOOL_MODES))

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : 0 }

/** pi 工具结果提炼文本：result.content[].text（数组）> result.output > 原样 stringify */
function toolResultToText(result) {
  if (result == null) return ''
  if (typeof result === 'string') return result
  if (typeof result === 'object') {
    if (typeof result.content === 'string') return result.content
    if (Array.isArray(result.content)) {
      const text = result.content.map(c => (c?.type === 'text' && typeof c.text === 'string' ? c.text : null)).filter(Boolean).join('\n')
      if (text) return text
      return JSON.stringify(result)
    }
    if (typeof result.output === 'string') return result.output
    if (result.output != null && typeof result.output === 'object') {
      const text = Array.isArray(result.output)
        ? result.output.map(c => (c?.type === 'text' && typeof c.text === 'string' ? c.text : null)).filter(Boolean).join('\n')
        : null
      if (text) return text
      return JSON.stringify(result.output)
    }
    return JSON.stringify(result)
  }
  return String(result)
}

/** 文本片段集合（PI content 部分 → {text, thinking} 累积器） */
function contentToText(content) {
  if (typeof content === 'string') return { text: content, thinking: '' }
  const out = { text: '', thinking: '' }
  if (Array.isArray(content)) {
    for (const c of content) {
      if (!c || typeof c !== 'object') continue
      if (c.type === 'text' && typeof c.text === 'string') out.text += c.text
      else if (c.type === 'thinking' && typeof c.thinking === 'string') out.thinking += c.thinking
    }
  }
  return out
}

/** 获取 pi CLI 绝对路径（spawn 不受 shell PATH 限制时用）。
 * 配置显式给出 piCli 时直接采用（与 zcode/claude/codex 同语义：配置什么用什么，
 * 路径无效就 spawn 失败并如实报错，不做静默回退——否则坏配置无法排查、测试无法隔离）。 */
export function resolvePiCli(cfg = {}) {
  if (cfg?.piCli) return cfg.piCli
  // PATH 探测
  const dirs = String(process.env.PATH || '').split(':')
  for (const d of dirs) {
    const cand = path.join(d, 'pi')
    try { fs.accessSync(cand, fs.constants.X_OK); return cand } catch { /* next */ }
  }
  return 'pi'
}

export class PiRpcEngine extends EventEmitter {
  /** @param cfg 服务配置（piCli/dataDir/defaultModel/defaultMode/...） */
  constructor(cfg) {
    super()
    this.cfg = cfg
    this.dataDir = cfg.dataDir
    this.sessionsFile = path.join(this.dataDir, 'sessions.json')
    this.piCli = resolvePiCli(cfg)
    /** HTTP 会话 id → PiSession */
    this.sessions = new Map()
    /** PI 磁盘会话 id / 文件路径 → HTTP 会话 id（恢复别名） */
    this.aliases = new Map()
    /** 所有登记会话的持久元数据（磁盘索引） */
    this.registry = new Map() // httpId → {id, cwd, title, createdAt, provider, model, thinking, tools}
    this.#loadRegistry()
    this.idleMs = (Number(cfg.idleMinutes) > 0 ? Number(cfg.idleMinutes) : 30) * 60_000
    this.reaper = setInterval(() => this.#reapIdle(), 60_000)
    this.reaper.unref?.()
  }

  // ---------------------------------------------------------------- registry

  #loadRegistry() {
    try {
      const obj = JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8'))
      if (obj && typeof obj === 'object') {
        for (const [id, meta] of Object.entries(obj.sessions || {})) {
          if (meta && meta.id === id) this.registry.set(id, meta)
          if (meta?.piSessionId) this.aliases.set(meta.piSessionId, id)
          if (meta?.piSessionFile) this.aliases.set(meta.piSessionFile, id)
        }
      }
    } catch { /* 首次为空 */ }
  }

  saveRegistry() {
    const sessions = {}
    for (const [id, meta] of this.registry) sessions[id] = meta
    mkdirp(this.dataDir)
    fs.writeFileSync(this.sessionsFile, JSON.stringify({ version: 1, sessions }, null, 2))
  }

  // ---------------------------------------------------------------- 模型目录

  /** 模型目录：优先用任一活跃会话的 get_available_models，否则拉起临时目录进程（5min 缓存）。
   * 同时从目录会话的 get_state 抓取「当前默认选择」（provider/id/thinkingLevel），
   * 供 /models/default 与 /model-config/inspect 投影（模型 id 本身可含斜杠，如实透传）。 */
  async modelCatalog() {
    if (this._catalogAt && this._catalog && Date.now() - this._catalogAt < 5 * 60_000) return this._catalog
    let models
    let current
    for (const ses of this.sessions.values()) {
      try {
        const data = await ses.request('get_available_models', {}, 20_000)
        models = data.models || []
        current = this.#currentModelOf(ses)
        break
      } catch { /* 试下一个 */ }
    }
    if (!models) {
      const tmp = new PiSession(this, { httpId: `catalog_${randomUUID().slice(0, 8)}`, workDir: path.resolve(this.cfg.defaultWorkspace || this.dataDir || os.homedir()) })
      try {
        await tmp.spawn(['--mode', 'rpc', '--no-session'])
        const data = await tmp.request('get_available_models', {}, 30_000)
        models = data.models || []
        current = this.#currentModelOf(tmp)
      } finally {
        try { tmp.kill() } catch { /* ignore */ }
      }
    }
    this._catalog = { models, default: current }
    this._catalogAt = Date.now()
    return this._catalog
  }

  /** 会话状态里的当前模型选择 → 目录视角的 {provider, id, thinkingLevel}（无模型时 undefined） */
  #currentModelOf(ses) {
    const m = ses?.state?.model
    if (!m || !m.id) return undefined
    return {
      provider: m.provider || String(m.id).split('/')[0],
      id: m.id,
      ...(ses.state.thinkingLevel ? { thinkingLevel: ses.state.thinkingLevel } : {}),
    }
  }


  /** 创建新会话（spawn 新的 pi RPC 进程） */
  async createSession({ cwd, title, provider, model, reasoningEffort, permission, mode, tools, sessionId } = {}) {
    const httpId = sessionId && isValidHttpId(sessionId) ? sessionId : `sess_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    return this.startSession({
      httpId, cwd, title, provider, model, thinking: reasoningEffort, requestedMode: permission || mode, tools,
    })
  }

  /**
   * 恢复/复活会话：按 HTTP id、PI 磁盘会话 id、文件路径或服务注册表 sessionId 查找；
   * 活跃进程直接返回，不活跃则 spawn --session 恢复（pi 磁盘会话为事实源）。
   * 未知 pi-only 会话（服务未登记）通过磁盘扫描兑底，恢复后自动登记。
   */
  async resumeSession({ sessionId } = {}) {
    if (!sessionId) throw new Error('sessionId required')
    // httpId 解析优先级：活跃 → 别名（pi 磁盘 id/文件） → 注册表直命中（本服务 HTTP id） → 磁盘兑底
    let httpId = this.sessions.has(sessionId) ? sessionId : this.aliases.get(sessionId)
    if (!httpId && this.registry.has(sessionId)) httpId = sessionId
    const existing = httpId ? this.sessions.get(httpId) : undefined
    if (existing) return existing
    if (httpId) {
      const meta = this.registry.get(httpId)
      if (!meta) throw new Error(`session '${sessionId}' has no registry entry`)
      return this.startSession({
        httpId,
        cwd: meta.cwd,
        title: meta.title,
        provider: meta.provider,
        model: meta.model,
        thinking: meta.thinking,
        requestedMode: meta.requestedMode,
        resumeFile: meta.piSessionFile,
      })
    }
    // 磁盘兑底：服务未登记的 pi-only 会话（长期历史、别的工作会话）也能恢复并登记
    const cand = this.#findPiSession(String(sessionId))
    if (!cand) {
      throw new Error(`session '${sessionId}' not found (unknown id; no matching pi session file on disk)`)
    }
    const httpId2 = `sess_${randomUUID().replace(/-/g, '').slice(0, 20)}`
    const ses = await this.startSession({
      httpId: httpId2,
      cwd: cand.cwd || this.cfg.defaultWorkspace || os.homedir(),
      title: cand.title || undefined,
      resumeFile: cand.file,
    })
    if (ses.state?.sessionId) this.aliases.set(ses.state.sessionId, httpId2)
    if (ses.state?.sessionFile) this.aliases.set(ses.state.sessionFile, httpId2)
    return ses
  }

  /** 按会话 id/文件路径在 pi 磁盘会话目录中查找 { file, cwd, title } */
  #findPiSession(q) {
    if (q.startsWith('/') && fs.existsSync(q) && fs.statSync(q).isFile() && q.endsWith('.jsonl')) {
      return { file: q, cwd: undefined, title: undefined }
    }
    for (const d of this.#diskSessionDirs()) {
      for (const f of listSessionFiles(d)) {
        const head = f.header || {}
        if (head.id === q || (q.length >= 8 && path.basename(f.path).includes(q))) {
          return { file: f.path, cwd: head.cwd, title: f.title || undefined }
        }
      }
    }
    return null
  }

  async startSession({ httpId, cwd, title, provider, model, thinking, requestedMode, tools, resumeFile, noSession, appendPrompt } = {}) {
    const workDir = path.resolve(String(cwd || this.cfg.defaultWorkspace || os.homedir()))
    if (!fs.existsSync(workDir)) throw new SessionError(`cwd does not exist: ${workDir}`, 'BAD_WORKSPACE')
    const ses = new PiSession(this, { httpId, workDir })
    const args = ['--mode', 'rpc']
    if (noSession) args.push('--no-session')
    else if (resumeFile) args.push('--session', resumeFile)
    if (provider && model) args.push('--provider', provider, '--model', model)
    else if (model) args.push('--model', model)
    if (thinking) args.push('--thinking', thinking)
    // 会话级追加 systemPrompt（契约 3.1 调研结论）：pi 仅在进程启动时经 --append-system-prompt
    // 注入（CLI 1.5.0 --help 明示；RPC 无运行时入口）。显式传参优先，否则沿用注册表里的期望状态，
    // 使磁盘恢复/权限切换重启等一切 spawn 路径都自动带上最新追加段。
    const storedPrompt = appendPrompt !== undefined ? appendPrompt : this.registry.get(httpId)?.appendSystemPrompt
    if (storedPrompt) args.push('--append-system-prompt', String(storedPrompt))
    const toolList = resolveTools(tools, requestedMode)
    if (toolList) args.push('--tools', toolList.join(','))
    await ses.spawn(args)
    ses.effectivePermission = requestedMode || undefined
    this.sessions.set(httpId, ses)
    // 注册元数据
    const meta = this.registry.get(httpId) || { id: httpId, createdAt: Date.now() }
    meta.cwd = workDir
    meta.provider = provider || meta.provider
    meta.model = model || meta.model
    meta.thinking = thinking || meta.thinking
    meta.requestedMode = requestedMode || meta.requestedMode
    meta.piSessionFile = ses.state.sessionFile || meta.piSessionFile
    meta.piSessionId = ses.state.sessionId || meta.piSessionId
    if (storedPrompt) meta.appendSystemPrompt = String(storedPrompt)
    else delete meta.appendSystemPrompt // 显式 undefined/'' = 无追加段（不残留旧期望状态）
    if (title) meta.title = String(title)
    this.registry.set(httpId, meta)
    if (ses.state.sessionId) this.aliases.set(ses.state.sessionId, httpId)
    if (ses.state.sessionFile) this.aliases.set(ses.state.sessionFile, httpId)
    this.saveRegistry()
    if (title) ses.request('set_session_name', { name: String(title) }).catch(() => { /* 尽力而为 */ })
    // 返回会话包装本身（resumeSession/createSession 复用：待到 state 后 HTTP 层自行折叠详情）
    return ses
  }

  async closeSession(httpId) {
    const ses = this.sessions.get(httpId)
    if (ses) {
      ses.kill()
      this.sessions.delete(httpId)
    }
    this.registry.delete(httpId)
    for (const [k, v] of this.aliases) if (v === httpId) this.aliases.delete(k)
    this.saveRegistry()
    return { deleted: true, sessionId: httpId }
  }

  get(httpId) { return this.sessions.get(httpId) }

  // ---------------------------------------------------------------- 会话级 systemPrompt（契约 3.1）

  /**
   * pi 的「原生生效」能力位：CLI 1.5.0 支持 --append-system-prompt（进程启动注入，会话恢复可用），
   * 但 RPC 协议（rpc-commands.md 全量命令表）没有运行时设置/追加点 —— 因此生效手段是
   * 「把期望状态存进注册表 + 重启 pi 子进程携带该参数」。restart 保留同一 HTTP 会话 id 并
   * 从磁盘会话恢复历史，对调用方透明；下一次模型步即见新提示词。
   */
  supportsSystemPrompt = true

  /**
   * 落盘后让追加段「原生生效」：更新注册表期望状态；会话活跃时等当前轮收尾后重启进程。
   * @returns {{applied: boolean|string}} 'on-next-resume' = 会话未活跃，下次恢复时自动携带
   * @throws 会话不存在时抛错（systemPrompt 服务据此回 applied:false + reason，不谎报）
   */
  async applySystemPrompt(httpId, text) {
    const clean = typeof text === 'string' ? text : ''
    const meta = this.registry.get(httpId)
    if (!meta && !this.sessions.has(httpId)) {
      throw new Error(`session '${httpId}' not found (system prompt stored as desired state only)`)
    }
    const hadPrompt = Boolean(meta?.appendSystemPrompt)
    if (clean) meta.appendSystemPrompt = clean
    else if (meta) delete meta.appendSystemPrompt
    this.saveRegistry()
    const ses = this.sessions.get(httpId)
    if (!ses) return { applied: 'on-next-resume' }
    // 正在跑轮次：先等本轮 agent_settled 收尾，避免掐断（重启语义与权限切换一致）
    if (ses.state.isStreaming) await ses.waitSettled(600_000)
    if (!this.sessions.has(httpId)) return { applied: 'on-next-resume' }
    // 无变更（既无旧追加段又传空串）→ 无需重启
    if (!hadPrompt && !clean) return { applied: true }
    await this.#restartForSystemPrompt(ses)
    return { applied: true }
  }

  /** DELETE /sessions/:id 的清理钩子：注册表项随 closeSession 一并删除，无需额外动作 */
  async clearSystemPrompt(httpId) {
    const meta = this.registry.get(httpId)
    if (meta) delete meta.appendSystemPrompt
    return { cleared: true }
  }

  /** 重启 pi 子进程（abort→kill→startSession 从磁盘会话恢复），携带注册表里的追加段期望状态 */
  async #restartForSystemPrompt(ses) {
    const httpId = ses.httpId
    const meta = this.registry.get(httpId) || {}
    try { await ses.request('abort', {}, 10_000) } catch { /* 尽力而为 */ }
    this.sessions.delete(httpId)
    try { ses.kill() } catch { /* ignore */ }
    await this.startSession({
      httpId, cwd: meta.cwd, title: meta.title, provider: meta.provider, model: meta.model,
      thinking: meta.thinking, requestedMode: meta.requestedMode,
      resumeFile: meta.piSessionFile || ses.state?.sessionFile,
      appendPrompt: meta.appendSystemPrompt,
    })
  }

  require(httpId) {
    const ses = this.sessions.get(httpId) || this.sessions.get(this.aliases.get(httpId)) || this.sessions.get(this.registry.has(httpId) ? httpId : undefined)
    if (!ses) throw new SessionError(`session '${httpId}' not active`, 'SESSION_NOT_ACTIVE')
    return ses
  }

  /** 会话是否活跃（子进程在） */
  isActive(httpId) { return this.sessions.has(httpId) }

  /** 停机：停掉空闲回收器与所有子进程（launchd 退役/重启用） */
  async shutdown() {
    clearInterval(this.reaper)
    const kills = []
    for (const [id, ses] of this.sessions) {
      kills.push(ses.kill().catch?.(() => {}) || Promise.resolve())
    }
    await Promise.allSettled(kills)
    this.sessions.clear()
    this.saveRegistry()
  }

  effectiveMode(httpId) {
    const meta = this.registry.get(httpId)
    return meta?.requestedMode || undefined
  }

  sessionCwd(httpId) {
    return this.registry.get(httpId)?.cwd || undefined
  }

  effectivePermission(httpId) {
    const ses = this.sessions.get(httpId)
    if (!ses) return undefined
    return ses.effectivePermission
  }

  // ---------------------------------------------------------------- 会话列表（活跃 + PI 磁盘扫描）

  /** 会话元信息（HTTP id 优先；scope: 'active'|'disk'） */
  #metaOf(httpId, piMeta = {}) {
    const reg = this.registry.get(httpId) || {}
    return {
      sessionId: httpId,
      piSessionId: reg.piSessionId || piMeta.piSessionId,
      cwd: reg.cwd || piMeta.cwd,
      title: reg.title || piMeta.title || undefined,
      createdAt: reg.createdAt || piMeta.createdAt,
      updatedAt: reg.updatedAt || piMeta.updatedAt,
      provider: reg.provider,
      model: reg.model || piMeta.model,
      status: piMeta.status,
      scope: piMeta.scope === 'disk' ? 'disk' : 'active',
    }
  }

  async listSessions({ limit, includeArchived, includePiOnly = false } = {}) {
    const out = []
    const seenPiFiles = new Set()
    // 1) 活跃会话
    for (const [httpId, ses] of this.sessions) {
      const meta = this.registry.get(httpId) || {}
      const state = ses.state || {}
      const title = meta.title || (ses.firstUserText ? ses.firstUserText.slice(0, 80) : undefined)
      out.push({
        sessionId: httpId,
        title: title || 'Untitled Session',
        createdAt: meta.createdAt || Date.now(),
        updatedAt: this.#touchTimeOf(ses),
        workspace: { workspacePath: ses.workDir },
        status: state.isStreaming ? 'running' : 'idle',
        mode: meta.requestedMode || undefined,
        piSessionId: state.sessionId,
      })
      if (state.sessionFile) seenPiFiles.add(path.resolve(state.sessionFile))
    }
    // 2) 磁盘上登记过但未活跃的会话
    for (const [httpId, meta] of this.registry) {
      if (this.sessions.has(httpId)) continue
      const file = meta.piSessionFile
      const stat = file ? statTime(file) : undefined
      if (!stat) continue
      seenPiFiles.add(path.resolve(file))
      out.push({
        sessionId: httpId,
        title: meta.title || 'Untitled Session',
        createdAt: meta.createdAt || stat.birthtimeMs,
        updatedAt: stat.mtimeMs,
        workspace: { workspacePath: meta.cwd },
        status: 'idle',
        mode: meta.requestedMode || undefined,
        piSessionId: meta.piSessionId,
      })
    }
    // 3) PI 自建会话（非本服务管理，可选展示）扫描 ~/.pi/agent/sessions
    if (includeArchived !== false && includePiOnly) {
      for (const d of this.#diskSessionDirs()) {
        for (const f of listSessionFiles(d)) {
          if (seenPiFiles.has(path.resolve(f.path))) continue
          const head = f.header
          if (!head) continue
          out.push({
            piOnly: true,
            sessionId: head.id,
            title: (f.title && String(f.title).slice(0, 80)) || 'Untitled Session',
            createdAt: head.timestamp ? Date.parse(head.timestamp) : f.mtimeMs,
            updatedAt: f.mtimeMs,
            workspace: { workspacePath: head.cwd },
            status: 'idle',
            sessionFile: f.path,
          })
        }
      }
    }
    out.sort((a, b) => num(b.updatedAt) - num(a.updatedAt))
    if (limit && Number.isFinite(limit) && limit > 0) return out.slice(0, limit)
    return out
  }

  #diskSessionDirs() {
    const dirs = []
    const configured = this.cfg.sessionDir || process.env.PI_CODING_AGENT_SESSION_DIR
    if (configured) return [path.resolve(configured)]
    const base = process.env.PI_HOME || path.join(os.homedir(), '.pi', 'agent')
    const roots = path.join(base, 'sessions')
    try {
      for (const name of fs.readdirSync(roots)) {
        const p = path.join(roots, name)
        try { if (fs.statSync(p).isDirectory()) dirs.push(p) } catch { /* skip */ }
      }
    } catch { /* 无 sessions 目录 */ }
    return dirs
  }

  #touchTimeOf(ses) {
    const reg = this.registry.get(ses.httpId) || {}
    const file = ses.state.sessionFile || reg.piSessionFile
    const stat = file ? statTime(file) : undefined
    return Math.max(num(ses.lastActivityAt), num(reg.updatedAt), num(stat?.mtimeMs)) || Date.now()
  }

  // ---------------------------------------------------------------- 空闲回收

  #reapIdle() {
    const now = Date.now()
    for (const [httpId, ses] of this.sessions) {
      const busy = ses.state?.isStreaming || ses.pending.size > 0 || ses.subs.size > 0 || ses.questions.size > 0
      if (!busy && now - num(ses.lastActivityAt) > this.idleMs) {
        try { ses.kill() } catch { /* ignore */ }
        this.sessions.delete(httpId)
        this.emit('session-reaped', httpId)
      }
    }
  }

  dispose() {
    clearInterval(this.reaper)
    for (const ses of this.sessions.values()) { try { ses.kill() } catch { /* ignore */ } }
    this.sessions.clear()
  }
}

export class SessionError extends Error {
  constructor(message, code) { super(message); this.code = code || 'INTERNAL_ERROR' }
}

function isValidHttpId(id) {
  return typeof id === 'string' && /^sess_[A-Za-z0-9._-]{3,80}$/.test(id)
}

function mkdirp(dir) { try { fs.mkdirSync(dir, { recursive: true }) } catch { /* ignore */ } }

function statTime(file) {
  try {
    const st = fs.statSync(file)
    return { mtimeMs: st.mtimeMs, birthtimeMs: st.birthtimeMs }
  } catch { return undefined }
}

function listSessionFiles(dir) {
  const out = []
  let names
  try { names = fs.readdirSync(dir) } catch { return out }
  for (const name of names) {
    if (!name.endsWith('.jsonl')) continue
    const p = path.join(dir, name)
    let st
    try { st = fs.statSync(p) } catch { continue }
    if (!st.isFile()) continue
    // 读文件头：session header 行 + 之后的 user 消息作标题候选（最多扫 80 行，避免大文件开销）
    let header, title
    try {
      const fd = fs.openSync(p, 'r')
      const buf = Buffer.alloc(256 * 1024)
      const bytes = fs.readSync(fd, buf, 0, buf.length, 0)
      fs.closeSync(fd)
      const text = buf.toString('utf8', 0, bytes)
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        if (!header) {
          try {
            const j = JSON.parse(line)
            if (j.type === 'session' && j.id) header = { id: j.id, cwd: j.cwd, timestamp: j.timestamp }
            else if (j.type === 'message' && j.message?.role === 'user') title = firstText(j.message.content)
          } catch { /* 跳过断行 */ }
          continue
        }
        try {
          const j = JSON.parse(line)
          if (j.type === 'message' && j.message?.role === 'user') { title = firstText(j.message.content); break }
        } catch { break /* 截断行 */ }
      }
    } catch { continue }
    out.push({ path: p, mtimeMs: st.mtimeMs, header, title })
  }
  return out
}

function firstText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter(c => c?.type === 'text').map(c => c.text).join(' ')
  return ''
}

/** 权限模式 → --tools 白名单（undefined 用默认，null 不给） */
function resolveTools(tools, requestedMode) {
  if (Array.isArray(tools) && tools.length) return tools
  const mode = TOOL_MODES[requestedMode]
  return mode === undefined ? undefined : mode
}

// =====================================================================================
// PiSession — 一个 pi --mode rpc 子进程的包装：JSONL 请求/响应、事件折叠、SSE 订阅、提问桥
// =====================================================================================

const RING_CAP = 5000

export class PiSession {
  constructor(engine, { httpId, workDir }) {
    this.engine = engine
    this.httpId = httpId
    this.workDir = workDir
    this.child = null
    this.state = { isStreaming: false }
    this.pending = new Map()   // rpc id → { resolve, reject, timer }
    this.reqSeq = 0
    this.ring = []
    this.ringSeq = 0
    this.subs = new Set()      // 广播订阅者 ({sessionId,seq,type,payload,timestamp})
    this.questions = new Map() // extension_ui id → { batchId, method, title, options?, ... createdAt }
    this.turnWaiters = []      // { resolve } — 等下一个 agent_settled
    this.lastActivityAt = Date.now()
    this.firstUserText = undefined
    this.textAccum = { text: '', thinking: '' }  // 当前轮文本累积
    this.toolCalls = []
    this.turnStartedAt = undefined
    this.lastUsage = undefined
    this.effectivePermission = undefined
    this.closed = false
    this.exitCode = undefined
  }

  spawn(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.engine.piCli, args, { cwd: this.workDir, stdio: ['pipe', 'pipe', 'pipe'] })
      this.child = child
      let booted = false
      // pi rpc 启动时不主动输出（boot banner 无），必须先发请求才能收到响应。
      // 因此 boot 确认 = get_state 响应存活；失败/超时由 failTimer 兴底。
      const failTimer = setTimeout(() => {
        if (!booted) reject(new Error('pi rpc boot timeout (30s)'))
      }, 30_000)
      child.stdout.setEncoding('utf8')
      let outBuf = ''
      child.stdout.on('data', chunk => {
        outBuf += chunk
        let idx
        while ((idx = outBuf.indexOf('\n')) >= 0) {
          const line = outBuf.slice(0, idx)
          outBuf = outBuf.slice(idx + 1)
          this.#handleLine(line)
        }
        // 不完整行不入解析 —— 下一块数据到齐后按完整行处理（避免跨块边界把同一条 JSON 处理两次）
      })
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', d => { if (String(d).trim()) this.lastStderr = String(d).slice(0, 2000) })
      child.on('exit', (code, signal) => {
        this.exitCode = code
        this.closed = true
        clearTimeout(failTimer)
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new SessionError(`pi rpc process exited (${code ?? signal})`, 'ENGINE_EXITED')) }
        this.pending.clear()
        for (const w of this.turnWaiters) w.resolve(this.#turnResult('interrupted'))
        this.turnWaiters = []
        this.state.isStreaming = false
        if (!booted) reject(new Error(`pi rpc process exited at startup (${code ?? signal}): ${this.lastStderr || 'no stderr'}`))
      })
      child.on('error', err => { clearTimeout(failTimer); reject(err) })
      child.stdin.on('error', (err) => { if (!booted) reject(err) })

      // 主动发 get_state 作 boot 探针：首个 response 到达即宣布启动
      ;(async () => {
        try {
          await this.request('get_state', {}, 25_000)
          booted = true
          clearTimeout(failTimer)
          this.#refreshState().then(resolve, reject)
        } catch (err) {
          if (!booted) { clearTimeout(failTimer); try { this.child?.kill('SIGKILL') } catch { /* gone */ }; reject(err) }
        }
      })()
    })
  }

  kill() {
    this.closed = true
    try { this.child?.kill('SIGTERM') } catch { /* ignore */ }
    setTimeout(() => { try { if (this.exitCode === undefined) this.child?.kill('SIGKILL') } catch { /* ignore */ } }, 3000).unref?.()
  }

  #handleLine(line) {
    const t = line && line.trim()
    if (!t) return
    let msg
    try { msg = JSON.parse(t) } catch {
      // PI 严格 JSONL；保护性忽略坏行
      return
    }
    this.lastActivityAt = Date.now()
    if (msg.type === 'response') {
      const p = this.pending.get(msg.id)
      if (p) {
        this.pending.delete(msg.id)
        clearTimeout(p.timer)
        if (msg.success) p.resolve(msg.data)
        else p.reject(new SessionError(msg.error || 'rpc command failed', msg.code || 'RPC_ERROR'))
      }
      return
    }
    if (msg.type === 'extension_ui_request') return this.#handleUiRequest(msg)
    // 其余：会话事件
    this.#ingest(msg)
  }

  #handleUiRequest(msg) {
    const dialogMethods = new Set(['select', 'confirm', 'input', 'editor'])
    const fire = { notify: 'notification', setStatus: 'status', setWidget: 'widget', setTitle: 'title', set_editor_text: 'editor_text' }
    if (dialogMethods.has(msg.method)) {
      const batchId = `q_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const q = {
        batchId,
        requestId: msg.id,
        method: msg.method,
        title: msg.title,
        message: msg.message,
        options: msg.options,
        prefill: msg.prefill,
        placeholder: msg.placeholder,
        timeout: msg.timeout,
        createdAt: Date.now(),
        status: 'pending',
      }
      this.questions.set(msg.id, q)
      this.#record({ type: 'question.requested', payload: { batchId, method: msg.method, title: msg.title, options: msg.options } })
      if (msg.timeout) {
        setTimeout(() => {
          if (this.questions.has(msg.id)) { this.questions.delete(msg.id); this.#record({ type: 'question.timeout', payload: { batchId } }) }
        }, num(msg.timeout) + 1000).unref?.()
      }
    } else if (fire[msg.method]) {
      this.#record({
        type: 'ui.note',
        payload: { kind: fire[msg.method], message: msg.message, notifyType: msg.notifyType, statusText: msg.statusText, widgetLines: msg.widgetLines, title: msg.title, text: msg.text },
      })
    } else {
      this.#record({ type: 'ui.note', payload: { kind: msg.method, raw: msg } })
    }
  }


  /** 停滞看门狗：无事件 D 秒 → 先 best-effort abort 当前轮，再给 15s 等待 aborted 收尾；
   *  仍无事件则强杀子进程（exit handler 统一 resolve turnWaiters）。
   *  注意：事件每次到达都会经 #record 重置 deadline —— 长文本持续输出/长工具轮不会被掐断。 */
  #armStallTimer(waiter) {
    clearTimeout(waiter.stallTimer)
    waiter.stallTimer = setTimeout(() => {
      if (waiter.done) return
      waiter.stalled = true
      waiter.stallTimer = undefined
      try {
        this.request('abort', {}, 10_000).catch(() => { try { this.kill() } catch { /* ignore */ } })
      } catch { try { this.kill() } catch { /* ignore */ } }
      setTimeout(() => {
        if (!waiter.done) try { this.kill() } catch { /* ignore */ }
      }, 15_000).unref?.()
    }, waiter.stallGap)
  }
  /** 提问答复：把 extension_ui_response 写回 pi stdin */
  answerUiRequest(uiId, body) {
    const q = this.questions.get(uiId)
    if (!q) return { ok: false, error: 'question not found or already answered', code: 'NOT_FOUND' }
    this.questions.delete(uiId)
    const isConfirm = q.method === 'confirm'
    let value, confirmed, cancelled
    if (body && body.action && typeof body.action === 'string') {
      // dsh shape: {action: "allow"|"reject"|...}
      const allow = !/^(reject|deny|block|no|cancel)$/i.test(body.action)
      if (isConfirm) confirmed = allow
      else if (q.method === 'select') value = allow ? (Array.isArray(q.options) ? q.options[0] : 'Allow') : undefined
      else value = allow ? String(body.text ?? '') : undefined
      cancelled = !allow
    } else if (body && Array.isArray(body.answers) && body.answers.length) {
      // dsh shape: {answers:[{id, selected[], custom?}]}
      const a = body.answers[0]
      const sel = Array.isArray(a.selected) ? a.selected.filter(x => typeof x === 'string') : []
      if (isConfirm) confirmed = !/^(reject|deny|block|no)$/i.test(sel[0] || '')
      else if (q.method === 'select') value = sel[0]
      else value = a.custom ?? sel.join(' ')
      cancelled = sel.length === 0 && a.custom === undefined
    } else {
      return { ok: false, error: '需要 {action,...} 或 {answers:[{id,selected[],custom?}]} 形状的答复', code: 'BAD_REQUEST' }
    }
    // 组装 pi 期望的响应（只有一个挂起项 → 单选/文本/确认）
    const resp = { type: 'extension_ui_response', id: uiId }
    if (isConfirm) resp.confirmed = confirmed === true
    else if (cancelled) resp.cancelled = true
    else resp.value = value ?? ''
    try {
      this.child.stdin.write(JSON.stringify(resp) + '\n')
    } catch (err) {
      return { ok: false, error: `write to pi stdin failed: ${err.message}`, code: 'BROKEN_PIPE' }
    }
    q.status = 'answered'
    this.#record({ type: 'question.answered', payload: { batchId: q.batchId, method: q.method, cancelled } })
    return { ok: true, answered: 1 }
  }

  listQuestions() {
    const now = Date.now()
    const out = []
    for (const q of this.questions.values()) {
      out.push(q)
      if (q.timeout && now - q.createdAt > num(q.timeout) + 5000) this.questions.delete(q.requestId)
    }
    return [out].filter(b => b.length)
  }

  // ---------------------------------------------------------------- RPC 请求

  request(command, params = {}, timeoutMs = 300_000) {
    if (this.closed || !this.child) return Promise.reject(new SessionError(`session '${this.httpId}' not active`, 'SESSION_NOT_ACTIVE'))
    const id = `req-${++this.reqSeq}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new SessionError(`rpc command '${command}' timed out after ${timeoutMs}ms`, 'RPC_TIMEOUT'))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.child.stdin.write(JSON.stringify({ id, type: command, ...params }) + '\n')
      } catch (err) {
        this.pending.delete(id)
        clearTimeout(timer)
        reject(new SessionError(`write to pi stdin failed: ${err.message}`, 'BROKEN_PIPE'))
      }
    })
  }

  async #refreshState() {
    try {
      const st = await this.request('get_state', {}, 20_000)
      Object.assign(this.state, st, { isStreaming: !!st.isStreaming })
    } catch { /* 保持默认 */ }
  }

  // ---------------------------------------------------------------- 事件折叠（PI 原始 → dsh 形状）

  #ingest(ev) {
    const t = ev.type
    if (!t) return
    // 更新状态信息
    if (t === 'message_update') this.#onMessageUpdate(ev)
    else if (t === 'message_start' && ev.message?.role === 'user') {
      const txt = firstText(ev.message.content)
      if (txt && this.firstUserText === undefined) this.firstUserText = txt.slice(0, 200)
    } else if (t === 'message_end') {
      if (ev.message?.role === 'user') {
        const txt = firstText(ev.message.content)
        if (txt && this.firstUserText === undefined) this.firstUserText = txt.slice(0, 200)
      }
      // 错误在 pi 侧经 assistant message 终态携带（stopReason=error）——折叠为 error 事件供 SSE
      if (ev.message?.role === 'assistant' && ev.message?.stopReason === 'error') {
        this.#record({ type: 'error', payload: { message: ev.message.errorMessage || ev.message.details || 'Execution error' } })
      }
    } else if (t === 'turn_start') {
      this.turnStartedAt = Date.now()
      this.textAccum = { text: '', thinking: '' }
      this.toolCalls = []
      this.#record({ type: 'turn.started', payload: {} })
    } else if (t === 'turn_end') {
      const { text, thinking } = contentToText(ev.message?.content)
      this.textAccum.text = text || this.textAccum.text
      this.textAccum.thinking = thinking || this.textAccum.thinking
      const usage = this.#mapUsage(ev.message?.usage)
      if (usage) this.lastUsage = usage
      // ⚠️ pi 在每个 assistant 轮（含工具中间轮）结束时都发 turn_end，后续还会继续跑工具。
      //    绝不能在 turn_end 就发 turn.completed（resultType:'completed'）——
      //    否则远端平台会把仍在执行工轮的会话提前标记成已结束。
      //    真正的 run 结束由 agent_settled 统一折叠一次（见下）。
    } else if (t === 'agent_start') {
      this.state.isStreaming = true
      this.turnStartedAt = undefined
      this.textAccum = { text: '', thinking: '' }
      this.toolCalls = []
      this.lastUsage = undefined
    } else if (t === 'agent_settled') {
      if (this.state.isStreaming || ev.aborted) {
        const resultType = ev.aborted ? 'aborted' : 'completed'
        // 全 run 唯一一次 turn.completed：聚合全部轮次的 text/usage（中间轮不发）
        this.#record({
          type: 'turn.completed',
          payload: {
            usage: this.lastUsage,
            response: this.textAccum.text || undefined,
            reasoning: this.textAccum.thinking || undefined,
            resultType,
            durationMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
          },
        })
        this.state.isStreaming = false
        const result = this.#turnResult(resultType)
        const waiters = this.turnWaiters
        this.turnWaiters = []
        for (const w of waiters) w.resolve(result)
      }
    } else if (t === 'auto_compaction_end' || t === 'compaction_end') {
      // 压缩完成提示（如有）
    } else if (t === 'file_change') {
      // 透传文件变更（对齐 dsh fs 监听语义最小面）
      this.#record({ type: 'file.change', payload: { changeType: ev.changeType, files: ev.filePaths } })
    }
    // 工具执行进度：tool_execution_start/end
    if (t === 'tool_execution_start' && ev.toolCallId) {
      this.#record({ type: 'tool.started', payload: { toolCallId: ev.toolCallId, toolName: ev.toolName, args: ev.args } })
    } else if (t === 'tool_execution_end' && ev.toolCallId) {
      const isError = ev.result?.isError === true || ev.isError === true || ev.success === false
      this.#record({
        type: 'tool.updated',
        payload: { kind: 'result', toolCallId: ev.toolCallId, toolName: ev.toolName, result: { success: !isError, content: toolResultToText(ev.result) } },
      })
    } else if (t === 'tool_execution_update' && ev.toolCallId) {
      this.#record({
        type: 'tool.updated',
        payload: { kind: 'result', toolCallId: ev.toolCallId, toolName: ev.toolName, result: { success: true, content: toolResultToText(ev.partial), partial: true } },
      })
    }
  }

  #onMessageUpdate(ev) {
    if (ev.usage) {
      const usage = this.#mapUsage(ev.usage)
      if (usage) this.lastUsage = usage
    }
    const part = ev.assistantMessageEvent
    if (!part) return
    if (part.type === 'text_delta' && part.delta) {
      this.textAccum.text += part.delta
      this.#record({ type: 'model.streaming', payload: { kind: 'text_delta', delta: part.delta } })
    } else if (part.type === 'thinking_delta' && part.delta) {
      this.textAccum.thinking += part.delta
      this.#record({ type: 'model.streaming', payload: { kind: 'reasoning_delta', delta: part.delta } })
    } else if (part.type === 'toolcall_end' && part.toolCall) {
      // pi 的 toolcall_start 只带 contentIndex（参数尚未完整），toolcall_end 才携带完整 ToolCall ——
      // 折叠为 model.streaming kind=tool_call（每个调用恰一次，dsh/zcode 语义）
      const tc = part.toolCall
      this.toolCalls.push(tc)
      this.#record({
        type: 'model.streaming',
        payload: { kind: 'tool_call', toolCallId: tc.id || tc.toolCallId, toolName: tc.name || tc.toolName, input: tc.arguments ?? tc.input ?? {} },
      })
    }
  }

  #mapUsage(usage) {
    if (!usage || typeof usage !== 'object') return undefined
    const input = num(usage.input)
    const cacheRead = num(usage.cacheRead)
    const cacheWrite = num(usage.cacheWrite)
    const output = num(usage.output)
    const total = num(usage.totalTokens) || (input + output)
    return {
      inputTokens: input || (num(usage.inputTokens)),
      cacheReadTokens: cacheRead || num(usage.cacheReadTokens),
      cacheWriteTokens: cacheWrite || num(usage.cacheWriteTokens),
      outputTokens: output || num(usage.outputTokens),
      totalTokens: total || num(usage.totalTokens),
      uncachedInputTokens: Math.max(0, input - cacheRead - cacheWrite) || num(usage.uncachedInputTokens),
      cost: usage.cost ? {
        input: num(usage.cost.input), output: num(usage.cost.output), total: num(usage.cost.total),
        cacheRead: num(usage.cost.cacheRead), cacheWrite: num(usage.cost.cacheWrite),
      } : undefined,
    }
  }

  #turnResult(resultType) {
    const response = this.textAccum.text
    return {
      disposition: resultType === 'aborted' ? 'aborted' : 'completed',
      content: response,
      reasoning: this.textAccum.thinking,
      usage: this.lastUsage || { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
      resultType,
      durationMs: this.turnStartedAt ? Date.now() - this.turnStartedAt : undefined,
      toolCalls: this.toolCalls.map(tc => ({ id: tc.id || tc.toolCallId, name: tc.name || tc.toolName, input: tc.arguments ?? tc.input ?? {} })),
    }
  }

  // ---------------------------------------------------------------- ring & broadcast

  #record(ev) {
    // 任何会话事件推进都会重置本轮停滞看门狗（长文本/长工具轮不受总时长限制）
    for (const w of this.turnWaiters) {
      if (w.stallGap > 0 && w.stallTimer !== undefined && !w.done) this.#armStallTimer(w)
    }
    const rec = { seq: ++this.ringSeq, sessionId: this.httpId, type: ev.type, payload: ev.payload || {}, timestamp: Date.now() }
    this.ring.push(rec)
    if (this.ring.length > RING_CAP) this.ring.splice(0, this.ring.length - RING_CAP)
    this.lastActivityAt = Date.now()
    try { this.engine.emit('session-event', rec) } catch { /* 引擎已关闭 */ }
    for (const sub of this.subs) {
      try { sub(rec) } catch { this.subs.delete(sub) }
    }
  }

  subscribe(fn) {
    this.subs.add(fn)
    return () => this.subs.delete(fn)
  }

  eventsAfter(afterSeq) {
    if (afterSeq === null || afterSeq === undefined) return [...this.ring]
    return this.ring.filter(e => e.seq > afterSeq)
  }

  ringSnapshot() {
    return [...this.ring]
  }

  /** 同步 prompt：受理 + 等本轮 agent_settled。
   *  timeoutMs 语义为「停滞看门狗间隔」：任意会话事件（文本/推理/工具/结果流）都会重置该计时，
   *  长文本持续输出/长工具轮不会被总时长掐断；真正停滞时先 abort、再强杀收尾并告错。 */
  async promptTurn(message, { images, timeoutMs = 180_000, stallTimeoutMs } = {}) {
    const stallGap = Number(stallTimeoutMs) > 0 ? Number(stallTimeoutMs)
      : (Number(timeoutMs) > 0 ? Number(timeoutMs) : 180_000)
    const waiter = this.#addTurnWaiter(stallGap)
    try {
      await this.request('prompt', { message: String(message), ...(images && images.length ? { images } : {}) }, 60_000)
    } catch (err) {
      let removed = false
      this.turnWaiters = this.turnWaiters.filter(w => { if (w === waiter) { removed = true; return false } return true })
      if (!removed) waiter.resolve(undefined)
      throw err
    }
    const settled = waiter.promise.then(value => ({ ok: true, value }))
    const outcome = await settled
    if (waiter.stalled) {
      throw new SessionError(`turn stalled: no stream events for ${stallGap}ms; turn auto-aborted`, 'TURN_TIMEOUT')
    }
    return outcome.value
  }

  #addTurnWaiter(stallGap = 0) {
    let resolveFn
    const promise = new Promise(res => { resolveFn = res })
    const waiter = { promise, resolveFn, resolve: null, done: false, stalled: false, stallGap: Number(stallGap) > 0 ? Number(stallGap) : 0, stallTimer: undefined }
    // resolve 幂等包装：正常收尾 / 停滞看门狗 / 进程退出三方只有第一个生效
    waiter.resolve = v => {
      if (waiter.done) return
      waiter.done = true
      clearTimeout(waiter.stallTimer)
      waiter.stallTimer = undefined
      resolveFn(v)
    }
    this.turnWaiters.push(waiter)
    if (waiter.stallGap > 0) this.#armStallTimer(waiter)
    return waiter
  }

  /** 等待从现在起的下一个 agent_settled（prompt 之前装） */
  waitTurn({ timeoutMs = 180_000 } = {}) {
    const settled = this.#addTurnWaiter().promise.then(
      value => ({ ok: true, value }),
      err => ({ ok: false, value: err }),
    )
    const timer = new Promise(resolve => setTimeout(() => resolve({ ok: false, value: new SessionError(`turn timed out after ${timeoutMs}ms`, 'TURN_TIMEOUT') }), timeoutMs))
    return Promise.race([settled, timer]).then(outcome => {
      if (!outcome.ok) throw outcome.value
      return outcome.value
    })
  }

  /** 等当前轮收尾（agent_settled）；不在流式中则立即 resolve（systemPrompt 重启用）。
   *  超时兜底 resolve，绝不挂死调用方。 */
  waitSettled(timeoutMs = 600_000) {
    if (!this.state.isStreaming) return Promise.resolve()
    return new Promise(resolve => {
      const w = this.#addTurnWaiter(0)
      const timer = setTimeout(() => w.resolve(undefined), timeoutMs)
      timer.unref?.()
      w.promise.then(() => { clearTimeout(timer); resolve() })
    })
  }
}

/** 会话历史读取 + 折叠（get_messages） */
export async function foldHistory(ses, maxMessages = 50, beforeSeq) {
  let msgs
  try {
    const data = await ses.request('get_messages', {}, 90_000)
    msgs = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : [])
    msgs = Array.isArray(data) ? data : (Array.isArray(data?.messages) ? data.messages : [])
  } catch (err) {
    throw new SessionError(err.message, err.code || 'RPC_ERROR')
  }
  const messages = []
  let seq = 0
  for (const m of (Array.isArray(msgs) ? msgs : [])) {
    seq++
    if (beforeSeq !== undefined && seq > beforeSeq) break
    const role = m.role
    if (role === 'system') continue
    const c = contentToText(m.content)
    if (role === 'user') messages.push({ seq, type: 'user/message', role: 'user', content: c.text, time: m.timestamp ? Date.parse(m.timestamp) : Date.now() })
    else if (role === 'assistant') messages.push({ seq, type: 'assistant/message', role: 'assistant', content: c.text, reasoning: c.thinking || undefined, time: m.timestamp ? Date.parse(m.timestamp) : Date.now() })
    else if (role === 'toolResult') {
      const tr = Array.isArray(m.content) ? m.content : []
      messages.push({ seq, type: 'tool/result', role: 'toolResult', content: tr.map(x => (typeof x?.output === 'string' ? x.output : JSON.stringify(x ?? ''))).join(' '), time: m.timestamp ? Date.parse(m.timestamp) : Date.now() })
    }
  }
  const total = messages.length
  return { messages: messages.slice(-maxMessages), hasMore: total > maxMessages, totalMessages: total }
}

/** 会话统计（get_session_stats → dsh 形状） */
export async function foldStats(ses) {
  let raw
  try {
    raw = await ses.request('get_session_stats', {}, 30_000)
  } catch (err) {
    throw new SessionError(err.message, err.code || 'RPC_ERROR')
  }
  const tokens = raw?.tokens && typeof raw.tokens === 'object' ? raw.tokens : {}
  const apiTotals = tokens
  const input = num(apiTotals.input)
  const cacheRead = num(apiTotals.cacheRead)
  const cacheWrite = num(apiTotals.cacheWrite)
  const output = num(apiTotals.output)
  const ctxUsage = raw?.contextUsage && typeof raw.contextUsage === 'object' ? raw.contextUsage : {}
  const turns = num(raw?.userMessages) // pi 无独立 turn 划分：用用户消息数近似轮次
  const steps = turns
  return {
    turns,
    steps,
    llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
    usage: {
      inputTokens: input,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      outputTokens: output,
      totalTokens: num(raw?.tokens?.total),
    },
    billedInputTokens: input,
    userMessages: num(raw?.userMessages),
    assistantMessages: num(raw?.assistantMessages),
    toolCalls: num(raw?.toolCalls),
    totalMessages: num(raw?.totalMessages),
    contextUsage: {
      tokens: num(ctxUsage.tokens),
      contextWindow: num(ctxUsage.contextWindow),
      percent: num(ctxUsage.percent),
    },
  }
}