// routes/sessions.mjs — 会话管理全套（对齐 dsh-web-service sessions.ts 的路由与形状）
//
// antigravity 映射：sessionId == antigravity session.id（ses_ 前缀）；权限预设 → 内置 agent
// （plan|read-only → plan，其余 → build，见 engine.PRESETS）；标题 → PATCH /session/{id}（原生重命名）；
// 关闭 → 原生归档（PATCH time.archived）；计划模式 → 原生 plan agent；systemPrompt →
// 旧版 message 端点的 per-message system（每轮携带）；长期目标 → antigravity 无目标运行时（501 降级）。
import path from 'node:path'
import os from 'node:os'
import { sendJson } from '../http.mjs'
import { resolveSkillRoot, discoverSkills } from '../util.mjs'
import { MODES } from '../engine.mjs'

function titleOf(s) { return s.title || 'Untitled Session' }
function statusOf(s) { return s.status === 'running' ? 'running' : 'idle' }

/** teamMode（契约 3.2）：antigravity 无稳定的会话级多智能体开关 → supported:false */
const TEAM_MODE_UNSUPPORTED = { supported: false }

const GOAL_UNAVAILABLE = 'goals service unavailable on this host'

/** 配置级缺省模型 cfg.defaultModel（"provider/model" 或对象）：平台上层未带模型的会话兜底应用 */
function defaultModelRef(cfg) {
  const raw = cfg?.defaultModel
  if (raw && typeof raw === 'object' && raw.model) return { provider: raw.provider, model: raw.model }
  const s = String(raw || '').trim()
  if (!s) return undefined
  const slash = s.indexOf('/')
  return slash > 0 ? { provider: s.slice(0, slash), model: s.slice(slash + 1) } : { model: s }
}

/** 从事件流折叠会话历史消息（对齐 dsh /sessions/:id/history 的形状） */
function foldHistory(events, maxMessages, beforeSeq) {
  const messages = []
  for (const ev of events) {
    if (beforeSeq !== undefined && typeof ev.seq === 'number' && ev.seq >= beforeSeq) continue
    const t = ev.type
    const p = ev.payload || {}
    if (t === 'turn.started' && typeof p.input === 'string') {
      messages.push({ seq: ev.seq, type: 'user/message', role: 'user', content: p.input, time: ev.timestamp })
    } else if (t === 'turn.completed' && typeof p.response === 'string' && p.response && p.response !== messages.at(-1)?.content) {
      messages.push({ seq: ev.seq, type: 'assistant/message', role: 'assistant', content: p.response, time: ev.timestamp })
    }
  }
  const total = messages.length
  return { messages: messages.slice(-maxMessages), hasMore: total > maxMessages, totalMessages: total, totalEvents: events.length }
}

/** 从事件流折叠会话统计（对齐 dsh /sessions/:id/stats 的形状，尽力而为字段） */
function foldStats(events) {
  const out = {
    turns: 0, steps: 0, llmMs: 0, toolMs: 0, ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0,
    usage: { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
  }
  const turnStarts = new Set()
  for (const ev of events) {
    const p = ev.payload || {}
    if (ev.type === 'turn.started') turnStarts.add(p.turnId ?? ev.seq)
    if (ev.type === 'turn.completed') {
      out.turns += 1
      out.llmMs += Number(p.duration) || 0
      const u = p.usage
      if (u && typeof u === 'object') {
        out.usage.inputTokens += Number(u.inputTokens) || 0
        out.usage.cacheReadTokens += Number(u.cacheReadTokens) || 0
        out.usage.cacheWriteTokens += Number(u.cacheWriteTokens) || 0
        out.usage.outputTokens += Number(u.outputTokens) || 0
      }
    }
  }
  if (out.turns === 0) out.turns = turnStarts.size
  return out
}

export function registerSessionRoutes(router, engine, cfg, ctx, hooks = {}) {
  const systemPrompt = hooks.systemPrompt

  // 1. 会话列表（?search= &workspaceId= &limit= &includeArchived=）
  router.get('/sessions', async (_req, res, _p, query) => {
    try {
      let list = await engine.listSessions({
        includeArchived: query.includeArchived === 'true',
        limit: query.limit ? Number(query.limit) : undefined,
      })
      if (query.search?.trim()) {
        const kw = query.search.trim().toLowerCase()
        list = list.filter(s => (s.title || '').toLowerCase().includes(kw) || String(s.sessionId).toLowerCase().includes(kw))
      }
      if (query.workspaceId) list = list.filter(s => s.workspace?.workspacePath === query.workspaceId)
      const items = list.map(s => ({
        id: s.sessionId,
        title: titleOf(s),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        lastActivityAt: s.updatedAt,
        workspaceId: s.workspace?.workspacePath,
        status: statusOf(s),
        mode: s.mode,
      }))
      sendJson(res, 200, { ok: true, data: items })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 2. 会话详情
  router.get('/sessions/:id', async (_req, res, p) => {
    try {
      const detail = await engine.readSession(p.id)
      const s = detail?.session
      if (!s) return sendJson(res, 404, { ok: false, error: `Session '${p.id}' not found`, code: 'NOT_FOUND' })
      const cur = detail?.settings?.model?.current
      sendJson(res, 200, {
        ok: true,
        data: {
          id: s.sessionId,
          title: titleOf(s),
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          workspaceId: s.workspace?.workspacePath,
          status: statusOf(s),
          model: cur ? { provider: cur.providerId, model: cur.modelId, reasoningEffort: cur.options?.reasoningLevel } : undefined,
          mode: s.mode,
          effectiveMode: engine.effectiveMode(p.id),
          eventCount: engine.ring.get(p.id)?.events.length ?? 0,
          cwd: s.workspace?.workspacePath,
          // 契约 3.2：teamMode 恒出现
          teamMode: { ...TEAM_MODE_UNSUPPORTED },
          // 契约 3.1：systemPrompt 元数据（只回长度/标记，不回全文）
          ...(systemPrompt ? { systemPrompt: await systemPrompt.status(p.id) } : {}),
        },
      })
    } catch (err) {
      const sessions = await engine.listSessions({}).catch(() => [])
      const found = sessions.find(x => x.sessionId === p.id)
      if (found) {
        return sendJson(res, 200, {
          ok: true,
          data: {
            id: found.sessionId, title: titleOf(found), createdAt: found.createdAt, updatedAt: found.updatedAt,
            workspaceId: found.workspace?.workspacePath, status: statusOf(found), cwd: found.workspace?.workspacePath,
            teamMode: { ...TEAM_MODE_UNSUPPORTED },
            ...(systemPrompt ? { systemPrompt: await systemPrompt.status(p.id).catch(() => ({ supported: engine.supportsSystemPrompt === true, hasSystemPrompt: false, systemPromptLength: 0 })) } : {}),
          },
        })
      }
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 404 : 500, { ok: false, error: err.message, code: notFound ? 'NOT_FOUND' : undefined })
    }
  })

  // 3. 创建会话
  router.post('/sessions', async (_req, res, _p, _q, body) => {
    try {
      // 契约 3.1：systemPrompt 先校验再建会话（无效输入 400，不产生孤儿会话）
      let parsed
      if (systemPrompt) {
        parsed = systemPrompt.parseCreateInput(body || {})
        if ('error' in parsed) {
          return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code })
        }
      }
      // 缺省目录兜底：defaultWorkspace → 用户主目录（对齐 dsh "留空取 process.cwd()"）
      // ⚠️ 不兜底到服务数据目录：否则无 cwd 会话会把数据目录登记成"工作区"
      const cwd = body?.cwd || body?.workspacePath || body?.workspaceId || cfg.defaultWorkspace || os.homedir()
      if (!cwd) return sendJson(res, 400, { ok: false, error: "Missing required parameter 'cwd'（或 workspacePath/workspaceId）", code: 'BAD_REQUEST' })
      const workspacePath = path.resolve(String(cwd))
      const preset = body?.mode && MODES.has(body.mode) ? body.mode
        : body?.permission ? (MODES.has(String(body.permission)) ? String(body.permission) : cfg.defaultMode)
          : cfg.defaultMode
      const result = await engine.createSession({
        workspacePath,
        mode: preset,
        // 未显式带模型时优先取配置级 defaultModel（"provider/model" 或 {provider,model}）
        model: body?.provider && body?.model ? { provider: body.provider, model: body.model } : defaultModelRef(cfg),
        thoughtLevel: body?.reasoningEffort,
        // antigravity：会话级 systemPrompt 经旧版 message 端点逐轮携带（createSession 记入索引）
        developerInstructions: parsed?.provided && parsed.text ? parsed.text : undefined,
      })
      const s = result.session
      // 建会话后落盘 systemPrompt（共享模块生成 201 data.systemPrompt / data.systemPromptApplied）
      let spMeta
      let spApplied = false
      if (systemPrompt) {
        const applied = await systemPrompt.applyOnCreate(s.sessionId, parsed)
        spMeta = applied.systemPrompt
        spApplied = applied.systemPromptApplied
      }
      // 标题（原生 PATCH /session/{id} {title}；失败不影响创建）
      let title = body?.title || titleOf(s) || 'Untitled Session'
      if (body?.title) {
        await engine.renameSession(s.sessionId, String(body.title)).catch(() => {})
      }
      sendJson(res, 201, {
        ok: true,
        data: {
          permission: { sessionId: s.sessionId, preset: result.requestedMode || preset, available: [...MODES] },
          sessionId: s.sessionId,
          title,
          workspaceId: s.workspace?.workspacePath,
          mode: s.mode,
          requestedMode: result.requestedMode,
          // 契约 3.2：入参提供 teamMode 时回 teamMode 形状
          ...(body?.teamMode !== undefined ? { teamMode: { ...TEAM_MODE_UNSUPPORTED } } : {}),
          // 契约 3.1：systemPrompt 元数据 + systemPromptApplied
          ...(spMeta ? { systemPrompt: spMeta, systemPromptApplied: spApplied } : {}),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 4. 修改会话（标题/模型/推理强度/权限模式/teamMode）
  router.put('/sessions/:id', async (_req, res, p, _q, body) => {
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'Empty update payload', code: 'BAD_REQUEST' })
    const updates = {}
    try {
      if (body.title !== undefined) {
        // antigravity 原生重命名：PATCH /session/{id} {title}
        await engine.renameSession(p.id, String(body.title))
        updates.title = { applied: true, title: String(body.title) }
      }
      if (body.provider && body.model) {
        try {
          await engine.setModel(p.id, body.provider, body.model)
          updates.model = { provider: body.provider, model: body.model }
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: `setModel failed: ${e.message}` })
        }
      } else if (body.reasoningEffort) {
        try {
          await engine.setEffort(p.id, String(body.reasoningEffort))
          updates.reasoningEffort = String(body.reasoningEffort)
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: `setEffort failed: ${e.message}` })
        }
      }
      if (body.agentPreset !== undefined || body.permission !== undefined) {
        const raw = String(body.agentPreset ?? body.permission ?? '').trim()
        const mode = MODES.has(raw) ? raw : undefined
        if (mode) {
          await engine.setMode(p.id, mode).catch(() => {})
          updates.preset = { id: raw, applied: true, mode: engine.effectiveMode(p.id) || mode }
        } else {
          updates.preset = { id: raw || undefined, applied: false, reason: 'unknown-preset' }
        }
      }
      // 契约 3.2：入参提供 teamMode 时回 {supported, applied, reason?}
      if (body.teamMode !== undefined) {
        updates.teamMode = { supported: false, applied: false, reason: 'host-not-supported' }
      }
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...updates } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. 删除/关闭会话（连带清理会话级 systemPrompt，幂等）
  router.delete('/sessions/:id', async (_req, res, p) => {
    try {
      const result = await engine.closeSession(p.id)
      if (systemPrompt) await systemPrompt.purge(p.id)
      sendJson(res, 200, { ok: true, data: { deleted: true, sessionId: p.id, result: result ?? undefined } })
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e.message })
    }
  })

  // 6. 会话历史（?maxMessages= &beforeSeq=）
  router.get('/sessions/:id/history', async (_req, res, p, query) => {
    try {
      const maxMessages = query.maxMessages ? parseInt(query.maxMessages, 10) : 50
      const beforeSeq = query.beforeSeq !== undefined ? parseInt(query.beforeSeq, 10) : undefined
      const merged = await ctx.collectEvents(engine, p.id, null)
      const folded = foldHistory(merged.events, maxMessages, beforeSeq)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...folded } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 6.5 会话统计
  router.get('/sessions/:id/stats', async (_req, res, p) => {
    try {
      const merged = await ctx.collectEvents(engine, p.id, null)
      const stats = foldStats(merged.events)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          ...stats,
          billedInputTokens: stats.usage.inputTokens + stats.usage.cacheReadTokens + stats.usage.cacheWriteTokens,
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 6.6 任务清单（antigravity todo.updated 事件聚合 + GET /session/{id}/todo 兜底）
  router.get('/sessions/:id/todos', async (_req, res, p) => {
    try {
      const detail = await engine.readSession(p.id)
      const raw = Array.isArray(detail?.todos) ? detail.todos : []
      const todos = raw
        .filter(x => typeof x?.content === 'string' && x.content.trim())
        .map(x => ({
          content: x.content.trim(),
          status: x.status === 'in_progress' || x.status === 'completed' ? x.status : 'pending',
        }))
      const now = Date.now()
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          todos,
          updatedAt: null,
          turnStartedAt: null,
          turnEndedAt: null,
          lastEventAt: null,
          running: (detail?.projection?.status) === 'running',
          elapsedMs: 0,
          turns: 0,
          counts: {
            completed: todos.filter(x => x.status === 'completed').length,
            inProgress: todos.filter(x => x.status === 'in_progress').length,
            pending: todos.filter(x => x.status === 'pending').length,
          },
          serverTime: now,
        },
      })
    } catch (err) {
      sendJson(res, String(err?.message).toLowerCase().includes('not found') ? 404 : 500, { ok: false, error: err?.message || String(err) })
    }
  })

  // 6.7 会话作用域技能目录（?root= &cwd= &search=）
  router.get('/sessions/:id/skills', async (_req, res, p, query) => {
    try {
      const cwd = await engine.sessionCwd(p.id)
      const resolved = resolveSkillRoot(query.root || 'user', query.cwd || cwd, cfg.customSkillDirs || [])
      if (!resolved.ok) return sendJson(res, 400, { ok: false, error: resolved.error, code: 'BAD_REQUEST' })
      const root = resolved.root
      const skills = await discoverSkills(root.path)
      const kw = (query.search || '').trim().toLowerCase()
      const filtered = kw ? skills.filter(x => x.name.toLowerCase().includes(kw) || x.description.toLowerCase().includes(kw)) : skills
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          cwd: cwd || undefined,
          root: { kind: root.kind, path: root.path },
          count: filtered.length,
          skills: filtered.map(x => ({
            name: x.name, description: x.description, whenToUse: x.whenToUse,
            modelInvocable: x.modelInvocable, userInvocable: x.userInvocable,
          })),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || String(err) })
    }
  })

  // 6b. 运行权限（映射到 antigravity 内置 agent 预设：plan|build；标签位 {sandbox, approvalPolicy} 仅供展示）
  router.get('/sessions/:id/permission', async (_req, res, p) => {
    try {
      const detail = await engine.readSession(p.id)
      const mode = engine.effectiveMode(p.id) || detail?.settings?.permission?.mode || 'workspace-write'
      const preset = engine.resolvePreset?.(mode)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          preset: mode,
          sandbox: preset?.sandbox,
          approval: preset?.approvalPolicy,
          available: [...MODES],
        },
      })
    } catch (err) {
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 404 : 500, { ok: false, error: err.message, ...(notFound ? { code: 'NOT_FOUND' } : {}) })
    }
  })

  router.put('/sessions/:id/permission', async (_req, res, p, _q, body) => {
    const preset = String(body?.preset || '').trim()
    if (!preset) return sendJson(res, 400, { ok: false, error: 'preset is required', code: 'BAD_REQUEST' })
    const mode = MODES.has(preset) ? preset : undefined
    if (!mode) {
      return sendJson(res, 400, {
        ok: false,
        error: `unknown preset "${preset}" (available: ${[...MODES].join('/')}; 下一次 turn/start 以 {sandbox, approvalPolicy} 生效)`,
        code: 'UNKNOWN_PRESET',
      })
    }
    try {
      await engine.setMode(p.id, mode)
      const effective = engine.effectiveMode(p.id) || mode
      const resolved = engine.resolvePreset?.(mode)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id, preset, mode: effective, effectiveMode: effective,
          sandbox: resolved?.sandbox, approval: resolved?.approvalPolicy, available: [...MODES],
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 6c. 会话协作（对齐 dsh-web-service collaboration.ts：目标 / 计划模式 / 压缩）
  //     长期目标：antigravity 无目标运行时 → 校验先行（400 形状）后恒 501 SERVICE_UNAVAILABLE，绝不 404；
  //     计划模式 → 原生 plan agent（禁编辑类工具）；压缩 → 原生 compact（异步受理）。

  router.get('/sessions/:id/goal', async (_req, res, p) => {
    try {
      const result = await engine.goalAction(p.id, 'show')
      sendJson(res, 200, { ok: true, data: { goal: result?.goal ?? null } })
    } catch (err) {
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  router.post('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if (!objective) return sendJson(res, 400, { ok: false, error: 'objective is required', code: 'INVALID_INPUT' })
    try {
      const result = await engine.goalAction(p.id, 'set', objective)
      sendJson(res, 201, { ok: true, data: { goal: result?.goal ?? null, startedTurn: !!result?.startedTurn } })
    } catch (err) {
      if (err.code === 'SERVICE_UNAVAILABLE') {
        return sendJson(res, 501, { ok: false, error: `${GOAL_UNAVAILABLE}：antigravity 无长期目标运行时，方向性任务请直接通过 prompt 传递`, code: 'SERVICE_UNAVAILABLE' })
      }
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : 'GOAL_STATE_CONFLICT' })
    }
  })

  router.put('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const rawAction = String(body?.action || '').trim()
    // dsh 兼容别名：edit→replace；pi 同款：无 complete/blocked/disarm 对应操作
    const mapped = { edit: 'replace', replace: 'replace', set: 'set', pause: 'pause', resume: 'resume', clear: 'clear' }[rawAction]
    if (!mapped) {
      return sendJson(res, 400, {
        ok: false,
        error: `action must be one of edit | replace | set | pause | resume | clear（complete/blocked/disarm 无对应：antigravity 无长期目标运行时）`,
        code: 'INVALID_INPUT',
      })
    }
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if ((mapped === 'replace' || mapped === 'set') && !objective) {
      return sendJson(res, 400, { ok: false, error: `${mapped === 'replace' ? 'edit' : 'set'} requires objective`, code: 'INVALID_INPUT' })
    }
    try {
      const result = await engine.goalAction(p.id, mapped, objective || undefined)
      if (mapped === 'clear') {
        return sendJson(res, 200, { ok: true, data: { goal: null, cleared: true } })
      }
      sendJson(res, 200, { ok: true, data: { goal: result?.goal ?? null, startedTurn: !!result?.startedTurn } })
    } catch (err) {
      if (err.code === 'SERVICE_UNAVAILABLE') {
        return sendJson(res, 501, { ok: false, error: `${GOAL_UNAVAILABLE}：antigravity 无长期目标运行时，无对应操作`, code: 'SERVICE_UNAVAILABLE' })
      }
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : 'GOAL_STATE_CONFLICT' })
    }
  })

  // 计划模式：antigravity 原生 plan agent（立即切换生效，禁编辑类工具）；pending 恒 false
  router.get('/sessions/:id/plan', async (_req, res, p) => {
    try {
      const st = engine.modeState?.get?.(p.id)
      let active
      let baseMode
      if (st) {
        active = !!st.planEnabled
        baseMode = st.mode && st.mode !== 'plan' ? st.mode : undefined
      } else {
        const detail = await engine.readSession(p.id)
        active = engine.effectiveMode(p.id) === 'plan'
        const cur = engine.effectiveMode(p.id)
        if (cur && cur !== 'plan') baseMode = cur
      }
      sendJson(res, 200, { ok: true, data: { active, pending: false, baseMode } })
    } catch (err) {
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  router.put('/sessions/:id/plan', async (_req, res, p, _q, body) => {
    if (typeof body?.active !== 'boolean') {
      return sendJson(res, 400, { ok: false, error: 'active (boolean) is required', code: 'INVALID_INPUT' })
    }
    try {
      await engine.setPlanMode(p.id, body.active)
      const st = engine.modeState?.get?.(p.id)
      sendJson(res, 200, {
        ok: true,
        data: {
          active: body.active,
          pending: false,
          transition: 'committed',
          baseMode: st?.mode && st.mode !== 'plan' ? st.mode : (st?.baseMode || undefined),
        },
      })
    } catch (err) {
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  // 压缩：antigravity 原生 POST /api/session/{id}/compact 异步受理（完成时 session.compacted 通知进 ring）
  router.post('/sessions/:id/compact', async (_req, res, p, _q, body) => {
    const instructions = typeof body?.instructions === 'string' && body.instructions.trim() ? body.instructions.trim() : undefined
    try {
      const result = await engine.compactSession(p.id, instructions)
      const state = result?.compact?.state || 'accepted'
      if (state === 'already_running') {
        return sendJson(res, 409, { ok: false, error: 'compaction unavailable: another compaction is active', code: 'COMPACTION_BUSY' })
      }
      sendJson(res, 200, { ok: true, data: { compacted: true, state, response: result?.response } })
    } catch (err) {
      const notFound = String(err.message).toLowerCase().includes('not found')
      sendJson(res, notFound ? 409 : 500, { ok: false, error: err.message, code: notFound ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  // 7. 取消当前轮次（antigravity POST /api/session/{id}/interrupt；空闲为 no-op）
  router.post('/sessions/:id/cancel', async (_req, res, p) => {
    try {
      const result = await engine.stopSession(p.id)
      sendJson(res, 200, { ok: true, data: { cancelled: true, sessionId: p.id, ...(result || {}) } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 8. APP 任务索引登记（zcode 专属能力，缺省关闭 → 501 DISABLED；路由保留防 404）
  router.get('/sessions/:id/app-registration', async (_req, res, p) => {
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex 未开启)', code: 'DISABLED' })
    try {
      const state = await ctx.appTaskIndex.getSessionRegistration(p.id)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...state } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message, code: err.code })
    }
  })

  router.put('/sessions/:id/app-registration', async (_req, res, p) => {
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex 未开启)', code: 'DISABLED' })
    try {
      const result = await ctx.appTaskIndex.registerSession(p.id)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...result } })
    } catch (err) {
      const status = err.code === 'SESSION_NOT_PERSISTED' ? 409
        : err.code === 'APP_INDEX_UNAVAILABLE' ? 503 : 500
      sendJson(res, status, { ok: false, error: err.message, code: err.code || 'APP_INDEX_ERROR' })
    }
  })

  router.delete('/sessions/:id/app-registration', async (_req, res, p) => {
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex 未开启)', code: 'DISABLED' })
    try {
      const result = await ctx.appTaskIndex.unregisterSession(p.id)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...result } })
    } catch (err) {
      const status = err.code === 'APP_INDEX_UNAVAILABLE' ? 503 : 500
      sendJson(res, status, { ok: false, error: err.message, code: err.code || 'APP_INDEX_ERROR' })
    }
  })
}
