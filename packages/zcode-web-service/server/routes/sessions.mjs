// routes/sessions.mjs — 会话管理全套（对齐 dsh-web-service sessions.ts 的路由与形状）
import path from 'node:path'
import os from 'node:os'
import { sendJson } from '../http.mjs'
import { resolveSkillRoot, discoverSkills } from '../util.mjs'
import { MODES } from '../engine.mjs'

/** dsh permission preset 名 → ZCode 权限模式 */
const PERMISSION_PRESET_ALIASES = {
  'danger-full-access': 'yolo',
  'full-access': 'yolo',
  'full': 'yolo',
  'workspace-write': 'build',
  'ask': 'build',
  'read-only': 'plan',
  'plan': 'plan',
}

/** 配置级缺省模型 cfg.defaultModel（"providerId/modelId"）：平台上层未带模型的会话兜底应用 */
function defaultModelRef(cfg) {
  const raw = String(cfg?.defaultModel || '').trim()
  if (!raw) return undefined
  const slash = raw.indexOf('/')
  return slash > 0 ? { providerId: raw.slice(0, slash), modelId: raw.slice(slash + 1) } : undefined
}

function titleOf(s) { return s.title || 'Untitled Session' }
function statusOf(s) { return s.status === 'running' ? 'running' : 'idle' }

/** teamMode 能力位（契约 3.2）：ZCode 无 agentTeams/团队协作会话开关，恒不支持 */
const TEAM_MODE_UNSUPPORTED = { supported: false, applied: false, reason: 'host-not-supported' }
const TEAM_MODE_VIEW = { supported: false }

/** 从事件流折叠会话历史消息（对齐 dsh /sessions/:id/history 的形状） */
function foldHistory(events, maxMessages, beforeSeq) {
  const messages = []
  for (const ev of events) {
    if (beforeSeq !== undefined && typeof ev.seq === 'number' && ev.seq >= beforeSeq) continue
    const t = ev.type
    const p = ev.payload || {}
    if (t === 'turn.started' && typeof p.input === 'string') {
      messages.push({ seq: ev.seq, type: 'user/message', role: 'user', content: p.input, time: ev.timestamp })
    } else if (p && typeof p.content === 'string' && p.stopReason) {
      // 模型单次调用完成的 assistant 消息（session.updated 载荷）
      messages.push({ seq: ev.seq, type: 'assistant/message', role: 'assistant', content: p.content, time: ev.timestamp })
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
    if (ev.type === 'turn.started') turnStarts.add(p.turnNumber ?? ev.seq)
    if (ev.type === 'model_request_started') out.steps += 1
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

export function registerSessionRoutes(router, engine, cfg, ctx) {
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
          eventCount: engine.ring.get(p.id)?.events.length,
          cwd: s.workspace?.workspacePath,
          teamMode: { ...TEAM_MODE_VIEW },
          systemPrompt: await ctx.systemPrompt.status(p.id),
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
            teamMode: { ...TEAM_MODE_VIEW },
            systemPrompt: await ctx.systemPrompt.status(p.id),
          },
        })
      }
      sendJson(res, err.message?.includes('not active') ? 404 : 500, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'NOT_FOUND' : undefined })
    }
  })

  // 3. 创建会话
  router.post('/sessions', async (_req, res, _p, _q, body) => {
    try {
      // 契约 3.1：systemPrompt 先校验再建会话（无效输入 400，不产生孤儿会话）
      const spInput = ctx.systemPrompt.parseCreateInput(body)
      if ('error' in spInput) {
        return sendJson(res, 400, { ok: false, error: spInput.error, code: spInput.code })
      }
      // 缺省目录兜底：defaultWorkspace → 用户主目录（对齐 dsh "留空取 process.cwd()"，
      // 主调度等无 workDir 绑定的调用方建规划会话不再被 400 拒）。
      // ⚠️ 不兜底到服务数据目录：否则无 cwd 会话会把数据目录登记成"工作区"，
      // 在 Web 端导入项目的工作区列表里冒充同名项目（2026-10-18 线上误报）
      const cwd = body?.cwd || body?.workspacePath || body?.workspaceId || cfg.defaultWorkspace || os.homedir()
      if (!cwd) return sendJson(res, 400, { ok: false, error: "Missing required parameter 'cwd'（或 workspacePath/workspaceId）", code: 'BAD_REQUEST' })
      const workspacePath = path.resolve(String(cwd))
      const result = await engine.createSession({
        workspacePath,
        mode: body?.mode && MODES.has(body.mode) ? body.mode
          : body?.permission ? (PERMISSION_PRESET_ALIASES[String(body.permission)] || cfg.defaultMode)
          : cfg.defaultMode,
        // 未显式带模型时优先取配置级 defaultModel（平台上层回退/回落路径共用）
        model: body?.provider && body?.model ? { providerId: body.provider, modelId: body.model } : defaultModelRef(cfg),
        thoughtLevel: body?.reasoningEffort,
      })
      const s = result.session
      // 契约 3.1：建会话后落盘追加段并生成 data.systemPrompt / data.systemPromptApplied
      const { systemPrompt: spView, systemPromptApplied } = await ctx.systemPrompt.applyOnCreate(s.sessionId, spInput)
      sendJson(res, 201, {
        ok: true,
        data: {
          permission: { sessionId: s.sessionId, preset: result.requestedMode, available: [...MODES] },
          sessionId: s.sessionId,
          title: body?.title || titleOf(s) || 'Untitled Session',
          workspaceId: s.workspace?.workspacePath,
          mode: s.mode,
          requestedMode: result.requestedMode,
          systemPrompt: spView,
          systemPromptApplied,
          // 契约 3.2：仅在入参提供 teamMode 时回显（ZCode 恒不支持）
          ...(body?.teamMode !== undefined ? { teamMode: { ...TEAM_MODE_VIEW } } : {}),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 4. 修改会话（标题/模型/推理强度/权限模式）
  router.put('/sessions/:id', async (_req, res, p, _q, body) => {
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'Empty update payload', code: 'BAD_REQUEST' })
    const updates = {}
    try {
      if (body.title !== undefined) {
        // ZCode 会话标题由首轮输入自动生成，协议未暴露重命名
        updates.title = { applied: false, reason: 'zcode-protocol-does-not-support-rename' }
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
          await engine.request('session/setThoughtLevel', { sessionId: p.id, thoughtLevel: String(body.reasoningEffort) })
          updates.thoughtLevel = String(body.reasoningEffort)
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: `setThoughtLevel failed: ${e.message}` })
        }
      }
      if (body.agentPreset !== undefined || body.permission !== undefined) {
        const raw = String(body.agentPreset ?? body.permission ?? '').trim()
        const mode = PERMISSION_PRESET_ALIASES[raw] || (MODES.has(raw) ? raw : undefined)
        if (mode) {
          await engine.setMode(p.id, mode).catch(() => {})
          updates.preset = { id: raw, applied: true, mode }
        } else {
          updates.preset = { id: raw || undefined, applied: false, reason: 'unknown-preset' }
        }
      }
      // 契约 3.2：ZCode 无团队协作会话开关，恒回文档化不支持形状
      if (body.teamMode !== undefined) updates.teamMode = { ...TEAM_MODE_UNSUPPORTED }
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...updates } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. 删除/关闭会话（契约 3.1：连带清理会话级 systemPrompt，幂等、尽力而为）
  router.delete('/sessions/:id', async (_req, res, p) => {
    try {
      const result = await engine.closeSession(p.id)
      await ctx.systemPrompt.purge(p.id)
      sendJson(res, 200, { ok: true, data: { deleted: true, sessionId: p.id, result: result ?? undefined } })
    } catch (e) {
      if (String(e.message).includes('not active')) {
        await ctx.systemPrompt.purge(p.id)
        return sendJson(res, 200, { ok: true, data: { deleted: true, sessionId: p.id } })
      }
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

  // 6.6 任务清单（ZCode session/read 自带 todos）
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
      sendJson(res, 500, { ok: false, error: err?.message || String(err) })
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

  // 6b. 运行权限（映射到 ZCode 权限模式）
  router.get('/sessions/:id/permission', async (_req, res, p) => {
    try {
      const detail = await engine.readSession(p.id)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          preset: engine.effectiveMode(p.id) || detail?.settings?.permission?.mode || detail?.session?.mode || 'unknown',
          sandbox: undefined,
          approval: undefined,
          available: [...MODES],
        },
      })
    } catch (err) {
      sendJson(res, err.message?.includes('not active') ? 404 : 500, { ok: false, error: err.message })
    }
  })

  router.put('/sessions/:id/permission', async (_req, res, p, _q, body) => {
    const preset = String(body?.preset || '').trim()
    if (!preset) return sendJson(res, 400, { ok: false, error: 'preset is required', code: 'BAD_REQUEST' })
    const mode = PERMISSION_PRESET_ALIASES[preset] || (MODES.has(preset) ? preset : undefined)
    if (!mode) return sendJson(res, 400, { ok: false, error: `unknown preset "${preset}" (available: plan/build/edit/yolo/guarded/auto + dsh aliases)`, code: 'UNKNOWN_PRESET' })
    try {
      await engine.setMode(p.id, mode)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, preset, mode: mode, effectiveMode: engine.effectiveMode(p.id), available: [...MODES] } })
    } catch (err) {
      sendJson(res, err.message?.includes('not active') ? 404 : 500, { ok: false, error: err.message })
    }
  })

  // 6c. 会话协作（对齐 dsh-web-service collaboration.ts：目标 / 计划模式 / 压缩）
  //     ZCode 原生协议：session/goal（show|set|replace|pause|resume|clear）、
  //     session/setMode 的 plan 开关、session/compact（异步受理）。

  // 目标视图：session/read 快照里的 target 字段（无目标为 null）
  const goalViewOf = detail => detail?.session?.target ?? null

  router.get('/sessions/:id/goal', async (_req, res, p) => {
    try {
      const detail = await engine.readSessionActive(p.id)
      sendJson(res, 200, { ok: true, data: { goal: goalViewOf(detail) } })
    } catch (err) {
      sendJson(res, err.message?.includes('not active') ? 409 : 500, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  router.post('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if (!objective) return sendJson(res, 400, { ok: false, error: 'objective is required', code: 'INVALID_INPUT' })
    // ZCode 目标由运行时按 token 预算/迭代自动推进，maxGoalRounds 无法从 API 设置
    try {
      const result = await engine.goalAction(p.id, 'set', objective)
      sendJson(res, 201, { ok: true, data: { goal: goalViewOf(result?.snapshot), response: result?.response, startedTurn: !!result?.startedTurn } })
    } catch (err) {
      sendJson(res, 409, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : 'GOAL_STATE_CONFLICT' })
    }
  })

  router.put('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const rawAction = String(body?.action || '').trim()
    // dsh 兼容别名：edit→replace；show 复用 GET；ZCode 无 complete/blocked/disarm
    // （目标完成/受阻由运行时验证驱动，REST 无法人工标记）
    const mapped = { edit: 'replace', replace: 'replace', set: 'set', pause: 'pause', resume: 'resume', clear: 'clear' }[rawAction]
    if (!mapped) {
      return sendJson(res, 400, {
        ok: false,
        error: `action must be one of edit | replace | set | pause | resume | clear（complete/blocked/disarm 在 ZCode 目标运行时中无对应操作）`,
        code: 'INVALID_INPUT',
      })
    }
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if ((mapped === 'replace' || mapped === 'set') && !objective) {
      return sendJson(res, 400, { ok: false, error: `${mapped === 'replace' ? 'edit' : 'set'} requires objective`, code: 'INVALID_INPUT' })
    }
    try {
      if (mapped === 'clear') {
        const prior = goalViewOf(await engine.readSessionActive(p.id))
        const result = await engine.goalAction(p.id, 'clear')
        return sendJson(res, 200, { ok: true, data: { goal: null, cleared: prior ?? true, response: result?.response } })
      }
      const result = await engine.goalAction(p.id, mapped, objective || undefined)
      sendJson(res, 200, { ok: true, data: { goal: goalViewOf(result?.snapshot), response: result?.response, startedTurn: !!result?.startedTurn } })
    } catch (err) {
      sendJson(res, 409, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : 'GOAL_STATE_CONFLICT' })
    }
  })

  // 计划模式：ZCode 中是叠加在基础模式上的开关；转换立即生效（无排队），pending 恒 false
  router.get('/sessions/:id/plan', async (_req, res, p) => {
    try {
      const st = engine.modeState.get(p.id)
      let active
      let baseMode
      if (st) {
        active = !!st.planEnabled
        baseMode = st.mode && st.mode !== 'plan' ? st.mode : undefined
      } else {
        const detail = await engine.readSessionActive(p.id)
        active = detail?.session?.mode === 'plan'
        if (detail?.session?.mode && detail.session.mode !== 'plan') baseMode = detail.session.mode
      }
      sendJson(res, 200, { ok: true, data: { active, pending: false, baseMode } })
    } catch (err) {
      sendJson(res, err.message?.includes('not active') ? 409 : 500, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  router.put('/sessions/:id/plan', async (_req, res, p, _q, body) => {
    if (typeof body?.active !== 'boolean') {
      return sendJson(res, 400, { ok: false, error: 'active (boolean) is required', code: 'INVALID_INPUT' })
    }
    try {
      const st = engine.modeState.get(p.id)
      const already = st ? (st.planEnabled === body.active) : false
      if (!already) await engine.setPlanMode(p.id, body.active)
      // setMode 已 await 确认；session.updated 事件异步到达，回显以请求为准，baseMode 尽力而为
      const cur = engine.modeState.get(p.id)
      sendJson(res, 200, {
        ok: true,
        data: {
          active: body.active,
          pending: false,
          transition: already ? 'noop' : 'committed',
          baseMode: cur?.mode && cur.mode !== 'plan' ? cur.mode : undefined,
        },
      })
    } catch (err) {
      sendJson(res, err.message?.includes('not active') ? 409 : 500, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  // 压缩：session/compact 异步受理（accepted=已排队执行；already_running=已有压缩进行中）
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
      sendJson(res, err.message?.includes('not active') ? 409 : 500, { ok: false, error: err.message, code: err.message?.includes('not active') ? 'SESSION_NOT_LIVE' : undefined })
    }
  })

  // 7. 取消当前轮次
  router.post('/sessions/:id/cancel', async (_req, res, p) => {
    try {
      let result
      try {
        result = await engine.stopSession(p.id)
      } catch (e) {
        if (!String(e.message).includes('not active')) throw e
        result = { stopped: true, alreadyIdle: true }
      }
      sendJson(res, 200, { ok: true, data: { cancelled: true, sessionId: p.id, ...(result || {}) } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 8. APP 任务索引登记（让本会话显示在 ZCode APP 侧栏的项目节点下）
  //    GET 查询状态 · PUT 登记/刷新（幂等，未落库会话报错） · DELETE 摘除
  router.get('/sessions/:id/app-registration', async (_req, res, p) => {
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex=false)', code: 'DISABLED' })
    try {
      const state = await ctx.appTaskIndex.getSessionRegistration(p.id)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...state } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message, code: err.code })
    }
  })

  router.put('/sessions/:id/app-registration', async (_req, res, p) => {
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex=false)', code: 'DISABLED' })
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
    if (!ctx.appTaskIndex) return sendJson(res, 501, { ok: false, error: 'app task index registration disabled (config.appTaskIndex=false)', code: 'DISABLED' })
    try {
      const result = await ctx.appTaskIndex.unregisterSession(p.id)
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...result } })
    } catch (err) {
      const status = err.code === 'APP_INDEX_UNAVAILABLE' ? 503 : 500
      sendJson(res, status, { ok: false, error: err.message, code: err.code || 'APP_INDEX_ERROR' })
    }
  })
}
