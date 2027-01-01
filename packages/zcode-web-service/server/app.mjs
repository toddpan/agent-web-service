// app.mjs — 程序化入口（契约 4.1）：进程内构建 HTTP 应用，不监听端口、不预热真实 CLI。
//
// service.mjs 是薄壳：解析参数 → 读配置 → 构造真实引擎 → createApp() → listen() → 信号处理。
// 运行时行为与抽取前完全一致（启动日志、engine warmup、SIGTERM/SIGINT、launchd、CLI 参数
// --config/--port/--data-dir 全部保留在 service.mjs）。
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AppServerEngine } from './engine.mjs'
import { HttpRouter, sendJson } from './http.mjs'
import { ApiKeyStore } from './keys-store.mjs'
import { AppTaskIndex } from './app-index.mjs'
import { registerSystemRoutes } from './routes/system.mjs'
import { registerWorkspaceRoutes } from './routes/workspaces.mjs'
import { registerSessionRoutes } from './routes/sessions.mjs'
import { registerStreamingRoutes } from './routes/streaming.mjs'
import { registerModelRoutes } from './routes/models.mjs'
import { registerFsRoutes } from './routes/fs.mjs'
import { registerFsOpsRoutes } from './routes/fs-ops.mjs'
import { registerFileRoutes } from './routes/files.mjs'
import { registerSkillRoutes } from './routes/skills.mjs'
import { registerPluginRoutes } from './routes/plugins.mjs'
import { registerQuestionRoutes } from './routes/questions.mjs'
import { registerApiKeyRoutes, rejectAdmin } from './routes/keys.mjs'
import { OnenatRelay } from './onenat-relay/relay.mjs'
import { registerOnenatRelayRoutes } from './onenat-relay/routes.mjs'
import { createSystemPromptService } from './shared/routes/system-prompt.mjs'
import { createModelConfigService } from './shared/routes/model-config.mjs'
import { createRelayKeyProvider } from './shared/relay-keys.mjs'
import { collectEvents } from './replay.mjs'

const execFileAsync = promisify(execFile)

/** 版本号以 package.json 为单一事实来源 */
export const SERVICE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version
  } catch { return 'unknown' }
})()

const DEFAULT_RUNTIME_PREFS = {
  nativeSearchEnhancementsEnabled: false,
  subagentRuntimeConfigEnabled: false,
  memoryEnabled: false,
  askUserQuestionAutoResolutionEnabled: true,
  modelContextBudgetStrategy: 'preflight-v1',
}

/** 缺省配置（service.mjs 的 loadConfig 以此为底合并文件配置；测试 harness 也用它构造 cfg） */
export const DEFAULT_CONFIG = {
  pathPrefix: '/api/v1',
  port: 3081,
  bind: '127.0.0.1',
  allowRemote: false,
  cors: true,
  nodePath: process.execPath,
  zcodeCli: '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
  defaultMode: 'plan',
  defaultWorkspace: '',
  apiKeys: [],
  customSkillDirs: [],
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  adminRemoteAccess: false,
  runtimePreferences: DEFAULT_RUNTIME_PREFS,
  /** 一轮对话「无事件停滞」上限（秒级意义见 engine.waitTurn），持续有事件不会被打断 */
  turnStallTimeoutMs: 180_000,
  /** 会话级追加 systemPrompt 的长度上限（字符数；契约 3.1，与 dsh-web-service 0.9.0 一致） */
  maxSystemPromptLength: 65536,
  /** oneNat 公网中继缺省服务地址（config.json 可覆盖；relay 端 env ONENAT_RELAY_URL 亦可覆盖） */
  defaultOnenatUrl: 'https://natpass.yikaihui.com',
  /**
   * 绑定 oneNat 时上报的 app_type：oneNat 服务端 app_type 白名单只认这个「API 协议族」名
   * （onenat/apps_store.go appValidType），兄弟插件与 dsh-web-service 同接口，故同属该族。
   */
  onenatAppType: 'dsh-web-service',
}

export { DEFAULT_RUNTIME_PREFS }

/**
 * 进程内构建 HTTP 应用：构造路由 → createServer。不 listen、不做 engine warmup。
 *
 * @param {object} [opts]
 * @param {object} [opts.cfg]        合并后的配置对象（DEFAULT_CONFIG ⊕ 文件配置），需含 dataDir
 * @param {string} [opts.dataDir]    数据目录
 * @param {object} [opts.engine]     引擎实例（测试注入 FakeEngine；缺省由 cfg 构造真实引擎）
 * @param {object} [opts.keyStore]   可选；缺省 new ApiKeyStore(dataDir, cfg.apiKeys)
 * @param {function} [opts.log]      可选 (level, msg, extra?) => {}
 * @param {object} [opts.deps]       可选测试接缝：{ onenatRelay, onenatFactory }
 * @returns {Promise<{server, router, engine, keyStore, ctx, cfg, prefix,
 *   listen({port?, bind?, host?}): Promise<{port:number}>, close(): Promise<void>}>}
 */
export async function createApp({ cfg, dataDir, engine, keyStore, log, deps = {} } = {}) {
  dataDir = dataDir || cfg?.dataDir || process.cwd()
  cfg = { ...DEFAULT_CONFIG, ...(cfg || {}) }
  cfg.dataDir = dataDir // 供缺省工作目录兜底（routes 内不可达模块级 dataDir 时经 cfg 取）
  log = log || ((level, msg, extra) => {
    console.error(`${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`)
  })
  const prefix = cfg.pathPrefix || '/api/v1'

  engine = engine || new AppServerEngine({
    nodePath: cfg.nodePath,
    cliPath: cfg.zcodeCli,
    cwd: dataDir,
    runtimePreferences: cfg.runtimePreferences,
    turnStallTimeoutMs: cfg.turnStallTimeoutMs,
    log: (level, msg, extra) => log(level, msg, extra),
  })

  keyStore = keyStore || new ApiKeyStore(dataDir, cfg.apiKeys)
  keyStore.ensureReady()
  keyStore.ensureAdminToken()

  // 管理面共用闸（契约第 1 节：同一插件内所有管理面路由必须走同一个 rejectAdmin）
  const adminGuardOpts = { adminRemoteAccess: cfg.adminRemoteAccess === true }
  const rejectAdminWith = (req, res) => rejectAdmin(req, res, keyStore, adminGuardOpts)

  // APP 任务索引登记器（cfg.appTaskIndex === false 可整体关闭；对象可覆盖路径）
  const appIndexOpts = cfg.appTaskIndex && typeof cfg.appTaskIndex === 'object' ? cfg.appTaskIndex : {}
  const appTaskIndex = cfg.appTaskIndex === false ? null : new AppTaskIndex({
    ...appIndexOpts,
    backupDir: path.join(dataDir, 'backups'),
    log: (level, msg) => log(level, msg),
  })

  const startedAt = Date.now()
  const sseClients = new Set()
  let listeningPort = 0

  // ---------- oneNat 公网中继（契约 5.2，共享模块）----------
  // 测试经 deps.onenatRelay / deps.onenatFactory 注入替身（契约夹具依赖该缝）；
  // 生产在此构造真实 OnenatRelay：状态存 <dataDir>/onenat-relay/，设备令牌经 relay-keys 适配器
  // （AES-256-GCM 静态加密）落盘，托管 API Key 复用宿主 ApiKeyStore（幂等，自动开鉴权）。
  const onenatRelay = deps.onenatRelay
    || (typeof deps.onenatFactory === 'function' ? deps.onenatFactory() : null)
    || new OnenatRelay({
      dir: dataDir,
      keys: createRelayKeyProvider({ store: keyStore, dataDir, log }),
      appType: cfg.onenatAppType,
      defaultServerUrl: cfg.defaultOnenatUrl,
      publicPathPrefix: prefix,
      getLocalPort: () => listeningPort,
      getMainPort: () => listeningPort,
      startService: async () => {
        if (listeningPort) return { ok: true, message: `zcode-web-service 已监听 ${cfg.bind}:${listeningPort}${prefix}` }
        return { ok: false, error: '本地 API 服务尚未监听（进程启动中），请稍后重试' }
      },
      hostLabel: 'zcode-web-service',
      cliName: 'zcode-onenat',
      log: msg => log('info', msg),
    })
  const ctx = { dataDir, startedAt, version: SERVICE_VERSION, prefix, engine, sseClients, cliVersion: null, collectEvents, appTaskIndex, onenatRelay }

  // CLI 版本探测（与抽取前一致：失败静默，non-fatal）
  ;(async () => {
    try {
      const r = await execFileAsync(cfg.nodePath, [cfg.zcodeCli, '--version'], { timeout: 15000 })
      ctx.cliVersion = r.stdout.trim().split(/\s+/).pop()
    } catch { /* non-fatal */ }
  })()

  engine.on('session-event', ev => {
    for (const c of sseClients) {
      if (c.sessionId === ev.sessionId || c.sessionId === '*') c.send('session.event', ev)
    }
  })
  engine.on('engine-exit', info => {
    for (const c of sseClients) c.send('engine.exit', info)
  })
  engine.on('interaction', entry => {
    log('info', `pending interaction ${entry.method} session=${entry.sessionId} batch=${entry.msgId}`)
  })

  // ---------- 会话级 systemPrompt（契约 3.1，共享模块）----------
  // ZCode app-server 协议（0.18.4）的 session/create|resume 参数是 .strict() schema，无
  // systemPrompt 字段，也没有会话级自定义/追加系统提示的任何 RPC 入口（调研结论见 CHANGELOG），
  // 故 supportsSystemPrompt=false：文本仍按 dsh 语义落盘为期望状态，applied:false + reason。
  const systemPrompt = createSystemPromptService({
    dataDir,
    maxChars: cfg.maxSystemPromptLength,
    sendJson,
    onApply: (id, text) => engine.applySystemPrompt?.(id, text),
    onDelete: (id) => engine.clearSystemPrompt?.(id),
    log,
  })
  await systemPrompt.store.ensureReady()
  systemPrompt.store.markSupported(Boolean(engine.supportsSystemPrompt))
  ctx.systemPrompt = systemPrompt

  // ---------- /model-config/*（契约 3.4，共享模块）----------
  // inspect 从引擎模型目录 + 目录会话视角的 current 投影出只读快照
  async function inspectModelConfig() {
    const { available, current } = await engine.modelCatalog()
    const models = (available || []).map(m => {
      const ref = m.ref || m
      return { provider: ref.providerId, id: ref.modelId, name: m.label || ref.modelId }
    })
    const nodeDefault = current
      ? {
          provider: current.providerId,
          model: current.modelId,
          ...(current.options?.reasoningLevel ? { reasoningEffort: current.options.reasoningLevel } : {}),
        }
      : undefined
    return { nodeDefault, models }
  }
  const modelConfig = createModelConfigService({
    runtime: 'zcode',
    rejectAdmin: rejectAdminWith,
    inspect: inspectModelConfig,
    sendJson,
    log,
  })

  // ---------- router ----------

  const router = new HttpRouter(cfg)
  router.setAuthService(keyStore)
  router.setRemoteGate(req => {
    if (cfg.allowRemote) return false
    const addr = req.socket?.remoteAddress || ''
    const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.')
    return !loopback
  })

  registerSystemRoutes(router, cfg, ctx, keyStore)
  registerWorkspaceRoutes(router, engine, cfg, ctx)
  registerSessionRoutes(router, engine, cfg, ctx)
  registerStreamingRoutes(router, engine, cfg, ctx)
  registerModelRoutes(router, engine, cfg, ctx)
  registerFsRoutes(router, cfg)
  registerFsOpsRoutes(router, cfg)
  registerFileRoutes(router, engine, cfg)
  registerSkillRoutes(router, cfg)
  registerPluginRoutes(router, cfg)
  registerQuestionRoutes(router, engine)
  // 传 live cfg（而非展开副本）：随机端口时 listen() 回填的 cfg.port 能被 /api-keys/service 如实读到
  cfg.serviceVersion = SERVICE_VERSION
  registerApiKeyRoutes(router, cfg, keyStore)
  systemPrompt.registerRoutes(router)
  modelConfig.registerRoutes(router)
  registerOnenatRelayRoutes(router, { relay: onenatRelay, rejectAdmin: rejectAdminWith, sendJson })

  const server = createServer(async (req, res) => {
    try {
      const handled = await router.dispatch(req, res, prefix)
      if (!handled && !res.headersSent) {
        sendJson(res, 404, { ok: false, error: `Endpoint not found: ${req.url}`, code: 'NOT_FOUND' })
      }
    } catch (e) {
      log('error', `dispatch error: ${e.stack || e.message}`, { url: req.url })
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: e.message, code: 'INTERNAL_ERROR' })
      else res.end()
    }
  })

  /** 监听端口（port 0 = 随机）。不 warmup 引擎——那是调用方（service.mjs）的职责。 */
  async function listen({ port, bind, host } = {}) {
    const p = port ?? cfg.port ?? 0
    const b = bind || host || cfg.bind || '127.0.0.1'
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(p, b, resolve)
    })
    listeningPort = server.address()?.port ?? 0
    if (p === 0 && listeningPort) cfg.port = listeningPort // 随机端口时让状态接口读到真实端口
    // 监听成功后恢复 oneNat 中继（已绑定且 autoStart 才自动重连；未绑定时 relay 自带一行
    // 提示指向 zcode-onenat login）。注入的测试替身可能没有 restore，尽力而为。
    try {
      Promise.resolve(onenatRelay.restore?.()).catch(err => log('warn', `onenat relay restore failed: ${err?.message || err}`))
    } catch { /* 尽力而为 */ }
    return { port: listeningPort }
  }

  async function close() {
    try { engine.stop?.() } catch { /* 尽力而为 */ }
    await new Promise((resolve) => server.close(() => resolve()))
    try { await onenatRelay.close?.() } catch { /* 尽力而为 */ }
  }

  return { server, router, engine, keyStore, ctx, cfg, prefix, listen, close }
}
