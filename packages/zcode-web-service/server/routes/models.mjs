// routes/models.mjs — 模型目录 / 提供方 / 预设 / 设置（对齐 dsh models.ts 的路由与形状）
import { sendJson } from '../http.mjs'
import { MODES } from '../engine.mjs'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

/** 从模型目录提取 provider id 列表（/system/status 的 providers 字段用，去重保序） */
export async function providersFromCatalog(engine) {
  const { available } = await engine.modelCatalog()
  const seen = new Set()
  const out = []
  for (const m of available || []) {
    const ref = m.ref || m
    const id = ref?.providerId
    if (typeof id === 'string' && id && !seen.has(id)) { seen.add(id); out.push(id) }
  }
  return out
}

export function registerModelRoutes(router, engine, cfg, ctx) {
  // 1. 模型列表（来自目录会话的 settings.model.available；id 在 ref 字段下）
  router.get('/models', async (_req, res) => {
    try {
      const { available, current } = await engine.modelCatalog()
      const models = (available || []).map(m => {
        const ref = m.ref || m
        return {
          id: ref.modelId,
          provider: ref.providerId,
          name: m.label || ref.modelId,
          contextLimit: m.contextWindow,
          reasoning: m.reasoning ? {
            efforts: (m.reasoning.levels || []).map(l => ({ id: l.value, name: l.label })),
            defaultEffort: m.reasoning.defaultLevel,
          } : undefined,
          isDefault: current && ref.providerId === current.providerId && ref.modelId === current.modelId,
        }
      })
      const defaultSelection = current ? { provider: current.providerId, model: current.modelId, reasoningEffort: current.options?.reasoningLevel } : undefined
      // 契约 3.2：ZCode 无 agentTeams/团队协作能力，恒 false（dsh 0.8.0 字段）
      sendJson(res, 200, { ok: true, data: { defaultModel: defaultSelection, models, teamModeSupported: false } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 2. 全局默认模型（目录会话视角的 current；ZCode 的全局默认由桌面端管理）
  router.get('/models/default', async (_req, res) => {
    try {
      const { current } = await engine.modelCatalog()
      if (!current) return sendJson(res, 503, { ok: false, error: 'model selection unavailable', code: 'SERVICE_UNAVAILABLE' })
      sendJson(res, 200, { ok: true, data: { provider: current.providerId, model: current.modelId, reasoningEffort: current.options?.reasoningLevel } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 3. 修改全局默认模型：ZCode 协议未暴露全局默认（会话级请用 PUT /sessions/:id）
  router.put('/models/default', async (_req, res, _p, _q, body) => {
    if (!body || !body.provider || !body.model) {
      return sendJson(res, 400, { ok: false, error: "Missing required fields 'provider' and 'model'", code: 'BAD_REQUEST' })
    }
    sendJson(res, 501, {
      ok: false,
      error: "ZCode 全局默认模型由桌面端管理，本服务不提供修改；会话级模型请用 PUT /sessions/:id {provider, model}，或 chat/completions 的 model='provider/model'",
      code: 'NOT_SUPPORTED',
    })
  })

  // 4. 提供方列表
  router.get('/providers', async (_req, res) => {
    try {
      const { available } = await engine.modelCatalog()
      const byProvider = new Map()
      for (const m of available || []) {
        const ref = m.ref || m
        if (!byProvider.has(ref.providerId)) byProvider.set(ref.providerId, { id: ref.providerId, displayName: m.providerLabel || ref.providerId, models: [] })
        byProvider.get(ref.providerId).models.push(ref.modelId)
      }
      sendJson(res, 200, { ok: true, data: [...byProvider.values()] })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. Agent 预设（ZCode 无 agentPresets：返回空列表保持形状）
  router.get('/presets', async (_req, res) => {
    sendJson(res, 200, { ok: true, data: { presets: [] } })
  })

  // 6. 服务设置视图（只暴露非敏感字段；ZCode 桌面端设置不经本服务）
  router.get('/settings', async (_req, res) => {
    sendJson(res, 200, {
      ok: true,
      data: {
        service: {
          port: cfg.port,
          bind: cfg.bind,
          allowRemote: Boolean(cfg.allowRemote),
          defaultMode: cfg.defaultMode,
          defaultWorkspace: cfg.defaultWorkspace,
          corsOrigins: cfg.corsOrigins,
          zcodeCli: cfg.zcodeCli,
          customSkillDirs: cfg.customSkillDirs || [],
        },
      },
    })
  })

  // 7. 更新服务设置（仅 web-service 命名空间的安全子集；port/bind 改后需重启）
  router.patch('/settings/:namespace', async (_req, res, p, _q, body) => {
    if (p.namespace !== 'service' && p.namespace !== 'web-service') {
      return sendJson(res, 404, { ok: false, error: `Unknown settings namespace: ${p.namespace}（本服务仅支持 web-service）`, code: 'NOT_FOUND' })
    }
    if (!body || typeof body !== 'object') return sendJson(res, 400, { ok: false, error: 'Invalid settings patch body', code: 'BAD_REQUEST' })
    const patchable = ['defaultMode', 'defaultWorkspace', 'corsOrigins', 'customSkillDirs']
    const needsRestart = ['port', 'bind', 'allowRemote', 'zcodeCli']
    const configPath = path.join(ctx.dataDir, 'config.json')
    try {
      let fileCfg = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf-8')) : {}
      for (const k of patchable) {
        if (body[k] !== undefined) {
          if (k === 'defaultMode' && !MODES.has(body[k])) return sendJson(res, 400, { ok: false, error: `defaultMode must be one of ${[...MODES].join('/')}`, code: 'BAD_REQUEST' })
          fileCfg[k] = body[k]
          cfg[k] = body[k]
        }
      }
      const touchedRestart = []
      for (const k of needsRestart) {
        if (body[k] !== undefined) {
          fileCfg[k] = body[k]
          touchedRestart.push(k)
        }
      }
      writeFileSync(configPath, JSON.stringify(fileCfg, null, 2))
      sendJson(res, 200, {
        ok: true,
        data: {
          applied: patchable.filter(k => body[k] !== undefined),
          ...(touchedRestart.length ? { requiresRestart: touchedRestart, hint: 'launchctl kickstart -k gui/$UID/com.zcode.webservice' } : {}),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })
}
