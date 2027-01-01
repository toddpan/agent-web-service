// app.mjs — 程序化入口（契约 4.1）：进程内构建 HTTP 应用，不监听端口、不预热真实 CLI。
//
// service.mjs 是薄壳：解析参数 → 读配置 → 构造真实引擎 → createApp() → listen() → 信号处理。
// 运行时行为（启动日志、engine warmup、SIGTERM/SIGINT、launchd、CLI 参数 --config/--port/--data-dir
// 全部保留在 service.mjs）。
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { AntigravityEngine } from './engine.mjs'
import { HttpRouter, sendJson } from './http.mjs'
import { ApiKeyStore } from './keys-store.mjs'
import { AppTaskIndex } from './app-index.mjs'
import { registerSystemRoutes } from './routes/system.mjs'
import { registerWorkspaceRoutes, deriveWorkspaces } from './routes/workspaces.mjs'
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
import { collectEvents } from './replay.mjs'
import { createSystemPromptService } from './shared/routes/system-prompt.mjs'
import { createModelConfigService } from './shared/routes/model-config.mjs'
import { OnenatRelay, registerOnenatRelayRoutes } from './onenat-relay/index.mjs'
import { createRelayKeyProvider } from './shared/relay-keys.mjs'

const execFileAsync = promisify(execFile)

/** 版本号以 package.json 为单一事实来源 */
export const SERVICE_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version
  } catch { return 'unknown' }
})()

/** 缺省配置（service.mjs 的 loadConfig 以此为底合并文件配置；测试 harness 也用它构造 cfg） */
export const DEFAULT_CONFIG = {
  pathPrefix: '/api/v1',
  port: 3085,
  bind: '127.0.0.1',
  allowRemote: false,
  cors: true,
  agyBin: 'agy',
  defaultMode: 'workspace-write',
  defaultWorkspace: '',
  /** spawn agy 是否带 --dangerously-skip-permissions（无头 stream-json 无应答权限弹窗的通道，
   *  不跳过则工具调用会挂起；数据面另有 API Key 鉴权 + 默认只听回环）。false = 保守模式。 */
  skipPermissions: true,
  /** 默认推理档位（--effort none|low|medium|high|xhigh|max；空 = 不传，跟随 agy 登录态默认） */
  defaultEffort: '',
  apiKeys: [],
  customSkillDirs: [],
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  adminRemoteAccess: false,
  /** 一轮对话「无事件停滞」上限（秒级意义见 engine.waitTurn），持续有事件不会被打断 */
  turnStallTimeoutMs: 180_000,
  /** 会话级 systemPrompt 上限（契约 3.1，dsh 同默认） */
  maxSystemPromptLength: 65_536,
  /** oneNat 公网中继：缺省服务地址（env ONENAT_RELAY_URL 可覆盖；见 server/onenat-relay/） */
  defaultOnenatUrl: 'https://natpass.yikaihui.com',
  /** oneNat 服务端 app_type 白名单里的「API 协议族」名（onenat/apps_store.go appValidType）：
   *  三个兄弟插件与 dsh-web-service 同接口同协议族，故沿用同一白名值。 */
  onenatAppType: 'dsh-web-service',
}

/**
 * 进程内构建 HTTP 应用：构造路由 → createServer。不 listen、不做 engine warmup。
 *
 * @param {object} [opts]
 * @param {object} [opts.cfg]        合并后的配置对象（DEFAULT_CONFIG ⊕ 文件配置），需含 dataDir
 * @param {string} [opts.dataDir]    数据目录
 * @param {object} [opts.engine]     引擎实例（测试注入 FakeEngine；缺省由 cfg 构造真实引擎）
 * @param {object} [opts.keyStore]   可选；缺省 new ApiKeyStore(dataDir, cfg.apiKeys)
 * @param {function} [opts.log]      可选 (level, msg, extra?) => {}
 * @param {object} [opts.deps]       可选测试接缝：{ onenatRelay, onenatFactory }（注入 oneNat 替身时
 *                                   跳过真实 relay 构造，契约夹具 FakeOnenatRelay 走这条缝）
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

  engine = engine || new AntigravityEngine({
    agyBin: cfg.agyBin,
    cwd: dataDir,
    dataDir,
    turnStallTimeoutMs: cfg.turnStallTimeoutMs,
    skipPermissions: cfg.skipPermissions !== false,
    defaultEffort: cfg.defaultEffort || '',
    // 配置级默认模型（cfg.defaultModel："provider/model" 或对象）：模型目录 current / 默认模型读取
    getDefaultModel: () => cfg.defaultModel,
    log: (level, msg, extra) => log(level, msg, extra),
  })

  keyStore = keyStore || new ApiKeyStore(dataDir, cfg.apiKeys)
  keyStore.ensureReady()
  keyStore.ensureAdminToken()

  // APP 任务索引登记器（zcode 专属能力，缺省关闭；cfg.appTaskIndex 显式配置时可启用）
  const appIndexOpts = cfg.appTaskIndex && typeof cfg.appTaskIndex === 'object' ? cfg.appTaskIndex : {}
  const appTaskIndex = cfg.appTaskIndex === false || cfg.appTaskIndex === undefined ? null : new AppTaskIndex({
    ...appIndexOpts,
    backupDir: path.join(dataDir, 'backups'),
    log: (level, msg) => log(level, msg),
  })

  const startedAt = Date.now()
  const sseClients = new Set()
  let listeningPort = 0

  // ---------- oneNat 公网中继（契约 3.7 / 5.2；共享模块 server/onenat-relay/）----------
  // 测试可经 deps.onenatRelay（现成实例）或 deps.onenatFactory() 注入替身（契约夹具 FakeOnenatRelay）。
  // 生产路径用共享 OnenatRelay + web-service-shared 的 keys 适配器（托管 Key/设备令牌静态加密）。
  const servicePort = () => listeningPort || Number(cfg.port) || 0
  const onenatRelay = deps.onenatRelay
    || (typeof deps.onenatFactory === 'function' ? deps.onenatFactory() : null)
    || new OnenatRelay({
      dir: dataDir,
      keys: createRelayKeyProvider({ store: keyStore, dataDir, log }),
      appType: cfg.onenatAppType,
      defaultServerUrl: cfg.defaultOnenatUrl,
      publicPathPrefix: prefix,
      getLocalPort: servicePort,
      getMainPort: servicePort,
      startService: async () => {
        if (listeningPort) return { ok: true, message: `antigravity-web-service 已监听 ${cfg.bind}:${listeningPort}${prefix}` }
        return { ok: false, error: '本地 API 服务尚未监听（进程启动中），请稍后重试' }
      },
      hostLabel: 'antigravity-web-service',
      cliName: 'antigravity-onenat',
      log: msg => log('info', msg),
    })

  const ctx = { dataDir, startedAt, version: SERVICE_VERSION, prefix, engine, sseClients, cliVersion: null, collectEvents, appTaskIndex, workspacesCount: 0, providers: [], deriveWorkspaces: () => deriveWorkspaces(engine, dataDir, cfg), onenatRelay }

  // CLI 版本探测（与抽取前一致：失败静默，non-fatal）
  ;(async () => {
    try {
      const r = await execFileAsync(cfg.agyBin, ['--version'], { timeout: 15000 })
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

  // ---------- router ----------

  const router = new HttpRouter(cfg)
  router.setAuthService(keyStore)
  router.setRemoteGate(req => {
    if (cfg.allowRemote) return false
    const addr = req.socket?.remoteAddress || ''
    const loopback = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.')
    return !loopback
  })

  // 会话级 systemPrompt（共享模块接线，契约 3.1）：antigravity 原生 per-message system（旧版 message 端点逐轮携带）
  const systemPrompt = createSystemPromptService({
    dataDir,
    maxChars: cfg.maxSystemPromptLength,
    sendJson,
    onApply: (sessionId, text) => engine.applySystemPrompt(sessionId, text),
    log,
  })
  await systemPrompt.store.ensureReady()
  systemPrompt.store.markSupported(engine.supportsSystemPrompt === true)
  systemPrompt.registerRoutes(router)

  // 管理员面模型配置（共享模块接线，契约 3.4）：inspect = modelCatalog + 默认模型投影
  const modelConfig = createModelConfigService({
    runtime: 'antigravity',
    rejectAdmin: (req, res) => rejectAdmin(req, res, keyStore, { adminRemoteAccess: cfg.adminRemoteAccess === true }),
    inspect: async () => {
      const catalog = await engine.modelCatalog()
      const current = await engine.defaultModel()
      const failures = []
      if (!catalog?.available?.length && !current) failures.push({ reason: 'model catalog unavailable' })
      return {
        nodeDefault: current
          ? { provider: current.provider, model: current.model, ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}) }
          : (catalog?.current ? { provider: catalog.current.providerId, model: catalog.current.modelId } : undefined),
        models: (catalog?.available ?? []).map(m => ({
          provider: m.ref.providerId,
          id: m.ref.modelId,
          ...(m.label ? { name: m.label } : {}),
        })),
        failures,
      }
    },
    sendJson,
    log,
  })
  modelConfig.registerRoutes(router)

  registerSystemRoutes(router, cfg, ctx, keyStore)
  registerWorkspaceRoutes(router, engine, cfg, ctx)
  registerSessionRoutes(router, engine, cfg, ctx, { systemPrompt })
  registerStreamingRoutes(router, engine, cfg, ctx)
  registerModelRoutes(router, engine, cfg, ctx)
  registerFsRoutes(router, cfg)
  registerFsOpsRoutes(router, cfg)
  registerFileRoutes(router, engine, cfg)
  registerSkillRoutes(router, cfg)
  registerPluginRoutes(router, cfg, ctx)
  registerQuestionRoutes(router, engine)
  // 传同一 cfg 引用（不拷贝）：listen() 把随机端口回写 cfg.port 后，keys 路由的
  // serviceState()/系统状态才能如实读到当前监听端口（契约套件随机端口依赖此行为）
  cfg.serviceVersion = SERVICE_VERSION
  registerApiKeyRoutes(router, cfg, keyStore, { relay: onenatRelay })
  // oneNat 公网中继 11 条管理面路由（共享模块；rejectAdmin 与 keys/model-config 同一条闸）
  registerOnenatRelayRoutes(router, {
    relay: onenatRelay,
    rejectAdmin: (req, res) => rejectAdmin(req, res, keyStore, { adminRemoteAccess: cfg.adminRemoteAccess === true }),
    sendJson,
    hostLabel: 'antigravity-web-service',
  })
  ctx.systemPrompt = systemPrompt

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
    // 监听成功后恢复 oneNat 中继（未绑定时 restore 内部只打印一行 antigravity-onenat login 指引）
    try { void onenatRelay.restore?.() } catch (e) { log('warn', `onenat relay restore failed: ${e?.message || e}`) }
    return { port: listeningPort }
  }

  async function close() {
    try { engine.stop?.() } catch { /* 尽力而为 */ }
    await new Promise((resolve) => server.close(() => resolve()))
    try { await onenatRelay?.close?.() } catch { /* 尽力而为 */ }
  }

  return { server, router, engine, keyStore, ctx, cfg, prefix, listen, close, systemPrompt, modelConfig, deriveWorkspaces: () => deriveWorkspaces(engine, dataDir, cfg) }
}
