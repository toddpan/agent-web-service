// app.mjs — 程序化入口（契约 4.1）：进程内构建 HTTP 应用，不监听端口、不预热真实 CLI。
//
// service.mjs 是薄壳：解析参数 → 读配置 → 构造真实引擎 → createApp() → listen() → 信号处理。
// 运行时行为与抽取前完全一致（启动日志、SIGTERM/SIGINT、launchd、CLI 参数
// --config/--port/--data-dir 全部保留在 service.mjs）。
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ClaudeEngine } from './engine.mjs'
import { HttpRouter, sendJson } from './http.mjs'
import { ApiKeyStore } from './keys-store.mjs'
import { registerSystemRoutes } from './routes/system.mjs'
import { registerWorkspaceRoutes } from './routes/workspaces.mjs'
import { registerSessionRoutes } from './routes/sessions.mjs'
import { registerStreamingRoutes } from './routes/streaming.mjs'
import { registerModelRoutes, modelCatalogSnapshot } from './routes/models.mjs'
import { registerFsRoutes } from './routes/fs.mjs'
import { registerFsOpsRoutes } from './routes/fs-ops.mjs'
import { registerFileRoutes } from './routes/files.mjs'
import { registerSkillRoutes } from './routes/skills.mjs'
import { registerPluginRoutes } from './routes/plugins.mjs'
import { registerQuestionRoutes } from './routes/questions.mjs'
import { registerApiKeyRoutes, createAdminGuard } from './routes/keys.mjs'
import { collectEvents } from './replay.mjs'
// 家族共享模块（宿主无关代码只写一次，vendoring 字节相同分发，见 agent-web-service）
import { createSystemPromptService } from './shared/routes/system-prompt.mjs'
import { createModelConfigService } from './shared/routes/model-config.mjs'
import { createRelayKeyProvider } from './shared/relay-keys.mjs'
import { OnenatRelay, registerOnenatRelayRoutes } from './onenat-relay/index.mjs'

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
  port: 3082,
  bind: '127.0.0.1',
  allowRemote: false,
  cors: true,
  claudeBin: 'claude',
  defaultMode: 'default',
  defaultModel: '',
  defaultWorkspace: '',
  apiKeys: [],
  customSkillDirs: [],
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  adminRemoteAccess: false,
  /** 一轮对话「无事件停滞」上限；持续有事件不会被打断 */
  turnStallTimeoutMs: 180_000,
  /** 空闲会话进程回收（0=不回收；回收后下次 prompt 自动 --resume 复活） */
  sessionIdleTimeoutMs: 30 * 60_000,
  /** 并发会话进程上限 */
  maxSessions: 32,
  /** 启动看门狗：spawn 后首条消息 N ms 内零输出（launchd/TCC 挂起）则杀掉重建重发一次 */
  startupStallMs: 30_000,
  /** token 级流式（--include-partial-messages） */
  streamPartial: true,
  /** 会话级追加 systemPrompt 长度上限（契约 3.1，dsh 0.9.0 缺省同值） */
  maxSystemPromptLength: 65536,
  /** oneNat 公网中继：缺省服务地址（env ONENAT_RELAY_URL 可覆盖；见 server/onenat-relay/README） */
  defaultOnenatUrl: 'https://natpass.yikaihui.com',
  /** oneNat 服务端 app_type 白名单只认 API 协议族；三个兄弟插件与之同接口，故同属该协议族 */
  onenatAppType: 'dsh-web-service',
}

/**
 * 进程内构建 HTTP 应用：构造路由 → createServer。不 listen。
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

  // ---------- 会话级 systemPrompt（契约 3.1，共享模块）----------
  // store 是「期望状态」的单一事实来源（重启后仍生效）；onApply 让宿主原生生效
  // （真实引擎 --append-system-prompt-file + 空闲进程回收，见 engine.applySystemPrompt）。
  const systemPrompt = createSystemPromptService({
    dataDir,
    maxChars: cfg.maxSystemPromptLength,
    sendJson,
    onApply: (id, text) => engine.applySystemPrompt?.(id, text),
    onDelete: (id) => engine.clearSystemPrompt?.(id),
    log,
  })
  await systemPrompt.store.ensureReady()

  engine = engine || new ClaudeEngine({
    claudeBin: cfg.claudeBin,
    cwd: dataDir,
    dataDir,
    defaultMode: cfg.defaultMode,
    defaultModel: cfg.defaultModel,
    streamPartial: cfg.streamPartial,
    sessionIdleTimeoutMs: cfg.sessionIdleTimeoutMs,
    maxSessions: cfg.maxSessions,
    turnStallTimeoutMs: cfg.turnStallTimeoutMs,
    startupStallMs: cfg.startupStallMs,
    systemPromptStore: systemPrompt.store,
    log: (level, msg, extra) => log(level, msg, extra),
  })
  // 宿主原生生效能力：真实 ClaudeEngine 走 --append-system-prompt-file；测试夹具引擎无该能力 → false
  systemPrompt.store.markSupported(Boolean(engine.supportsSystemPrompt))
  // 复活进程时同样从 store 装配追加提示（引擎早于服务创建时亦可注入，兜底赋值）
  if (engine && 'systemPromptStore' in engine) engine.systemPromptStore = systemPrompt.store

  keyStore = keyStore || new ApiKeyStore(dataDir, cfg.apiKeys)
  keyStore.ensureReady()
  keyStore.ensureAdminToken()

  const startedAt = Date.now()
  const sseClients = new Set()
  const ctx = { dataDir, startedAt, version: SERVICE_VERSION, prefix, engine, sseClients, cliVersion: null, collectEvents, systemPrompt }

  // CLI 版本探测（与抽取前一致：失败静默，non-fatal）
  ;(async () => {
    try {
      const r = await execFileAsync(cfg.claudeBin, ['--version'], { timeout: 15000 })
      ctx.cliVersion = r.stdout.trim().match(/\d+\.\d+\.\d+[^\s)]*/)?.[0] || r.stdout.trim().split(/\s+/)[0]
    } catch { /* non-fatal */ }
  })()

  engine.on('session-event', ev => {
    for (const c of sseClients) {
      if (c.sessionId === ev.sessionId || c.sessionId === '*') c.send('session.event', ev)
    }
  })
  engine.on('interaction', entry => {
    log('info', `pending interaction ${entry.kind} session=${entry.sessionId} tool=${entry.toolName} id=${entry.msgId}`)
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

  // 全插件唯一的管理面鉴权守卫（keys 页面 / model-config / onenat 等共用同一个 rejectAdmin）
  const rejectAdmin = createAdminGuard(cfg, keyStore)

  // ---------- oneNat 公网中继（契约 3.7 / 5.2；共享模块 server/onenat-relay/）----------
  // 测试可经 deps.onenatRelay（现成实例）或 deps.onenatFactory() 注入替身（契约夹具 FakeOnenatRelay）。
  // 生产路径用共享 OnenatRelay + web-service-shared 的 keys 适配器（托管 Key/设备令牌静态加密）。
  let listeningPort = 0
  const servicePort = () => listeningPort || Number(cfg.port) || 0
  let relay = deps.onenatRelay || (typeof deps.onenatFactory === 'function' ? deps.onenatFactory() : null)
  if (!relay) {
    relay = new OnenatRelay({
      dir: dataDir,
      keys: createRelayKeyProvider({ store: keyStore, dataDir, log }),
      getLocalPort: servicePort,
      getMainPort: servicePort,
      startService: async () => {
        // 如实回报：监听成功才 ok（与兄弟插件一致）
        if (listeningPort) return { ok: true, message: `claude-code-web-service 已监听 ${cfg.bind}:${listeningPort}${prefix}` }
        return { ok: false, error: '本地 API 服务尚未监听（进程启动中），请稍后重试' }
      },
      defaultServerUrl: cfg.defaultOnenatUrl,
      appType: cfg.onenatAppType,
      publicPathPrefix: prefix,
      hostLabel: 'claude-code-web-service',
      cliName: 'claude-code-onenat',
      // 共享 tunnel 的 log 是单参 (message)：onenat-client 每行输出；宿主 log 是 (level, msg, extra)
      log: msg => log('info', msg),
    })
  }
  ctx.onenatRelay = relay
  ctx.onenatFactory = deps.onenatFactory || null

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
  registerApiKeyRoutes(router, cfg, keyStore, rejectAdmin, relay)
  // GET/PUT /sessions/:id/system-prompt（共享模块路由面；POST/GET/DELETE /sessions 的接线在 sessions.mjs）
  systemPrompt.registerRoutes(router)
  // /model-config/*（契约 3.4 管理员面；inspect 投影宿主模型目录，native/node 面为共享模块降级形状）
  createModelConfigService({
    runtime: 'claude-code',
    rejectAdmin,
    inspect: () => modelCatalogSnapshot(engine, cfg),
    sendJson,
    log,
  }).registerRoutes(router)
  // /onenat-relay/* 11 条（管理员面，鉴权在 handler 内做）
  registerOnenatRelayRoutes(router, { relay, rejectAdmin, sendJson, hostLabel: 'claude-code-web-service' })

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

  /** 监听端口（port 0 = 随机）。不做引擎预热——那是调用方（service.mjs）的职责。 */
  async function listen({ port, bind, host } = {}) {
    const p = port ?? cfg.port ?? 0
    const b = bind || host || cfg.bind || '127.0.0.1'
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(p, b, resolve)
    })
    listeningPort = server.address()?.port ?? 0
    if (p === 0 && listeningPort) cfg.port = listeningPort // 随机端口时让状态接口读到真实端口
    // 监听成功后恢复 oneNat 中继（未绑定时 restore 内部只打印一行 claude-code-onenat login 指引）
    try { void relay.restore?.() } catch (e) { log('warn', `onenat relay restore failed: ${e?.message || e}`) }
    return { port: listeningPort }
  }

  async function close() {
    try { engine.stop?.() } catch { /* 尽力而为 */ }
    await new Promise((resolve) => server.close(() => resolve()))
    try { await relay?.close?.() } catch { /* 尽力而为 */ }
  }

  return { server, router, engine, keyStore, ctx, cfg, prefix, listen, close }
}
