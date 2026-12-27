// routes/models.mjs — 模型目录 / 提供方 / 预设 / 设置（对齐 dsh models.ts 的路由与形状）
//
// antigravity 映射：GET /models ← antigravity /api/model 投影；GET /models/default ← 服务配置
// defaultModel（或 antigravity 自身配置的 model）；PUT /models/default 只写本服务 config.json
// （不改用户 antigravity 配置，绝不回显凭据）；/providers ← antigravity /api/provider（剔除凭据字段）。
import { sendJson } from '../http.mjs'
import { MODES } from '../engine.mjs'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

export function registerModelRoutes(router, engine, cfg, ctx) {
  // 1. 模型列表（model/list 投影；id 在 ref 字段下）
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
          description: m.description,
          reasoning: m.reasoning ? {
            efforts: (m.reasoning.levels || []).map(l => ({ id: l.value, name: l.label })),
            defaultEffort: m.reasoning.defaultLevel,
          } : undefined,
          isDefault: current && ref.providerId === current.providerId && ref.modelId === current.modelId,
        }
      })
      const defaultSelection = current ? { provider: current.providerId, model: current.modelId, reasoningEffort: current.options?.reasoningLevel } : undefined
      sendJson(res, 200, { ok: true, data: { defaultModel: defaultSelection, models, teamModeSupported: false } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 2. 全局默认模型（config/read 的 model / model_provider / model_reasoning_effort）
  router.get('/models/default', async (_req, res) => {
    try {
      const current = await engine.defaultModel()
      if (!current?.model) return sendJson(res, 503, { ok: false, error: 'model selection unavailable', code: 'SERVICE_UNAVAILABLE' })
      sendJson(res, 200, { ok: true, data: { provider: current.provider, model: current.model, reasoningEffort: current.reasoningEffort } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 3. 修改全局默认模型：写入本服务 config.json 的 defaultModel（"provider/model"）。
  //    只影响之后创建的会话；antigravity 自身默认模型不经本服务修改。
  router.put('/models/default', async (_req, res, _p, _q, body) => {
    if (!body || !body.provider || !body.model) {
      return sendJson(res, 400, { ok: false, error: "Missing required fields 'provider' and 'model'", code: 'BAD_REQUEST' })
    }
    try {
      const configPath = path.join(ctx.dataDir, 'config.json')
      const fileCfg = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf-8')) : {}
      fileCfg.defaultModel = `${body.provider}/${body.model}`
      writeFileSync(configPath, JSON.stringify(fileCfg, null, 2))
      cfg.defaultModel = fileCfg.defaultModel
      sendJson(res, 200, { ok: true, data: { provider: String(body.provider), model: String(body.model), ...(body.reasoningEffort ? { reasoningEffort: String(body.reasoningEffort) } : {}), note: '只影响之后创建的会话；antigravity 自身默认模型不经本服务修改' } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: `config write failed: ${err.message}` })
    }
  })

  // 4. 提供方列表（modelProvider/list）
  router.get('/providers', async (_req, res) => {
    try {
      const providers = await engine.listProviders()
      const { available } = await engine.modelCatalog().catch(() => ({ available: [] }))
      const modelsByProvider = new Map()
      for (const m of available || []) {
        const ref = m.ref || m
        if (!modelsByProvider.has(ref.providerId)) modelsByProvider.set(ref.providerId, [])
        modelsByProvider.get(ref.providerId).push(ref.modelId)
      }
      sendJson(res, 200, {
        ok: true,
        data: providers.map(p => ({ id: p.id, displayName: p.displayName, models: modelsByProvider.get(p.id) || [] })),
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. Agent 预设（antigravity 无 agentPresets REST 面：返回空列表保持形状）
  router.get('/presets', async (_req, res) => {
    sendJson(res, 200, { ok: true, data: { presets: [] } })
  })

  // 6. 服务设置视图（只暴露非敏感字段；antigravity 自身配置经 model-config 巡检，不在此回显）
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
          agyBin: cfg.agyBin,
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
    const needsRestart = ['port', 'bind', 'allowRemote', 'agyBin']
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
          ...(touchedRestart.length ? { requiresRestart: touchedRestart, hint: 'launchctl kickstart -k gui/$UID/com.antigravity.webservice' } : {}),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })
}
