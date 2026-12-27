// system-prompt-store.mjs — 会话级追加 systemPrompt 的存储与输入规范化（宿主无关）
// 移植自 dsh-web-service@0.10.4 src/session-system-prompt.ts 的「输入规范化 + 持久化存储」两部分；
// 宿主原生注入段（SystemPrompt registry）由各插件在自己的引擎里实现，这里只保证：
//   - 文本按会话落盘（原子写），作为「期望状态」的单一事实来源；
//   - 三个 CLI 型插件（zcode / claude-code / codex）的字段、错误码与 dsh 完全一致。
// 接口语义见 docs/INTERFACE-CONTRACT.md 3.1。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'

/** 会话级追加 system prompt 的默认长度上限（字符数） */
export const DEFAULT_MAX_SYSTEM_PROMPT_LENGTH = 65536

/**
 * 规范化会话级 systemPrompt 输入：
 * - 必须是 string（undefined/null 视为未提供，由调用方决定语义）；
 * - \r\n / \r 统一为 \n，去首尾空白；
 * - 规范化后为空串 = 清空追加段（合法）；
 * - 超过 maxChars 拒绝（按 UTF-16 码元计数，与 JS string.length 一致）。
 */
export function normalizeSystemPromptInput(raw, maxChars = DEFAULT_MAX_SYSTEM_PROMPT_LENGTH) {
  if (raw === undefined || raw === null) return { ok: false, text: '', error: 'systemPrompt is required (string; empty string clears the appended prompt)', code: 'SYSTEM_PROMPT_REQUIRED' }
  if (typeof raw !== 'string') return { ok: false, text: '', error: 'systemPrompt must be a string', code: 'SYSTEM_PROMPT_INVALID' }
  const text = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim()
  if (text.length > maxChars) {
    return {
      ok: false,
      text,
      length: text.length,
      error: `systemPrompt is too long (${text.length} chars > max ${maxChars})`,
      code: 'SYSTEM_PROMPT_TOO_LONG',
    }
  }
  return { ok: true, text }
}

/**
 * 解析建会话/更新接口的会话级 systemPrompt 输入：
 * - `systemPrompt` 与 `appendSystemPrompt` 是等价别名；
 * - 两个字段同时提供且规范化后值不同 → 拒绝（避免静默取其一）；
 * - 都未提供 → { provided: false }（不改动）。
 * 注意：建会话时 `''` 与未提供都表示「不设置追加段」。
 */
export function resolveSessionSystemPromptInput(body, maxChars) {
  body = body && typeof body === 'object' ? body : {}
  const hasPrimary = body.systemPrompt !== undefined
  const hasAlias = body.appendSystemPrompt !== undefined
  if (!hasPrimary && !hasAlias) return { provided: false, text: '' }
  const primary = hasPrimary ? normalizeSystemPromptInput(body.systemPrompt, maxChars) : undefined
  const alias = hasAlias ? normalizeSystemPromptInput(body.appendSystemPrompt, maxChars) : undefined
  if (primary && !primary.ok) return { error: primary.error, code: primary.code, length: primary.length }
  if (alias && !alias.ok) return { error: alias.error, code: alias.code, length: alias.length }
  if (primary && alias && primary.text !== alias.text) {
    return { error: 'systemPrompt and appendSystemPrompt must match when both are provided', code: 'SYSTEM_PROMPT_CONFLICT' }
  }
  return { provided: true, text: primary?.text ?? alias.text }
}

/** 丢弃非法条目（防御损坏文件；text 必须是非空 string） */
function sanitizedPrompts(raw) {
  const out = {}
  for (const [id, value] of Object.entries(raw || {})) {
    const text = value?.text
    if (typeof id === 'string' && id && typeof text === 'string' && text) {
      out[id] = { text, updatedAt: Number(value.updatedAt) || 0 }
    }
  }
  return out
}

export class SessionSystemPromptStore {
  /** @param {{ dir: string, maxChars?: number }} options  dir = 插件数据目录（文件落在 dir/session-system-prompts.json） */
  constructor({ dir, maxChars } = {}) {
    if (!dir) throw new Error('SessionSystemPromptStore requires a data dir')
    this.dir = dir
    this.file = path.join(dir, 'session-system-prompts.json')
    this.maxChars = maxChars && maxChars > 0 ? maxChars : DEFAULT_MAX_SYSTEM_PROMPT_LENGTH
    /** true = 宿主能原生注入追加段（由插件在探测到能力后 markSupported(true)） */
    this.supported = false
    this.cache = null
    this.ready = null
    /** 进程内写队列：串行化读-改-写，避免并发 set/delete 互相覆盖 */
    this.queue = Promise.resolve()
  }

  /** 存储长度上限（供路由校验使用） */
  get maxLength() {
    return this.maxChars
  }

  /** 幂等初始化：读盘（缺失/损坏按空表处理，损坏文件改名保留现场） */
  ensureReady() {
    this.ready ??= (async () => {
      let file = null
      try {
        const raw = await readFile(this.file, 'utf8')
        const parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && parsed.prompts && typeof parsed.prompts === 'object') {
          file = { version: 1, prompts: sanitizedPrompts(parsed.prompts) }
        }
      } catch (e) {
        if (e?.code === 'ENOENT') {
          file = { version: 1, prompts: {} }
        } else {
          // 损坏：保留现场（.corrupt-<ts>），按空表继续 —— fail-open 只影响追加段本身，
          // 绝不能让会话管理接口 5xx。
          try { await rename(this.file, `${this.file}.corrupt-${Date.now()}`) } catch { /* 尽力而为 */ }
          file = { version: 1, prompts: {} }
        }
      }
      this.cache = file
    })()
    return this.ready
  }

  /** 宿主能力标记：确认引擎能原生注入后置 true */
  markSupported(supported) {
    this.supported = Boolean(supported)
  }

  get isSupported() {
    return this.supported
  }

  /** 读取某会话追加段全文（未设置为 null） */
  async get(sessionId) {
    await this.ensureReady()
    return this.cache.prompts[sessionId]?.text ?? null
  }

  /**
   * 同步读缓存（引擎装配热路径不能 await）。存储未初始化时视为未设置 ——
   * createApp 会在启动期先 ensureReady()，正常流程不会走到这个窗口。
   */
  peek(sessionId) {
    return this.cache?.prompts[sessionId]?.text ?? null
  }

  /** 详情视图：只回元数据，不回全文 */
  async status(sessionId) {
    await this.ensureReady()
    const stored = this.cache.prompts[sessionId]
    return {
      supported: this.supported,
      hasSystemPrompt: Boolean(stored?.text),
      systemPromptLength: stored?.text.length ?? 0,
      ...(stored ? { updatedAt: stored.updatedAt } : {}),
    }
  }

  /** 完整读回视图（GET /sessions/:id/system-prompt） */
  async readback(sessionId) {
    const text = await this.get(sessionId)
    const status = await this.status(sessionId)
    return { ...status, systemPrompt: text }
  }

  /** 设置（text 为空串 = 清空），返回是否落盘成功 */
  async set(sessionId, text) {
    await this.ensureReady()
    return this.enqueue(async () => {
      const next = { version: 1, prompts: { ...this.cache.prompts } }
      if (text) next.prompts[sessionId] = { text, updatedAt: Date.now() }
      else delete next.prompts[sessionId]
      const saved = await this.persist(next)
      if (saved) this.cache = next
      return saved
    })
  }

  /** 会话删除时清理追加段（幂等、尽力而为） */
  async delete(sessionId) {
    await this.ensureReady()
    await this.enqueue(async () => {
      if (!this.cache.prompts[sessionId]) return
      const next = { version: 1, prompts: { ...this.cache.prompts } }
      delete next.prompts[sessionId]
      if (await this.persist(next)) this.cache = next
    })
  }

  /** 串行化读-改-写 */
  enqueue(task) {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  /** 原子落盘（tmp + rename）；失败返回 false，由调用方决定是否回滚内存 */
  async persist(next) {
    try {
      await mkdir(this.dir, { recursive: true })
      const tmp = `${this.file}.tmp-${process.pid}-${Date.now()}`
      await writeFile(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
      await rename(tmp, this.file)
      return true
    } catch {
      return false
    }
  }
}
