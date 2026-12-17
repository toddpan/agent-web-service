// routes/system-prompt.mjs — 会话级 systemPrompt 的 REST 面 + 会话路由接线助手（宿主无关）
// 移植自 dsh-web-service@0.10.4 src/sessions.ts 中 systemPrompt 相关分支。
// 用法（见 docs/INTERFACE-CONTRACT.md 3.1 / 4）：
//   const systemPrompt = createSystemPromptService({ store, sendJson, onApply, onDelete, log })
//   systemPrompt.registerRoutes(router)                 // GET/PUT /sessions/:id/system-prompt
//   POST /sessions：const parsed = systemPrompt.parseCreateInput(body) → 400 或继续；
//                   建会话后 const { systemPrompt, systemPromptApplied } = await systemPrompt.applyOnCreate(id, parsed)
//   GET    /sessions/:id：data.systemPrompt = await systemPrompt.status(id)
//   DELETE /sessions/:id：await systemPrompt.purge(id)
import {
  SessionSystemPromptStore,
  resolveSessionSystemPromptInput,
} from '../system-prompt-store.mjs'

/**
 * @param {object} opts
 * @param {SessionSystemPromptStore} [opts.store]  缺省按 dataDir/maxChars 新建
 * @param {string} [opts.dataDir]
 * @param {number} [opts.maxChars]
 * @param {(res:number,status:number,payload:object)=>void} opts.sendJson  宿主的 sendJson（补 timestamp）
 * @param {(sessionId:string, text:string)=>Promise<void>|void} [opts.onApply]
 *        落盘后让宿主「原生生效」的钩子（如带 --append-system-prompt 重启会话进程）。
 *        抛错只会把 applied 置 false 并带 reason，不会让请求失败。
 * @param {(sessionId:string)=>Promise<void>|void} [opts.onDelete]     会话删除钩子
 * @param {(level:string, msg:string, extra?:unknown)=>void} [opts.log]
 */
export function createSystemPromptService(opts = {}) {
  const { sendJson, onApply, onDelete, log = () => {} } = opts
  if (typeof sendJson !== 'function') throw new Error('createSystemPromptService requires sendJson')
  const store = opts.store || new SessionSystemPromptStore({ dir: opts.dataDir, maxChars: opts.maxChars })
  const maxChars = store.maxLength

  /** POST /sessions 入参：先校验再建会话（无效输入不产生孤儿会话） */
  function parseCreateInput(body) {
    return resolveSessionSystemPromptInput(body, maxChars)
  }

  /**
   * POST /sessions 建会话之后：落盘并生成 201 data.systemPrompt / data.systemPromptApplied。
   * 与 dsh 一致：宿主不具备原生能力时文本仍保存为期望状态（节点升级后自动生效），applied=false。
   */
  async function applyOnCreate(sessionId, parsed) {
    const supported = store.isSupported
    if (!parsed?.provided || !parsed.text) {
      const status = await store.status(sessionId)
      const systemPrompt = { supported: status.supported, applied: false, hasSystemPrompt: status.hasSystemPrompt, systemPromptLength: status.systemPromptLength }
      if (!status.supported) systemPrompt.reason = 'host systemPrompt registry unavailable'
      return { systemPrompt, systemPromptApplied: false }
    }
    const saved = await store.set(sessionId, parsed.text)
    if (!saved) {
      return {
        systemPrompt: { supported, applied: false, hasSystemPrompt: false, systemPromptLength: 0, reason: 'persist system prompt failed' },
        systemPromptApplied: false,
      }
    }
    let applied = supported
    let reason
    if (supported) {
      try {
        await onApply?.(sessionId, parsed.text)
      } catch (e) {
        applied = false
        reason = e?.message || 'apply system prompt failed'
      }
    } else {
      reason = 'host systemPrompt registry unavailable; prompt stored and will apply when the node supports it'
    }
    const systemPrompt = { supported, applied, hasSystemPrompt: true, systemPromptLength: parsed.text.length }
    if (reason) systemPrompt.reason = reason
    return { systemPrompt, systemPromptApplied: applied }
  }

  /** GET /sessions/:id 的元数据（只回长度/标记，不回全文） */
  async function status(sessionId) {
    return store.status(sessionId)
  }

  /** DELETE /sessions/:id：幂等、尽力而为清理（失败不影响删除语义） */
  async function purge(sessionId) {
    await store.delete(sessionId).catch(() => undefined)
    try { await onDelete?.(sessionId) } catch (e) { log('warn', `system-prompt onDelete hook failed: ${e?.message || e}`) }
  }

  function registerRoutes(router) {
    // 全文读回
    router.get('/sessions/:id/system-prompt', async (_req, res, p) => {
      try {
        const readback = await store.readback(p.id)
        sendJson(res, 200, { ok: true, data: readback })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) })
      }
    })

    // 动态更新/清空：下一次模型步生效，不需要重建会话，也不进入 user 消息历史
    router.put('/sessions/:id/system-prompt', async (_req, res, p, _q, body) => {
      try {
        const parsed = resolveSessionSystemPromptInput(body ?? {}, maxChars)
        if ('error' in parsed) {
          sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code })
          return
        }
        // PUT 语义：systemPrompt 必填（'' = 清空追加段）；完全未提供则拒绝，避免误清空
        if (!parsed.provided) {
          sendJson(res, 400, { ok: false, error: 'systemPrompt is required (string; empty string clears the appended prompt)', code: 'SYSTEM_PROMPT_REQUIRED' })
          return
        }
        const saved = await store.set(p.id, parsed.text)
        if (!saved) {
          sendJson(res, 500, { ok: false, error: 'persist system prompt failed', code: 'PERSIST_FAILED' })
          return
        }
        const current = await store.status(p.id)
        let applied = true
        let reason
        if (store.isSupported) {
          try {
            await onApply?.(p.id, parsed.text)
          } catch (e) {
            applied = false
            reason = e?.message || 'apply system prompt failed'
          }
        }
        sendJson(res, 200, { ok: true, data: { ...current, applied, cleared: !parsed.text, ...(reason ? { reason } : {}) } })
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) })
      }
    })
  }

  return { store, parseCreateInput, applyOnCreate, status, purge, registerRoutes }
}
