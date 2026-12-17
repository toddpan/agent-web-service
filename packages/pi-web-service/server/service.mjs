// service.mjs — pi-web-service 主入口（薄壳，契约 4.1）
// 把 PI（pi --mode rpc）能力开放为 HTTP + SSE 常驻服务，接口形状对齐 dsh/zcode-web-service。
// 零依赖 Node（>=18）。运行：node service.mjs [--port N] [--data-dir <dir>] [--config <path>]
//
// 应用构建（路由/服务器的组装）在 server/app.mjs 的 createApp()；本文件只负责进程侧：
// CLI 参数、配置装载、日志落盘、listen 与信号处理（行为与抽取前一致）。
// 引擎差异：PiRpcEngine —— 每个 HTTP 会话 1:1 对应一个 pi --mode rpc 子进程；磁盘会话自动恢复。
import { mkdirSync, readFileSync, existsSync, createWriteStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { resolvePiCli } from './engine.mjs'
import { createApp, DEFAULT_CONFIG, SERVICE_VERSION } from './app.mjs'

// ---------- CLI 参数 / 数据目录 / 配置路径（保持原样） ----------

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config') out.config = argv[++i]
    else if (a === '--port') out.port = Number(argv[++i])
    else if (a === '--data-dir') out.dataDir = argv[++i]
    else if (a === '--pi-cli') out.piCli = argv[++i]
    else if (a === '--pi-home') out.piHome = argv[++i]
  }
  return out
}

const cliArgs = parseArgs(process.argv)
const dataDir = cliArgs.dataDir
  || process.env.PI_WS_DATA_DIR
  || path.join(os.homedir(), '.pi', 'pi-web-service')
const configPath = cliArgs.config || process.env.PI_WS_CONFIG || path.join(dataDir, 'config.json')

function loadConfig() {
  let fileCfg = {}
  if (existsSync(configPath)) {
    try { fileCfg = JSON.parse(readFileSync(configPath, 'utf8')) }
    catch (e) { console.error(`[config] failed to parse ${configPath}: ${e.message}`) }
  }
  const cfg = { ...DEFAULT_CONFIG, ...fileCfg }
  // 密钥管理面收紧为仅本机访问：adminRemoteAccess 配置一律忽略（如 config 中误写 true，此处强制回退并提示）
  if (fileCfg.adminRemoteAccess === true) {
    console.error('[config] adminRemoteAccess:true 已被忽略 —— API Key 管理面仅允许本机访问；远程管理请改用 SSH 端口转发')
  }
  cfg.adminRemoteAccess = false
  if (!Array.isArray(cfg.apiKeys)) cfg.apiKeys = []
  if (!Array.isArray(cfg.customSkillDirs)) cfg.customSkillDirs = []
  if (!Array.isArray(cfg.pluginDirs)) cfg.pluginDirs = []
  if (cliArgs.piCli) cfg.piCli = cliArgs.piCli
  if (cliArgs.piHome) cfg.piHome = path.resolve(cliArgs.piHome)
  if (!cfg.piCli) cfg.piCli = resolvePiCli(cfg)
  if (!cfg.piHome) cfg.piHome = process.env.PI_HOME ? path.resolve(process.env.PI_HOME) : path.join(os.homedir(), '.pi', 'agent')
  if (typeof cfg.defaultModel === 'string' && cfg.defaultModel.includes('/')) {
    const i = cfg.defaultModel.indexOf('/')
    cfg.defaultModel = { providerId: cfg.defaultModel.slice(0, i), modelId: cfg.defaultModel.slice(i + 1) }
  }
  return cfg
}

// ---------- 日志（保持原样：console + dataDir/logs/service.log） ----------

let logStream = null
function initLog(dir) {
  mkdirSync(path.join(dir, 'logs'), { recursive: true })
  logStream = createWriteStream(path.join(dir, 'logs', 'service.log'), { flags: 'a' })
}
function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`
  console.error(line)
  logStream?.write(line + '\n')
}

// ---------- main ----------

async function main() {
  mkdirSync(dataDir, { recursive: true })
  initLog(dataDir)
  const cfg = loadConfig()
  if (Number.isInteger(cliArgs.port) && cliArgs.port >= 0) cfg.port = cliArgs.port // 含 --port 0（随机端口）
  const prefix = cfg.pathPrefix || '/api/v1'

  const app = await createApp({ cfg, dataDir, log: (level, msg, extra) => log(level, msg, extra) })
  const { keyStore } = app

  const listened = await app.listen({ port: cfg.port, bind: cfg.bind })
  if (listened?.port) cfg.port = listened.port // port 0（随机端口）时日志/状态接口读到实际端口
  log('info', `pi-web-service ${SERVICE_VERSION} listening on http://${cfg.bind}:${cfg.port}${prefix}`)
  log('info', `data dir: ${dataDir} | config: ${configPath} | allowRemote=${cfg.allowRemote} | defaultMode=${cfg.defaultMode} | auth=${keyStore.isEnforced()} | piCli=${cfg.piCli}`)

  // 引擎构造时已载入磁盘会话注册表（sessions.json + pi 磁盘别名）；无需额外 init。
  // oneNat 公网中继未绑定时给出一次指向 pi-onenat login 的提示（relay.restore 内部处理）。

  const shutdown = sig => {
    log('info', `received ${sig}, shutting down`)
    // app.close() = engine.shutdown（停空闲回收器与全部 pi 子进程）+ server.close
    //             + onenatRelay.close（停受管 onenat-client）+ 旧一代隧道/安全节点关停
    app.close().then(() => process.exit(0)).catch(() => process.exit(0))
    setTimeout(() => process.exit(0), 3000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
}

main().catch(e => {
  console.error(`fatal: ${e.stack || e.message}`)
  process.exit(1)
})
