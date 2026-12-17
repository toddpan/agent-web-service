// routes/models.mjs — 模型目录 / 提供方 / 预设 / 设置（对齐 dsh models.ts 的路由与形状）
import { sendJson } from '../http.mjs'
import { MODES } from '../engine.mjs'
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'

/** PI thinking 级别（--thinking 合法值，clamp 到模型能力） */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** 从模型目录提取 provider id 列表（/system/status 的 providers 字段用，去重保序）。
 * 目录读取可能触发引擎拉起临时 pi 进程，调用方负责限时与兜底。 */
export async function providersFromCatalog(engine) {
  const { models } = await engine.modelCatalog()
  const seen = new Set()
  const out = []
  for (const m of models || []) {
    const id = m?.provider
    if (typeof id === 'string' && id && !seen.has(id)) { seen.add(id); out.push(id) }
  }
  return out
}

export function registerModelRoutes(router, engine, cfg, ctx) {
  // 1. 模型列表（来自 pi get_available_models + 目录会话视角的默认选择）
  router.get('/models', async (_req, res) => {
    try {
      const catalog = await engine.modelCatalog()
      const current = catalog.default
      const models = (catalog.models || []).map(m => ({
        id: m.id,
        provider: m.provider,
        name: m.name || m.id,
        contextLimit: m.contextWindow,
        reasoning: m.reasoning ? {
          efforts: THINKING_LEVELS.map(id => ({ id, name: id })),
          defaultEffort: 'high',
        } : undefined,
        // 目录会话视角的当前默认（pi 的全局默认由 pi 自身设置管理；会话创建时经 cfg.defaultModel 落位）
        isDefault: current ? (m.provider === current.provider && m.id === current.id) : undefined,
      }))
      const defaultSelection = current
        ? { provider: current.provider, model: current.id, reasoningEffort: current.thinkingLevel }
        : cfg.defaultModel
          ? { provider: cfg.defaultModel.providerId, model: cfg.defaultModel.modelId, reasoningEffort: undefined }
          : undefined
      // 契约 3.2：pi 无 agentTeams/团队协作能力，恒 false（dsh 0.8.0 字段）
      sendJson(res, 200, { ok: true, data: { defaultModel: defaultSelection, models, teamModeSupported: false } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 2. 全局默认模型（目录会话视角的当前选择；服务配置 defaultModel 作为显式覆写优先）
  router.get('/models/default', async (_req, res) => {
    try {
      const catalog = await engine.modelCatalog()
      if (cfg.defaultModel) {
        return sendJson(res, 200, { ok: true, data: { provider: cfg.defaultModel.providerId, model: cfg.defaultModel.modelId, reasoningEffort: cfg.defaultModel.thinking } })
      }
      const current = catalog.default
      if (current) {
        return sendJson(res, 200, { ok: true, data: { provider: current.provider, model: current.id, reasoningEffort: current.thinkingLevel } })
      }
      const first = (catalog.models || [])[0]
      sendJson(res, 200, {
        ok: true,
        data: {
          provider: first?.provider,
          model: first?.id,
          reasoningEffort: undefined,
          note: '服务未配置 defaultModel；此为目录首个模型，真实默认由 pi 自身设置决定（会话详情可见）',
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 3. 修改全局默认模型（写入服务配置，作用于之后创建的会话）
  router.put('/models/default', async (_req, res, _p, _q, body) => {
    if (!body || !body.provider || !body.model) {
      return sendJson(res, 400, { ok: false, error: "Missing required fields 'provider' and 'model'", code: 'BAD_REQUEST' })
    }
    try {
      const configPath = path.join(ctx.dataDir, 'config.json')
      const fileCfg = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf-8')) : {}
      fileCfg.defaultModel = `${body.provider}/${body.model}`
      if (body.reasoningEffort) fileCfg.defaultThinking = String(body.reasoningEffort)
      writeFileSync(configPath, JSON.stringify(fileCfg, null, 2))
      cfg.defaultModel = { providerId: body.provider, modelId: body.model }
      sendJson(res, 200, { ok: true, data: { provider: body.provider, model: body.model, note: '只影响之后创建的会话；pi 自身默认模型不经本服务修改' } })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 4. 提供方列表
  router.get('/providers', async (_req, res) => {
    try {
      const catalog = await engine.modelCatalog()
      const byProvider = new Map()
      for (const m of catalog.models || []) {
        if (!byProvider.has(m.provider)) byProvider.set(m.provider, { id: m.provider, displayName: m.provider, models: [] })
        byProvider.get(m.provider).models.push(m.id)
      }
      sendJson(res, 200, { ok: true, data: [...byProvider.values()] })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })

  // 5. Agent 预设（pi 无 agentPresets：返回空列表保持形状）
  router.get('/presets', async (_req, res) => {
    sendJson(res, 200, { ok: true, data: { presets: [] } })
  })

  // 6. 服务设置视图（只暴露非敏感字段）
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
          piCli: cfg.piCli,
          defaultModel: cfg.defaultModel ? `${cfg.defaultModel.providerId}/${cfg.defaultModel.modelId}` : undefined,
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
    const needsRestart = ['port', 'bind', 'allowRemote', 'piCli']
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
      if (body.defaultModel !== undefined) {
        const raw = String(body.defaultModel)
        const slash = raw.indexOf('/')
        if (slash > 0) {
          fileCfg.defaultModel = raw
          cfg.defaultModel = { providerId: raw.slice(0, slash), modelId: raw.slice(slash + 1) }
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
          ...(touchedRestart.length ? { requiresRestart: touchedRestart, hint: 'launchctl kickstart -k gui/$UID/com.pi.webservice' } : {}),
        },
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })
}
