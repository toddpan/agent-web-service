// app.mjs — 程序化入口（契约 4.1）：进程内构建 HTTP 应用，不监听端口、不预热真实 CLI。
//
// service.mjs 是薄壳：解析参数 → 读配置 → createApp() → listen() → 信号处理。
// 与 zcode-web-service 0.4.0 同构：DEFAULT_CONFIG / SERVICE_VERSION 上移到本文件；
// 会话级 systemPrompt、/model-config/*、/onenat-relay/* 三组共享路由在本文件接线；
// pi 宿主私有资产（旧一代 /onenat/* 直连隧道、WorkBuddy 安全节点 /v1/*）原样保留。
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFileSync, lstatSync, realpathSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { PiRpcEngine } from './engine.mjs'
import { HttpRouter, sendJson } from './http.mjs'
import { ApiKeyStore } from './keys-store.mjs'
import { OnenatTunnel } from './onenat-tunnel.mjs'
import { NodeOnboarding } from './node-onboarding.mjs'
import { OnenatRelay } from './onenat-relay/relay.mjs'
import { registerOnenatRelayRoutes } from './onenat-relay/routes.mjs'
import { createSystemPromptService } from './shared/routes/system-prompt.mjs'
import { createModelConfigService } from './shared/routes/model-config.mjs'
import { createRelayKeyProvider } from './shared/relay-keys.mjs'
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
import { registerOnenatRoutes } from './routes/onenat.mjs'
import { registerWorkBuddyRoutes } from './routes/workbuddy.mjs'
import { collectEvents } from './replay.mjs'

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
  port: 3091,
  bind: '127.0.0.1',
  allowRemote: false,
  cors: true,
  nodePath: process.execPath,
  piCli: '',              // 留空则 resolvePiCli() 自动探测（PI_CLI / nvm bin / PATH；由 service.mjs 装载）
  piHome: '',             // 留空 = ~/.pi/agent（由 service.mjs 装载）
  defaultMode: 'yolo',    // 工具白名单模式（pi.permissionPresets）
  defaultWorkspace: '',
  defaultModel: '',       // 'provider/model'（可选；service.mjs 解析为 {providerId, modelId}）
  apiKeys: [],
  customSkillDirs: [],
  pluginDirs: [],
  maxUploadBytes: 2 * 1024 * 1024 * 1024,
  adminRemoteAccess: false, // pi 宿主恒 false（管理面仅本机），保留字段占位
  promptTimeoutMs: 180_000,
  /** 会话级追加 systemPrompt 的长度上限（字符数；契约 3.1，与家族一致） */
  maxSystemPromptLength: 65536,
  /** oneNat 公网中继缺省服务地址（config.json 可覆盖） */
  defaultOnenatUrl: 'https://natpass.yikaihui.com',
  /**
   * 绑定 oneNat 时上报的 app_type：oneNat 服务端 app_type 白名单只认这个「API 协议族」名
   * （onenat/apps_store.go appValidType），兄弟插件与 dsh-web-service 同接口，故同属该族。
   */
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

  engine = engine || new PiRpcEngine({
    piCli: cfg.piCli,
    dataDir,
    defaultWorkspace: cfg.defaultWorkspace || dataDir,
    idleMinutes: cfg.idleMinutes || 30,
    defaultMode: cfg.defaultMode,
    defaultModel: cfg.defaultModel,
    log,
  })

  keyStore = keyStore || new ApiKeyStore(dataDir, cfg.apiKeys)
  keyStore.ensureReady()
  keyStore.ensureAdminToken()

  // 管理面共用闸（契约第 1 节：同一插件内所有管理面路由必须走同一个 rejectAdmin；
  // pi 宿主策略：仅本机回环 + 拒绝跨源，无远程管理令牌通道）
  const rejectAdminWith = (req, res) => rejectAdmin(req, res, keyStore)

  const startedAt = Date.now()
  const sseClients = new Set()
  let listeningPort = 0

  // ---------- pi 宿主私有：旧一代 oneNat 直连隧道（保留，线上部署可能在用）----------
  // 状态目录 <dataDir>/onenat/，与新一代共享 relay 的 <dataDir>/onenat-relay/ 天然隔离，
  // 两代并存互不覆盖（README「oneNat 双轨」一节）。
  const onenatTunnel = new OnenatTunnel({
    dir: path.join(dataDir, 'onenat'),
    onLocalPort: () => cfg.port,
    log: message => { for (const line of message.split(/\r?\n/)) if (line.trim()) log('info', `[onenat] ${line}`) },
  })

  // ---------- pi 宿主私有：WorkBuddy 节点接入（/v1/* 安全节点协议）----------
  const nodeOnboarding = new NodeOnboarding({
    dir: path.join(dataDir, 'node-connection'),
    pathPrefix: prefix,
    nodeAllowRoot: cfg.nodeAllowRoot === true,
    getLocalPort: () => cfg.port,
    getMainPort: () => cfg.port,
    startService: async () => {
      if (listeningPort) return { ok: true, message: 'running' }
      return { ok: false, error: '本地 API 服务尚未监听（进程启动中），请稍后重试' }
    },
    defaultRoots: () => {
      // 安全节点要求根目录链上无符号链接（macOS 的 /tmp → /private/tmp 会被拒），
      // 过滤掉符号链接与不存在的目录；与数据目录互相包含的目录也排除。
      // 全被过滤时回退专用工作区目录（绝不回退 dataDir —— 安全节点禁止工作区覆盖
      // 节点身份/Key 存储目录，回退 dataDir 会让登录绑定永远 SENSITIVE_ROOT_OVERLAP）。
      const fallbackRoot = path.join(os.homedir(), 'pi-web-service-workspaces')
      try { mkdirSync(fallbackRoot, { recursive: true }) } catch { /* prepare 阶段会再校验 */ }
      const candidates = [...new Set([...engine.sessions.values()].map(s => s.cwd).filter(c => typeof c === 'string' && !!c.trim()))]
      const dataDirAbs = path.resolve(dataDir)
      const real = candidates.filter(c => {
        try {
          const st = lstatSync(c)
          if (!st.isDirectory()) return false
          // 祖先链上任一环节是符号链接（如 /tmp → /private/tmp）都不合格
          if (realpathSync(c) !== c) return false
          // 与数据目录（Key 存储/节点身份）互相包含都会被安全节点拒绝，直接排除
          const into = path.relative(dataDirAbs, c)
          if (!into || !into.startsWith('..')) return false
          const outof = path.relative(c, dataDirAbs)
          if (!outof || !outof.startsWith('..')) return false
          return true
        } catch { return false }
      })
      const roots = [...new Set(real)]
      return roots.length ? roots : [fallbackRoot]
    },
    log: message => log('info', message),
  }, keyStore, { tunnel: onenatTunnel })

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
        if (listeningPort) return { ok: true, message: `pi-web-service 已监听 ${cfg.bind}:${listeningPort}${prefix}` }
        return { ok: false, error: '本地 API 服务尚未监听（进程启动中），请稍后重试' }
      },
      hostLabel: 'pi-web-service',
      cliName: 'pi-onenat',
      log: msg => log('info', msg),
    })
  const ctx = {
    dataDir, startedAt, version: SERVICE_VERSION, prefix, engine, sseClients, cliVersion: null,
    collectEvents,
    onenatRelay,
    onenatTunnel,
    nodeOnboarding,
    /** 会话复活：活跃携程 → 注册表/磁盘恢复拉起 pi RPC 子进程 */
    async getOrResume(eng, sessionId) {
      try {
        return eng.require(sessionId)
      } catch {
        const resumed = await eng.resumeSession({ sessionId }).catch(err => { throw new Error(`session '${sessionId}' not available: ${err.message}`) })
        return resumed
      }
    },
  }

  // pi CLI 版本探测（与抽取前一致：失败静默，non-fatal）
  ;(async () => {
    try {
      const r = await execFileAsync(cfg.nodePath, [cfg.piCli, '--version'], { timeout: 15000 })
      ctx.cliVersion = r.stdout.trim().split(/\s+/).pop()
    } catch { /* non-fatal */ }
  })()

  // SSE 广播：引擎全局事件转发给订阅者（pi 版各会话独立 ring + 引擎级转发由 PiSession 上抛）
  engine.on('session-event', ev => {
    for (const c of sseClients) {
      if (c.sessionId === ev.sessionId || c.sessionId === '*') c.send('session.event', ev)
    }
  })

  // ---------- 会话级 systemPrompt（契约 3.1，共享模块）----------
  // pi 的「原生生效」手段：CLI 启动参数 --append-system-prompt（进程级，会话恢复可用）。
  // 引擎 applySystemPrompt 通过重启 pi 子进程携带该参数落地（见 engine.mjs 调研注释），
  // 故 supportsSystemPrompt=true，applied 如实回报。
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
  // inspect 从 pi 模型目录（get_available_models）+ 目录会话视角的 default 投影出只读快照
  async function inspectModelConfig() {
    const { models, default: current } = await engine.modelCatalog()
    const available = (models || []).map(m => ({
      provider: m.provider, id: m.id, name: m.name || m.id, contextWindow: m.contextWindow, reasoning: m.reasoning,
    }))
    const nodeDefault = current
      ? { provider: current.provider, model: current.id, ...(current.thinkingLevel ? { reasoningEffort: current.thinkingLevel } : {}) }
      : undefined
    return { nodeDefault, models: available }
  }
  const modelConfig = createModelConfigService({
    runtime: 'pi',
    rejectAdmin: rejectAdminWith,
    inspect: inspectModelConfig,
    sendJson,
    log,
  })

  // ---------- router ----------

  cfg.dataDir = dataDir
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
  registerOnenatRoutes(router, cfg, onenatTunnel)
  registerWorkBuddyRoutes(router, cfg, keyStore, nodeOnboarding)
  systemPrompt.registerRoutes(router)
  modelConfig.registerRoutes(router)
  registerOnenatRelayRoutes(router, { relay: onenatRelay, rejectAdmin: rejectAdminWith, sendJson })

  const server = createServer(async (req, res) => {
    try {
      // WorkBuddy 安全节点协议（/v1/*）在鉴权/CORS 之前由运行时独占处理；
      // 不可用（未启动/已关闭）时返回 503，不影响其余路由。
      if (nodeOnboarding.runtime.handle(req, res)) return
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

  /** 监听端口（port 0 = 随机）。不 warmup 引擎——磁盘会话注册表在引擎构造时已载入。 */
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
    // 提示指向 pi-onenat login）。注入的测试替身可能没有 restore，尽力而为。
    try {
      Promise.resolve(onenatRelay.restore?.()).catch(err => log('warn', `onenat relay restore failed: ${err?.message || err}`))
    } catch { /* 尽力而为 */ }
    // WorkBuddy 节点恢复：已配置隧道则后台复通（reprovision → 启动客户端 → 安全节点），
    // 失败仅记录到节点状态，不影响服务其余功能（与抽取前 service.mjs 行为一致）。
    try {
      Promise.resolve(nodeOnboarding.restore?.()).catch(err => log('warn', `workbuddy node restore failed: ${err?.message || err}`))
    } catch { /* 尽力而为 */ }
    return { port: listeningPort }
  }

  /** engine.shutdown（停空闲回收器与全部 pi 子进程）+ server.close + 两代 oneNat 关停 */
  async function close() {
    try { await engine.shutdown?.() } catch { /* 尽力而为 */ }
    await new Promise((resolve) => server.close(() => resolve()))
    try { await onenatRelay.close?.() } catch { /* 尽力而为 */ }
    try { await onenatTunnel.close?.() } catch { /* 尽力而为 */ }
    try { await nodeOnboarding.close?.() } catch { /* 尽力而为 */ }
  }

  return { server, router, engine, keyStore, ctx, cfg, prefix, listen, close }
}
