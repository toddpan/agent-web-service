// routes/sessions.mjs — 会话管理全套（对齐 dsh-web-service sessions.ts 的路由与形状）
// 引擎差异：pi RPC 一进程一会话，会话按需复活（spawn --session 恢复磁盘会话）。
import path from 'node:path'
import os from 'node:os'
import { sendJson } from '../http.mjs'
import { resolveSkillRoot, discoverSkills } from '../util.mjs'
import { MODES, SessionError, foldHistory, foldStats } from '../engine.mjs'

/** dsh permission preset 名 → pi 工具模式 */
const PERMISSION_PRESET_ALIASES = {
  'danger-full-access': 'yolo',
  'full-access': 'yolo',
  'full': 'yolo',
  'workspace-write': 'build',
  'ask': 'ask',
  'read-only': 'read-only',
  'plan': 'plan',
}

const NOT_ACTIVE_RE = /not active/

function titleOf(s) { return s.title || 'Untitled Session' }
function statusOf(s) { return s.status === 'running' ? 'running' : 'idle' }

/** teamMode 能力位（契约 3.2）：pi 无 agentTeams/团队协作会话开关，恒不支持 */
const TEAM_MODE_UNSUPPORTED = { supported: false, applied: false, reason: 'host-not-supported' }
const TEAM_MODE_VIEW = { supported: false }

/** goal 降级文案（契约 2 节 degraded：宿主无目标运行时 → 501 SERVICE_UNAVAILABLE） */
const GOAL_UNAVAILABLE = 'goals service unavailable on this host'

/** 防御性排序键（对齐 dsh-web-service 0.8.1）：最近活动时间降序，时间戳取 updatedAt || lastActivityAt || createdAt，
 * 兼容 epoch 毫秒数与 ISO 字符串两种形态；无法解析视为最旧（0）。 */
function tsOf(s) {
  const raw = s.updatedAt || s.lastActivityAt || s.createdAt
  if (typeof raw === 'number') return raw
  const t = raw ? Date.parse(String(raw)) : NaN
  return Number.isNaN(t) ? 0 : t
}

export function registerSessionRoutes(router, engine, cfg, ctx) {
  const notFound = (res, msg) => sendJson(res, 404, { ok: false, error: msg || 'session not found', code: 'NOT_FOUND' })

  // 1. 会话列表（?search= &workspaceId= &limit= &includeArchived=）
  router.get('/sessions', async (_req, res, _p, query) => {
    try {
      let list = await engine.listSessions({
        includeArchived: query.includeArchived !== 'false',
        includePiOnly: query.includePiOnly === 'true' || query.manageAll === 'true',
        limit: query.limit ? Number(query.limit) : undefined,
      })
      if (query.search?.trim()) {
        const kw = query.search.trim().toLowerCase()
        list = list.filter(s => (s.title || '').toLowerCase().includes(kw) || String(s.sessionId).toLowerCase().includes(kw))
      }
      if (query.workspaceId) list = list.filter(s => s.workspace?.workspacePath === query.workspaceId)
      // 防御性排序：按最近活动时间降序（新的在前）；引擎已排过，此处兜底路由侧再次保证
      list.sort((a, b) => tsOf(b) - tsOf(a))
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
      const ses = engine.get(p.id)
      const meta = engine.registry.get(p.id)
      if (ses) {
        const state = ses.state || {}
        return sendJson(res, 200, {
          ok: true,
          data: {
            id: p.id,
            title: meta?.title || ses.firstUserText ? (meta?.title || String(ses.firstUserText || '').slice(0, 80) || 'Untitled Session') : 'Untitled Session',
            createdAt: meta?.createdAt,
            updatedAt: Date.now(),
            workspaceId: ses.workDir,
            cwd: ses.workDir,
            status: state.isStreaming ? 'running' : 'idle',
            model: state.model ? { provider: state.model.provider, model: state.model.id, reasoningEffort: state.thinkingLevel } : undefined,
            mode: meta?.requestedMode,
            effectiveMode: engine.effectiveMode(p.id),
            piSessionId: state.sessionId,
            piSessionFile: state.sessionFile,
            pid: ses.child?.pid,
            eventCount: ses.ring.length,
            // 契约 3.2/3.1：teamMode 恒出现；systemPrompt 元数据（不回全文）
            teamMode: { ...TEAM_MODE_VIEW },
            systemPrompt: await ctx.systemPrompt.status(p.id),
          },
        })
      }
      // 未活跃：查注册表（磁盘会话），给出可恢复信息
      const found = await engine.listSessions({}).catch(() => [])
      const s = found.find(x => x.sessionId === p.id)
      if (s) {
        return sendJson(res, 200, {
          ok: true,
          data: {
            id: p.id, title: titleOf(s), createdAt: s.createdAt, updatedAt: s.updatedAt,
            workspaceId: s.workspace?.workspacePath, cwd: s.workspace?.workspacePath,
            status: 'idle', piSessionId: s.piSessionId, sessionFile: s.sessionFile,
            note: '会话进程已回收；prompt 时会自动从磁盘会话恢复',
            // 契约 3.2/3.1：字段恒出现（与活跃路径同形）
            teamMode: { ...TEAM_MODE_VIEW },
            systemPrompt: await ctx.systemPrompt.status(p.id),
          },
        })
      }
      return notFound(res, `Session '${p.id}' not found`)
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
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
      // 缺省目录兜底：defaultWorkspace → 用户主目录（对齐 dsh "留空取 process.cwd()"）
      // ⚠️ 不兜底到服务数据目录：否则无 cwd 会话会把数据目录登记成"工作区"
      const raw = body?.cwd || body?.workspacePath || body?.workspaceId || cfg.defaultWorkspace || os.homedir()
      if (!raw || String(raw).trim() === '') {
        return sendJson(res, 400, { ok: false, error: "Missing required parameter 'cwd'（或 workspacePath/workspaceId）", code: 'BAD_REQUEST' })
      }
      // 显式带 sessionId：视为「恢复/继续既有会话」（httpId / pi 磁盘会话 id / 会话文件路径均可）。
      // 恢复失败（找不到或磁盘上无匹配）则报 400，不静默开新会话。
      const resumeTarget = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
      if (resumeTarget) {
        const ses2 = await engine.resumeSession({ sessionId: resumeTarget })
        const meta2 = engine.registry.get(ses2.httpId) || {}
        return sendJson(res, 200, {
          ok: true,
          data: {
            permission: { sessionId: ses2.httpId, preset: meta2.requestedMode || cfg.defaultMode, available: [...MODES] },
            sessionId: ses2.httpId,
            title: meta2.title || 'Continued Session',
            workspaceId: ses2.workDir,
            cwd: ses2.workDir,
            mode: meta2.requestedMode || cfg.defaultMode,
            requestedMode: meta2.requestedMode || cfg.defaultMode,
            piSessionId: ses2.state?.sessionId,
            piSessionFile: ses2.state?.sessionFile,
            resumed: true,
            ...(body?.teamMode !== undefined ? { teamMode: { ...TEAM_MODE_VIEW } } : {}),
          },
        })
      }
      const workDir = path.resolve(String(raw))
      const presetRaw = body?.permission || body?.agentPreset
      const requestedMode = body?.mode && MODES.has(body.mode) ? body.mode
        : presetRaw ? (PERMISSION_PRESET_ALIASES[String(presetRaw)] || undefined)
        : cfg.defaultMode
      const ses = await engine.createSession({
        cwd: workDir,
        title: typeof body?.title === 'string' ? body.title : undefined,
        provider: typeof body?.provider === 'string' && body.provider ? body.provider : cfg.defaultModel?.providerId,
        model: typeof body?.model === 'string' && body.model ? body.model : cfg.defaultModel?.modelId,
        reasoningEffort: body?.reasoningEffort,
        permission: requestedMode,
        sessionId: typeof body?.sessionId === 'string' ? body.sessionId : undefined,
      })
      // ses 为 PiSession 包装（startSession 统一返回）；requestedMode 参照路由入参
      // 契约 3.1：建会话后落盘追加段并生成 data.systemPrompt / data.systemPromptApplied
      const { systemPrompt: spView, systemPromptApplied } = await ctx.systemPrompt.applyOnCreate(ses.httpId, spInput)
      sendJson(res, 201, {
        ok: true,
        data: {
          permission: { sessionId: ses.httpId, preset: requestedMode, available: [...MODES] },
          sessionId: ses.httpId,
          title: typeof body?.title === 'string' && body.title.trim() ? body.title.trim() : 'Untitled Session',
          workspaceId: workDir,
          cwd: workDir,
          mode: requestedMode,
          requestedMode,
          systemPrompt: spView,
          systemPromptApplied,
          // 契约 3.2：仅在入参提供 teamMode 时回显（pi 恒不支持）
          ...(body?.teamMode !== undefined ? { teamMode: { ...TEAM_MODE_VIEW } } : {}),
        },
      })
    } catch (err) {
      if (err instanceof SessionError && err.code === 'BAD_WORKSPACE') {
        return sendJson(res, 400, { ok: false, error: err.message, code: 'BAD_REQUEST' })
      }
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 4. 修改会话（标题/模型/推理强度/权限模式）
  router.put('/sessions/:id', async (_req, res, p, _q, body) => {
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'Empty update payload', code: 'BAD_REQUEST' })
    const updates = {}
    try {
      if (body.title !== undefined) {
        if (typeof body.title !== 'string' || !body.title.trim()) {
          return sendJson(res, 400, { ok: false, error: 'title must be a non-empty string', code: 'BAD_REQUEST' })
        }
        try {
          const ses = engine.get(p.id)
          // 标题随会话持久化（最后一次 set_session_name 生效）；未活跃会话仅改注册表
          if (ses) await ses.request('set_session_name', { name: body.title.trim() }, 15_000)
        } catch { /* 尽力而为：注册表里一定生效 */ }
        const meta = engine.registry.get(p.id)
        if (meta) { meta.title = body.title.trim(); meta.updatedAt = Date.now(); engine.saveRegistry() }
        updates.title = { applied: true, title: body.title.trim() }
      }
      if (body.provider && body.model) {
        try {
          const ses = engine.get(p.id)
          if (!ses) return notFound(res, `session '${p.id}' not active`)
          await ses.request('set_model', { provider: body.provider, id: body.model }, 15_000)
          await ses.request('get_state').then(st => Object.assign(ses.state, st)).catch(() => {})
          const meta = engine.registry.get(p.id)
          if (meta) meta.model = body.model
          updates.model = { provider: body.provider, model: body.model }
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: `setModel failed: ${e.message}` })
        }
      } else if (body.reasoningEffort) {
        try {
          const ses = engine.get(p.id)
          if (!ses) return notFound(res, `session '${p.id}' not active`)
          await ses.request('set_thinking_level', { level: String(body.reasoningEffort) }, 15_000)
          updates.reasoningEffort = String(body.reasoningEffort)
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: `setThinkingLevel failed: ${e.message}`, code: 'INVALID_INPUT' })
        }
      }
      if (body.agentPreset !== undefined || body.permission !== undefined) {
        const raw = String(body.agentPreset ?? body.permission ?? '').trim()
        const mode = PERMISSION_PRESET_ALIASES[raw] || (MODES.has(raw) ? raw : undefined)
        if (mode && engine.isActive(p.id)) {
          // pi 工具集在 spawn 时定型 → 切权限模式需重启会话进程（自动完成：abort→kill→--session 恢复）
          try {
            const ses = engine.require(p.id)
            await ses.request('abort', {}, 10_000).catch(() => {})
            const meta = engine.registry.get(p.id) || {}
            engine.sessions.delete(p.id)
            ses.kill()
            await engine.startSession({
              httpId: p.id, cwd: meta.cwd, title: meta.title, provider: meta.provider, model: meta.model,
              thinking: meta.thinking || body.reasoningEffort, requestedMode: mode,
              resumeFile: ses.state.sessionFile,
            })
            updates.preset = { id: raw, applied: true, mode, restarted: true }
          } catch (e) {
            return sendJson(res, 500, { ok: false, error: `permission switch failed (session restart): ${e.message}` })
          }
        } else if (mode) {
          const meta = engine.registry.get(p.id)
          if (meta) meta.requestedMode = mode
          updates.preset = { id: raw, applied: true, mode, deferred: '将在下次会话恢复时生效' }
        } else {
          updates.preset = { id: raw || undefined, applied: false, reason: 'unknown-preset' }
        }
      }
      // 契约 3.2：pi 无团队协作会话开关，恒回文档化不支持形状
      if (body.teamMode !== undefined) updates.teamMode = { ...TEAM_MODE_UNSUPPORTED }
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...updates } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. 删除/关闭会话（关闭 pi 子进程 + 从本服务索引摘除；pi 磁盘会话文件保留。
  //    契约 3.1：连带清理会话级 systemPrompt，幂等、尽力而为）
  router.delete('/sessions/:id', async (_req, res, p) => {
    try {
      await engine.closeSession(p.id)
      await ctx.systemPrompt.purge(p.id)
      sendJson(res, 200, { ok: true, data: { deleted: true, sessionId: p.id } })
    } catch {
      await ctx.systemPrompt.purge(p.id)
      sendJson(res, 200, { ok: true, data: { deleted: true, sessionId: p.id } })
    }
  })

  // 6. 会话历史（?maxMessages= &beforeSeq=）
  router.get('/sessions/:id/history', async (_req, res, p, query) => {
    try {
      const ses = await ctx.getOrResume(engine, p.id)
      const maxMessages = query.maxMessages ? parseInt(query.maxMessages, 10) : 50
      const beforeSeq = query.beforeSeq !== undefined ? parseInt(query.beforeSeq, 10) : undefined
      const folded = await foldHistory(ses, maxMessages, beforeSeq)
      // totalEvents = 进程内事件环形缓冲长度（dsh 家族形状字段；磁盘历史不经事件流）
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, ...folded, totalEvents: ses.ring.length } })
    } catch (err) {
      if (NOT_ACTIVE_RE.test(err.message) || err.message?.includes('not found')) return notFound(res, err.message)
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 6.5 会话统计
  router.get('/sessions/:id/stats', async (_req, res, p) => {
    try {
      const ses = await ctx.getOrResume(engine, p.id)
      const stats = await foldStats(ses)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          ...stats,
          billedInputTokens: stats.usage.inputTokens + stats.usage.cacheReadTokens + stats.usage.cacheWriteTokens,
        },
      })
    } catch (err) {
      if (NOT_ACTIVE_RE.test(err.message) || err.message?.includes('not found')) return notFound(res, err.message)
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 6.6 任务清单（pi 无 todo 工具/运行时：返回空清单保持形状）
  router.get('/sessions/:id/todos', async (_req, res, p) => {
    try {
      engine.get(p.id) || await engine.resumeSession({ sessionId: p.id }).catch(() => { throw new SessionError(`session '${p.id}' not active`, 'SESSION_NOT_ACTIVE') })
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          todos: [],
          updatedAt: null,
          turnStartedAt: null,
          turnEndedAt: null,
          lastEventAt: null,
          running: engine.get(p.id)?.state?.isStreaming === true,
          elapsedMs: 0,
          turns: 0,
          counts: { completed: 0, inProgress: 0, pending: 0 },
          serverTime: Date.now(),
          note: 'pi 无 todo 运行时；清单恒为空',
        },
      })
    } catch (err) {
      if (NOT_ACTIVE_RE.test(err.message)) return notFound(res, err.message)
      sendJson(res, 500, { ok: false, error: err?.message || String(err) })
    }
  })

  // 6.7 会话作用域技能目录（?root= &cwd= &search=）
  router.get('/sessions/:id/skills', async (_req, res, p, query) => {
    try {
      let cwd = engine.sessionCwd(p.id)
      if (!cwd && engine.isActive(p.id)) cwd = engine.get(p.id).workDir
      if (!cwd) cwd = query.cwd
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

  // 6b. 运行权限（映射为 pi 会话工具白名单；danger-full-access 等 = 全部默认工具）
  router.get('/sessions/:id/permission', async (_req, res, p) => {
    try {
      const active = engine.isActive(p.id)
      if (!active) return notFound(res, `session '${p.id}' not active`)
      sendJson(res, 200, {
        ok: true,
        data: {
          sessionId: p.id,
          preset: engine.effectiveMode(p.id) || 'default',
          sandbox: undefined,
          approval: undefined,
          available: [...MODES],
          note: 'pi 的权限语义=工具白名单（read-only→只读工具集；其余=默认全工具；切换会重启会话进程恢复磁盘状态）',
        },
      })
    } catch (err) {
      sendJson(res, NOT_ACTIVE_RE.test(err.message) ? 404 : 500, { ok: false, error: err.message })
    }
  })

  router.put('/sessions/:id/permission', async (_req, res, p, _q, body) => {
    const preset = String(body?.preset || '').trim()
    if (!preset) return sendJson(res, 400, { ok: false, error: 'preset is required', code: 'BAD_REQUEST' })
    const mode = PERMISSION_PRESET_ALIASES[preset] || (MODES.has(preset) ? preset : undefined)
    if (!mode) {
      return sendJson(res, 400, { ok: false, error: `unknown preset "${preset}" (available: yolo/build/edit/auto/ask/read-only/plan + dsh aliases danger-full-access/workspace-write/full-access/full)`, code: 'UNKNOWN_PRESET' })
    }
    try {
      if (engine.isActive(p.id)) {
        const ses = engine.require(p.id)
        await ses.request('abort', {}, 10_000).catch(() => {})
        const meta = engine.registry.get(p.id) || {}
        engine.sessions.delete(p.id)
        ses.kill()
        await engine.startSession({
          httpId: p.id, cwd: meta.cwd, title: meta.title, provider: meta.provider, model: meta.model,
          thinking: meta.thinking, requestedMode: mode, resumeFile: ses.state.sessionFile,
        })
      } else {
        const meta = engine.registry.get(p.id)
        if (meta) meta.requestedMode = mode
      }
      sendJson(res, 200, { ok: true, data: { sessionId: p.id, preset, mode, effectiveMode: mode, available: [...MODES] } })
    } catch (err) {
      sendJson(res, NOT_ACTIVE_RE.test(err.message) ? 404 : 500, { ok: false, error: err.message })
    }
  })

  // 6c. 长期目标（契约 2 节 degraded：pi 无目标运行时 → 501 SERVICE_UNAVAILABLE，
  //     绝不 404；入参校验先行保证 400 INVALID_INPUT 形状）
  router.get('/sessions/:id/goal', async (_req, res, p) => {
    if (!sessionKnown(engine, p.id)) {
      return sendJson(res, 409, { ok: false, error: `session '${p.id}' not live`, code: 'SESSION_NOT_LIVE' })
    }
    sendJson(res, 200, { ok: true, data: { goal: null } })
  })

  router.post('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if (!objective) return sendJson(res, 400, { ok: false, error: 'objective is required', code: 'INVALID_INPUT' })
    if (!sessionKnown(engine, p.id)) {
      return sendJson(res, 409, { ok: false, error: `session '${p.id}' not live`, code: 'SESSION_NOT_LIVE' })
    }
    sendJson(res, 501, {
      ok: false,
      error: `${GOAL_UNAVAILABLE}：pi 无长期目标运行时，方向性任务请直接通过 prompt 传递`,
      code: 'SERVICE_UNAVAILABLE',
    })
  })

  router.put('/sessions/:id/goal', async (_req, res, p, _q, body) => {
    const rawAction = String(body?.action || '').trim()
    // dsh 兼容别名：edit→replace（show 复用 GET）；pi 无 complete/blocked/disarm 对应操作
    const mapped = { edit: 'replace', replace: 'replace', set: 'set', pause: 'pause', resume: 'resume', clear: 'clear' }[rawAction]
    if (!mapped) {
      return sendJson(res, 400, {
        ok: false,
        error: 'action must be one of edit | replace | set | pause | resume | clear（complete/blocked/disarm 在 pi 目标运行时中无对应操作）',
        code: 'INVALID_INPUT',
      })
    }
    const objective = typeof body?.objective === 'string' ? body.objective.trim() : ''
    if ((mapped === 'replace' || mapped === 'set') && !objective) {
      return sendJson(res, 400, { ok: false, error: `${mapped === 'replace' ? 'edit' : 'set'} requires objective`, code: 'INVALID_INPUT' })
    }
    if (!sessionKnown(engine, p.id)) {
      return sendJson(res, 409, { ok: false, error: `session '${p.id}' not live`, code: 'SESSION_NOT_LIVE' })
    }
    sendJson(res, 501, {
      ok: false,
      error: `${GOAL_UNAVAILABLE}：pi 无长期目标运行时，无对应操作`,
      code: 'SERVICE_UNAVAILABLE',
    })
  })

  // 计划模式（pi 无 plan 叠加模式：查询恒 false；PUT 回显入参并文档化降级 supported:false，
  // 只读规划可用 read-only 权限模式替代）
  router.get('/sessions/:id/plan', async (_req, res, p) => {
    if (!sessionKnown(engine, p.id)) {
      return sendJson(res, 409, { ok: false, error: `session '${p.id}' not live`, code: 'SESSION_NOT_LIVE' })
    }
    sendJson(res, 200, {
      ok: true,
      data: { active: false, pending: false, baseMode: engine.effectiveMode(p.id), note: 'pi 无 plan 叠加模式；如需只读规划，把 permission 切到 read-only' },
    })
  })

  router.put('/sessions/:id/plan', async (_req, res, p, _q, body) => {
    if (typeof body?.active !== 'boolean') {
      return sendJson(res, 400, { ok: false, error: 'active (boolean) is required', code: 'INVALID_INPUT' })
    }
    if (!sessionKnown(engine, p.id)) {
      return sendJson(res, 409, { ok: false, error: `session '${p.id}' not live`, code: 'SESSION_NOT_LIVE' })
    }
    if (body.active) {
      // 文档化降级形状（契约 2 节 degraded：2xx + supported:false）：active 如实回显为请求值，
      // 但 supported:false + note 说明 pi 无叠加模式，未产生任何模式切换
      return sendJson(res, 200, {
        ok: true,
        data: {
          active: true, pending: false, supported: false,
          baseMode: engine.effectiveMode(p.id),
          note: 'pi 无 plan 叠加模式，未切换（如需只读规划，把 permission 切到 read-only）',
        },
      })
    }
    sendJson(res, 200, { ok: true, data: { active: false, pending: false, transition: 'noop', baseMode: engine.effectiveMode(p.id) } })
  })

  // 压缩：pi compact 同步执行（等完成后返回摘要）
  router.post('/sessions/:id/compact', async (_req, res, p, _q, body) => {
    try {
      const ses = engine.isActive(p.id) ? engine.get(p.id) : await engine.resumeSession({ sessionId: p.id })
      if (ses.state.isStreaming) {
        return sendJson(res, 409, { ok: false, error: 'compaction unavailable: a turn is active', code: 'COMPACTION_BUSY' })
      }
      // pi 1.5.0 compact 指令的自定义提示词参数名为 customInstructions（rpc-commands.md；
      // 0.3.x 误传 prompt 会被 pi 静默忽略——此处修正）
      const params = typeof body?.instructions === 'string' && body.instructions.trim() ? { customInstructions: body.instructions.trim() } : {}
      await ses.request('compact', params, 300_000)
      sendJson(res, 200, { ok: true, data: { compacted: true, state: 'completed' } })
    } catch (err) {
      if (NOT_ACTIVE_RE.test(err.message)) return sendJson(res, 409, { ok: false, error: err.message, code: 'SESSION_NOT_LIVE' })
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 7. 取消当前轮次
  router.post('/sessions/:id/cancel', async (_req, res, p) => {
    try {
      const ses = engine.isActive(p.id) ? engine.get(p.id) : await engine.resumeSession({ sessionId: p.id }).catch(() => null)
      if (!ses) return sendJson(res, 200, { ok: true, data: { cancelled: true, sessionId: p.id, alreadyIdle: true, note: '会话进程未运行，本轮无活动任务' } })
      let stopped = false
      if (ses.state.isStreaming) {
        await ses.request('abort', {}, 10_000)
        stopped = true
      }
      sendJson(res, 200, { ok: true, data: { cancelled: true, sessionId: p.id, stopped, alreadyIdle: !stopped } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 8. APP 任务索引登记（pi-web-service 无 dsh APP 索引：保持形状，501）
  router.get('/sessions/:id/app-registration', async (_req, res, p) => {
    sendJson(res, 501, { ok: false, error: 'app task index registration not supported by pi-web-service', code: 'DISABLED' })
  })
  router.put('/sessions/:id/app-registration', async (_req, res, p) => {
    sendJson(res, 501, { ok: false, error: 'app task index registration not supported by pi-web-service', code: 'DISABLED' })
  })
  router.delete('/sessions/:id/app-registration', async (_req, res, p) => {
    sendJson(res, 501, { ok: false, error: 'app task index registration not supported by pi-web-service', code: 'DISABLED' })
  })

  /** 会话是否已知（活跃或注册表登记过）：goal/plan 的 409 判定用 */
  function sessionKnown(engine_, id) {
    return engine_.isActive(id) || engine_.registry.has(id)
  }
}
