// service.mjs — zcode-web-service 主入口（薄壳，契约 4.1）
// 把 ZCode 能力开放为 HTTP + SSE API，接口形状对齐 dsh-web-service。
// 零依赖 Node（>=18）。运行：node service.mjs [--config <path>] [--port N] [--data-dir <dir>]
//
// 应用构建（路由/服务器的组装）在 server/app.mjs 的 createApp()；本文件只负责进程侧：
// CLI 参数、配置装载、日志落盘、listen、engine warmup 与信号处理（行为与抽取前一致）。
import { readFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { createApp, DEFAULT_CONFIG, DEFAULT_RUNTIME_PREFS, SERVICE_VERSION } from './app.mjs'

// ---------- CLI 参数 / 数据目录 / 配置路径（保持原样） ----------

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--config') out.config = argv[++i]
    else if (a === '--port') out.port = Number(argv[++i])
    else if (a === '--data-dir') out.dataDir = argv[++i]
  }
  return out
}

const cliArgs = parseArgs(process.argv)
const dataDir = cliArgs.dataDir || process.env.ZCODE_WS_DATA_DIR || path.join(os.homedir(), '.zcode', 'zcode-web-service')
const configPath = cliArgs.config || process.env.ZCODE_WS_CONFIG || path.join(dataDir, 'config.json')

async function loadConfig() {
  let fileCfg = {}
  if (existsSync(configPath)) {
    try { fileCfg = JSON.parse(await readFile(configPath, 'utf8')) }
    catch (e) { console.error(`[config] failed to parse ${configPath}: ${e.message}`) }
  }
  const cfg = { ...DEFAULT_CONFIG, ...fileCfg }
  cfg.runtimePreferences = { ...DEFAULT_RUNTIME_PREFS, ...(fileCfg.runtimePreferences || {}) }
  if (!Array.isArray(cfg.apiKeys)) cfg.apiKeys = []
  return cfg
}

// ---------- 日志（保持原样：console + dataDir/logs/service.log） ----------

let logStream = null
async function initLog() {
  await mkdir(path.join(dataDir, 'logs'), { recursive: true })
  const { createWriteStream } = await import('node:fs')
  logStream = createWriteStream(path.join(dataDir, 'logs', 'service.log'), { flags: 'a' })
}
function log(level, msg, extra) {
  const line = `${new Date().toISOString()} [${level}] ${msg}${extra ? ' ' + JSON.stringify(extra).slice(0, 500) : ''}`
  console.error(line)
  logStream?.write(line + '\n')
}

// ---------- main ----------

async function main() {
  await mkdir(dataDir, { recursive: true })
  await initLog()
  const cfg = await loadConfig()
  if (Number.isInteger(cliArgs.port) && cliArgs.port >= 0) cfg.port = cliArgs.port // 含 --port 0（随机端口）
  const prefix = cfg.pathPrefix || '/api/v1'

  const app = await createApp({ cfg, dataDir, log: (level, msg, extra) => log(level, msg, extra) })
  const { engine, keyStore } = app

  const listened = await app.listen({ port: cfg.port, bind: cfg.bind })
  if (listened?.port) cfg.port = listened.port // port 0（随机端口）时日志/状态接口读到实际端口
  log('info', `zcode-web-service ${SERVICE_VERSION} listening on http://${cfg.bind}:${cfg.port}${prefix}`)
  log('info', `data dir: ${dataDir} | config: ${configPath} | allowRemote=${cfg.allowRemote} | defaultMode=${cfg.defaultMode} | auth=${keyStore.isEnforced()}`)

  engine.ensureReady().catch(e => log('warn', `engine warmup failed (will retry on demand): ${e.message}`))

  const shutdown = sig => {
    log('info', `received ${sig}, shutting down`)
    // app.close() = engine.stop + server.close + onenatRelay.close（停止受管 onenat-client）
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
