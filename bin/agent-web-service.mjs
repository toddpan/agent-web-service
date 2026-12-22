#!/usr/bin/env node
// agent-web-service — *-web-service 插件家族统一启动器（薄壳）
//
// 所有子命令都只是「找到对应插件包的入口文件并转调」，自身不实现任何业务逻辑：
//   engines  —— 展示 lib/engines.mjs 的引擎表（只读探测 agent CLI --version）
//   start    —— spawn <包>/server/service.mjs（stdio 继承，信号转发，退出码跟随）
//   status   —— 读数据目录 config.json 的端口，GET /healthz（2 秒超时）
//   onenat   —— 转调 <包>/server/onenat-cli.mjs（stdio 继承，支持交互式设备码登录）
//   contract —— 转调 scripts/contract-all.mjs
//   check    —— 转调 scripts/check-sync.mjs
//   sync     —— 转调 scripts/sync-all.mjs
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  ENGINES,
  KIND_DSH_PLUGIN,
  PROJECT_ROOT,
  cliEngines,
  defaultEngine,
  detectAgentCli,
  engineById,
  engineDataDir,
  installedPackage,
  umbrellaVersion,
} from '../lib/engines.mjs'

import {
  cmdHub,
  cmdHubStatus,
  cmdLogin,
  cmdLogout,
  cmdScan,
  cmdSetup,
  cmdToggleEngine,
} from '../lib/hub-cli.mjs'

const HELP = `agent-web-service <command> — CLI Agent 统一节点服务（1 次绑定 = 1 条 oneNat 隧道 = 多应用端口映射）

常用命令（推荐）：
  setup [--engine auto|all|…] [--skip-login] [--uninstall]
                                          一键安装并启动唯一后台服务（launchd / systemd），
                                          自动探测本机 CLI 应用并引导绑定 oneNat
  login  [--server URL] [--name 节点名]   节点级一键绑定 oneNat（仅需登录 1 次，托管全部启用应用）
  logout                                  解绑本机 oneNat 隧道并吊销托管密钥
  status [--json]                         查看本机隧道状态、各应用端口与公网 API 入口
  scan                                    扫描新安装的 agent CLI 并自动热同步到 oneNat（无需重登）
  enable <engine> / disable <engine>      启停某个 CLI 应用并热同步到 oneNat
  hub [--port 3079]                       前台运行统一 Hub 守护进程（本地控制台 http://127.0.0.1:3079）

其他与兼容命令：
  engines                                 列出家族引擎（CLI 探测、默认端口、数据目录）
  start [--engine <id>] [service 参数…]    单独前台启动某个引擎的 Web 服务
  onenat <login|status|logout>            等价于节点级 login/status/logout（传 <engine> 则兼容旧单引擎 CLI）
  contract [--target <dir>]               跑契约一致性套件
  check                                   共享模块漂移 + 契约快照漂移校验
  sync                                    重新分发共享模块与契约快照到各包
  version | help

说明：DSH 插件继续在 DSH 宿主内使用独立 oneNat 隧道，不由本 Hub 托管。
`

function fail(msg, code) {
  console.error(msg)
  process.exit(code)
}

/** 打印引擎一览（只读信息 + 只读 --version 探测） */
function cmdEngines() {
  console.log(`agent-web-service 引擎一览（${ENGINES.length} 个）`)
  console.log('')
  for (const engine of ENGINES) {
    const kindLabel = engine.kind === 'dsh-plugin' ? 'DSH 插件形态 · 不在本启动器内托管' : 'CLI 型插件'
    console.log(`■ ${engine.id} — ${engine.host}（${kindLabel}）`)
    const installed = installedPackage(engine)
    const installedLabel = installed ? `已安装 ${installed.version}` : '未安装（npm install 后可用，或全局安装 agent-web-service 时随依赖就位）'
    console.log(`  npm 包：${engine.pkg}（${installedLabel}）`)
    if (engine.kind === 'dsh-plugin') {
      console.log(`  安装方式：${engine.notes}`)
      console.log('  数据目录 / 默认端口：由 DSH 宿主管理（服务端口与监听地址在 DSH 设置页配置）')
      console.log(`  oneNat CLI：${engine.onenatCli}（由 DSH 插件提供，装进 DSH 后可用）`)
      console.log('')
      continue
    }
    const det = detectAgentCli(engine)
    if (det.found) {
      const via = det.via === 'app' ? 'APP 内置' : 'PATH'
      console.log(`  agent CLI：✓ ${det.path}${det.version ? `（--version → ${det.version}）` : '（--version 未返回版本）'}〔${via}〕`)
    } else {
      console.log(`  agent CLI：未检测到（PATH 上无 ${engine.detect.binName}${engine.detect.appPath ? `，且 ${engine.detect.appPath} 不存在` : ''}）`)
    }
    console.log(`  默认端口：${engine.defaultPort ?? '待确认'}${engine.notes ? `（${engine.notes}）` : ''}`)
    console.log(`  数据目录：${engineDataDir(engine)}`)
    console.log(`  oneNat CLI：${engine.onenatCli}`)
    console.log('')
  }
}

/** start [--engine <id>] [透传参数…] */
function cmdStart(argv) {
  let engine
  let rest = argv
  if (argv[0] === '--engine' || argv[0]?.startsWith('--engine=')) {
    const inline = argv[0].startsWith('--engine=')
    const id = inline ? argv[0].slice('--engine='.length) : argv[1]
    rest = inline ? argv.slice(1) : argv.slice(2)
    if (!id) fail('错误：--engine 需要一个引擎 id（见 agent-web-service engines）', 2)
    engine = engineById(id)
  } else {
    engine = defaultEngine()
    if (!engine) {
      fail('错误：未检测到任何 agent CLI（zcode / claude / codex），无法选择缺省引擎；请用 --engine <id> 显式指定', 1)
    }
  }
  if (!engine) {
    fail(`错误：未知引擎。可用引擎：${ENGINES.map(e => e.id).join('、')}（dsh 为插件形态，不能 start）`, 2)
  }
  if (engine.kind === 'dsh-plugin') {
    fail([
      `错误：${engine.id} 不是独立 CLI 型服务，不能由本启动器启动。`,
      `${engine.pkg} 是装进 DSH（DeepSeek Harness）宿主的插件形态：`,
      '  dsh plugin --profile web add https://github.com/toddpan/dsh-webapi/releases/latest/download/dsh-web-service.tgz',
      '安装与配置详见 packages/dsh-web-service/INSTALL.md（合并项目内）或该插件仓库的 README。',
    ].join('\n'), 1)
  }
  const pkg = installedPackage(engine)
  if (!pkg) {
    fail(`错误：${engine.pkg} 未安装。请在合并项目根目录执行 npm install（workspace 软链），或全局安装 agent-web-service。`, 1)
  }
  const servicePath = path.join(pkg.dir, 'server', 'service.mjs')
  if (!existsSync(servicePath)) {
    fail(`错误：${engine.pkg} 缺少 server/service.mjs，安装可能不完整（${pkg.dir}）`, 1)
  }

  const child = spawn(process.execPath, [servicePath, ...rest], { stdio: 'inherit' })
  // 信号转发：本进程只是薄壳，把 SIGINT/SIGTERM 原样转给子进程，退出码跟随子进程
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      try { child.kill(sig) } catch { /* 子进程可能已退出 */ }
    })
  }
  child.on('exit', (code, signal) => {
    process.exit(code === null ? 1 : code)
  })
  child.on('error', (e) => {
    fail(`错误：无法启动 ${engine.pkg} 的服务进程：${e.message}`, 1)
  })
}

/** status [--engine <id>]：优先展示统一 Hub + oneNat 单隧道视图；Hub 未运行时回退逐端口 /healthz 探测 */
async function cmdStatus(argv) {
  let only = null
  if (argv[0] === '--engine' || argv[0]?.startsWith('--engine=')) {
    only = argv[0].startsWith('--engine=') ? argv[0].slice('--engine='.length) : argv[1]
    if (!engineById(only)) fail(`错误：未知引擎：${only}。可用引擎：${ENGINES.map(e => e.id).join('、')}`, 2)
  } else {
    if (await cmdHubStatus(argv)) process.exit(0)
  }
  const engines = only ? [engineById(only)] : cliEngines()
  let anyRunning = false
  for (const engine of engines) {
    if (engine.kind === 'dsh-plugin') {
      console.log(`- ${engine.id}：DSH 插件形态，服务由 DSH 宿主管理，本启动器不探测`)
      continue
    }
    const pkg = installedPackage(engine)
    if (!pkg) {
      console.log(`- ${engine.id}：${engine.pkg} 未安装（跳过）`)
      continue
    }
    const dataDir = engineDataDir(engine)
    let cfg = {}
    try {
      cfg = JSON.parse(readFileSync(path.join(dataDir, 'config.json'), 'utf8'))
    } catch { /* 无配置文件：用引擎默认值 */ }
    const port = Number.isInteger(cfg.port) ? cfg.port : engine.defaultPort
    const prefix = cfg.pathPrefix || '/api/v1'
    if (!Number.isInteger(port)) {
      console.log(`- ${engine.id}：端口未知（${engine.notes}），跳过探测`)
      continue
    }
    const url = `http://127.0.0.1:${port}${prefix}/healthz`
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) })
      const body = await res.json().catch(() => null)
      const okFlag = res.ok ? 'ok' : `HTTP ${res.status}`
      if (res.ok) anyRunning = true
      console.log(`- ${engine.id}：${res.ok ? '✓ 运行中' : `✗ 响应异常`} ${url} → ${okFlag}${body && body.version ? `（版本 ${body.version}）` : ''}`)
    } catch (e) {
      const reason = e?.name === 'TimeoutError' ? '超时（2 秒）' : '连接失败'
      console.log(`- ${engine.id}：✗ 未运行（${url} ${reason}；默认端口 ${port}，数据目录 ${dataDir}）`)
    }
  }
  process.exit(0)
}

/** onenat [engine] <login|status|logout|logs>：不指定引擎时直接走节点级单隧道绑定，指定引擎则兼容旧单引擎 CLI */
async function cmdOnenat(argv) {
  const [first, ...rest] = argv
  if (!first || first === 'login' || first === 'bind') {
    await cmdLogin(first ? rest : [])
    return
  }
  if (first === 'logout' || first === 'unbind') {
    await cmdLogout(rest)
    return
  }
  if (first === 'status') {
    if (!(await cmdHubStatus(rest))) {
      console.log('Hub 未运行；请运行 `agent-web-service setup` 或 `agent-web-service login`。')
    }
    return
  }
  const engineId = first
  const engine = engineById(engineId)
  if (!engine) fail(`错误：未知引擎：${engineId}。提示：节点级绑定请直接运行 \`agent-web-service login\``, 2)
  if (engine.kind === 'dsh-plugin') {
    fail([
      `错误：${engine.id} 的 oneNat CLI 随 DSH 插件装进 DSH 宿主后可用（bin 名 ${engine.onenatCli}）。`,
      '本启动器不托管 DSH 插件；安装方式见 packages/dsh-web-service/INSTALL.md。',
    ].join('\n'), 1)
  }
  const pkg = installedPackage(engine)
  if (!pkg) fail(`错误：${engine.pkg} 未安装，无法运行 ${engine.onenat}。`, 1)
  const cliPath = path.join(pkg.dir, 'server', 'onenat-cli.mjs')
  if (!existsSync(cliPath)) fail(`错误：${engine.pkg} 缺少 server/onenat-cli.mjs（${pkg.dir}）`, 1)
  const child = spawn(process.execPath, [cliPath, ...rest], { stdio: 'inherit' })
  child.on('exit', (code) => process.exit(code === null ? 1 : code))
  child.on('error', (e) => fail(`错误：无法运行 ${engine.onenat}：${e.message}`, 1))
}

/** 转调 scripts/ 下的开发脚本（check / sync / contract） */
function runScript(scriptName, argv) {
  const scriptPath = path.join(PROJECT_ROOT, 'scripts', scriptName)
  if (!existsSync(scriptPath)) fail(`错误：找不到 scripts/${scriptName}（仅源码仓内可用；npm 全局安装的伞包不含 scripts/）`, 1)
  const r = spawnSync(process.execPath, [scriptPath, ...argv], { stdio: 'inherit' })
  process.exit(r.status === null ? 1 : r.status)
}

// ---------- 分发 ----------
const [, , command, ...rest] = process.argv

switch (command || 'help') {
  case 'setup':
    await cmdSetup(rest)
    break
  case 'hub':
    await cmdHub(rest)
    break
  case 'login':
  case 'bind':
    await cmdLogin(rest)
    break
  case 'logout':
  case 'unbind':
    await cmdLogout(rest)
    break
  case 'scan':
    await cmdScan(rest)
    break
  case 'enable':
    await cmdToggleEngine(rest, true)
    break
  case 'disable':
    await cmdToggleEngine(rest, false)
    break
  case 'engines':
    cmdEngines()
    break
  case 'start':
    cmdStart(rest)
    break
  case 'status':
    await cmdStatus(rest)
    break
  case 'onenat':
    await cmdOnenat(rest)
    break
  case 'contract':
    runScript('contract-all.mjs', rest)
    break
  case 'check':
    runScript('check-sync.mjs', [])
    break
  case 'sync':
    runScript('sync-all.mjs', [])
    break
  case 'version':
  case '--version':
  case '-v':
    console.log(`agent-web-service v${umbrellaVersion()}`)
    break
  case 'help':
  case '--help':
  case '-h':
  default:
    console.log(HELP)
    break
}
