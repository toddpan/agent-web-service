// hub-cli.mjs — 极简节点级命令行：setup / hub / login / logout / status / scan / enable / disable
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { cliEngines, detectAgentCli, engineById, installedPackage, PROJECT_ROOT } from './engines.mjs'
import {
  DEFAULT_HUB_DIR,
  DEFAULT_ONENAT_URL,
  HubOnenatRelay,
  cleanOnenatServerUrl,
  detectLegacyEngineRelays,
} from './hub-relay.mjs'
import { AgentHub, DEFAULT_HUB_PORT, loadOrInitHubConfig, saveHubConfig } from './hub.mjs'

function parseHubFlags(argv) {
  let server, name, port, engineMode, json = false, noBrowser = false, skipLogin = false, withLogin = false, uninstall = false
  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--json') { json = true; continue }
    if (a === '--no-browser') { noBrowser = true; continue }
    if (a === '--skip-login' || a === '--no-prompt') { skipLogin = true; continue }
    if (a === '--login') { withLogin = true; continue }
    if (a === '--uninstall') { uninstall = true; continue }
    if (a === '--server' || a === '-s') { server = argv[++i]; continue }
    if (a.startsWith('--server=')) { server = a.slice('--server='.length); continue }
    if (a === '--name' || a === '-n') { name = argv[++i]; continue }
    if (a.startsWith('--name=')) { name = a.slice('--name='.length); continue }
    if (a === '--port' || a === '-p') { port = Number(argv[++i]) || undefined; continue }
    if (a.startsWith('--port=')) { port = Number(a.slice('--port='.length)) || undefined; continue }
    if (a === '--engine') { engineMode = argv[++i]; continue }
    if (a.startsWith('--engine=')) { engineMode = a.slice('--engine='.length); continue }
    positionals.push(a)
  }
  return { server, name, port, engineMode, json, noBrowser, skipLogin, withLogin, uninstall, positionals }
}

function hubBaseUrl(port) {
  const cfg = loadOrInitHubConfig(DEFAULT_HUB_DIR)
  const p = Number(port) || cfg.hubPort || DEFAULT_HUB_PORT
  return `http://127.0.0.1:${p}`
}

async function hubRequest(endpoint, method = 'GET', body, port) {
  const base = hubBaseUrl(port)
  const res = await fetch(`${base}${endpoint}`, {
    method,
    headers: {
      accept: 'application/json',
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const payload = await res.json().catch(() => ({}))
  if (!res.ok || payload?.ok === false) {
    throw new Error(String(payload?.error || `HTTP ${res.status}`))
  }
  return payload?.data
}

async function isHubRunning(port) {
  try {
    const res = await fetch(`${hubBaseUrl(port)}/api/healthz`, { signal: AbortSignal.timeout(1200) })
    return res.ok
  } catch {
    return false
  }
}

function tryOpenBrowser(url) {
  try {
    if (process.platform === 'darwin') {
      spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
    } else if (process.platform === 'linux' && process.env.DISPLAY) {
      spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
    }
  } catch { /* 无桌面环境忽略 */ }
}

function printCodeBanner(userCode, verifyUrl, serverUrl, deviceName, modeLabel) {
  const line = '─'.repeat(58)
  console.log('')
  console.log(`┌${line}┐`)
  console.log(`│  oneNat 节点一键绑定（${modeLabel}）`)
  console.log(`├${line}┤`)
  console.log(`│  服务端   : ${serverUrl}`)
  console.log(`│  节点名称 : ${deviceName}`)
  console.log(`│  设备码   : ${userCode}`)
  console.log(`│  确认链接 : ${verifyUrl}`)
  console.log(`└${line}┘`)
  console.log('')
  console.log('请在浏览器打开上方链接，登录 oneNat 并点击「确认绑定此设备」（仅需 1 次，托管本机全部 CLI 应用）...')
}

function printStatusTable(data) {
  const r = data.relay
  console.log(`本地管理台 : http://127.0.0.1:${data.hub.port}（状态目录 ${data.hub.hubDir}）`)
  console.log('')
  console.log('本地 Web Service API（装完即用，不绑定 oneNat 也可直接调用）：')
  for (const e of data.engines) {
    const state = e.running ? '✓ 运行中' : e.enabled ? '… 启动中/未运行' : '· 未启用'
    const localApi = `http://127.0.0.1:${e.port}/api/v1`
    const pub = e.mapping?.publicApiUrl ? `  | 公网: ${e.mapping.publicApiUrl}` : ''
    const cli = e.cliDetected ? '' : '（未检测到 CLI）'
    console.log(`  • ${e.appName.padEnd(12)} ${state.padEnd(10)} ${localApi}${pub}${cli}`)
  }
  console.log('')
  console.log(`公网映射（oneNat，可选）: ${r.bound ? `${r.phase}（节点 ${r.deviceName} · 账号 ${r.owner || '-'} · ${r.serverUrl} · 隧道 ${r.tunnelId || '连接中'}）` : '未启用（如需公网访问，可随时运行 `agent-web-service login`）'}`)
  if (r.error) console.log(`oneNat 提示 : ${r.error}`)
  if (data.legacyRelays?.length) {
    console.log('')
    console.log(`⚠️  检测到 ${data.legacyRelays.length} 个旧版单引擎独立 oneNat 绑定（会重复占用隧道）：`)
    for (const l of data.legacyRelays) {
      console.log(`   - ${l.appName}: 可运行 \`${l.onenatCli} logout\` 解绑旧隧道`)
    }
  }
}

/**
 * 打印首个托管 API Key 的位置、取值方式与带 Key 调用示例（setup 完成输出）。
 * items: ensureAllManagedKeys() 的 keys[]（含 engineId/appName/port/plaintext/keysFile）。
 * 纯打印函数（不触网），便于单测；返回成功生成 Key 的条目列表。
 */
export function renderFirstApiKeyGuidance(items) {
  const ok = (Array.isArray(items) ? items : []).filter(k => k && k.plaintext && k.port)
  if (!ok.length) return []
  const first = ok[0]
  console.log('\n🔑 首个 API Key 已自动生成（数据面 Bearer 鉴权用，调用时带上即可）：')
  for (const k of ok) {
    console.log(`  • ${k.appName}: Key 文件 ${k.keysFile || '(未知)'}`)
  }
  console.log('\n从 Key 文件取首个 active Key 明文（任选其一）：')
  console.log(`  KEY=$(jq -r '[.keys[] | select(.status=="active") | .plaintext][0]' ${first.keysFile})`)
  console.log(`  KEY=$(node -e 'const s=require(process.argv[1]);process.stdout.write((s.keys.find(k=>k.status==="active")||{}).plaintext||"")' ${first.keysFile})`)
  console.log('\n首次调用示例（可直接复制执行，Key 已就位）：')
  console.log(`  KEY='${first.plaintext}'`)
  console.log(`  curl -s http://127.0.0.1:${first.port}/api/v1/chat/completions \\`)
  console.log(`    -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \\`)
  console.log(`    -d '{"model":"default","messages":[{"role":"user","content":"你好"}]}'`)
  console.log('')
  return ok
}

/** setup 收尾：经回环让 Hub 确保各运行中引擎的托管 Key 存在，并打印取用指引。
 * 失败不阻断 setup（Key 也可稍后在管理页手工创建），仅告警。 */
export async function printFirstApiKeyGuidance(hubPort) {
  let data
  try {
    data = await hubRequest('/api/keys/ensure', 'POST', {}, hubPort)
  } catch (err) {
    console.log(`\n⚠️ 未能自动生成首个 API Key（${err?.message || err}）；可稍后在管理页手工创建。`)
    return []
  }
  return renderFirstApiKeyGuidance(data?.keys)
}

/** 前台运行 Hub 守护进程（launchd / systemd / 开发调试均调用此入口）。 */
export async function cmdHub(argv) {
  const flags = parseHubFlags(argv)
  const hub = new AgentHub({ port: flags.port })
  await hub.start()
  const shutdown = async () => {
    await hub.close()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

/** 节点级一键绑定 oneNat（1 次授权 = 1 条隧道托管本机全部启用 CLI 应用）。 */
export async function cmdLogin(argv) {
  const flags = parseHubFlags(argv)
  const cfg = loadOrInitHubConfig(DEFAULT_HUB_DIR)
  const deviceName = flags.name || cfg.nodeName || os.hostname()
  const serverUrl = flags.server ? cleanOnenatServerUrl(flags.server) : (cfg.defaultOnenatUrl || DEFAULT_ONENAT_URL)
  if (flags.name || flags.server) {
    if (flags.name) cfg.nodeName = deviceName
    if (flags.server) cfg.defaultOnenatUrl = serverUrl
    saveHubConfig(cfg, DEFAULT_HUB_DIR)
  }

  const running = await isHubRunning(flags.port)
  if (running) {
    const started = await hubRequest('/api/onenat/device/start', 'POST', { serverUrl, name: deviceName }, flags.port)
    const p = started.pending
    if (!p) throw new Error('未能获取设备授权码')
    if (!flags.json) {
      printCodeBanner(p.userCode, p.verificationUriComplete, p.serverUrl, p.deviceName, '热绑定 · 实时生效')
      if (!flags.noBrowser) tryOpenBrowser(p.verificationUriComplete)
    }
    const deadline = Date.now() + 600_000
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, Math.max(2000, (p.intervalSec || 3) * 1000)))
      const st = await hubRequest('/api/status', 'GET', undefined, flags.port)
      if (st.relay.bound && !st.relay.pending) {
        // 等待隧道上线最多 12s，让用户直接看到公网地址
        const waitOnline = Date.now() + 12_000
        let latest = st
        while (Date.now() < waitOnline && latest.relay.phase !== 'online') {
          await new Promise(r => setTimeout(r, 1500))
          latest = await hubRequest('/api/status', 'GET', undefined, flags.port)
        }
        if (flags.json) {
          console.log(JSON.stringify(latest, null, 2))
        } else {
          console.log('\n✓ 绑定成功！本机所有已启用应用已同步到同一条 oneNat 隧道：\n')
          printStatusTable(latest)
        }
        return
      }
      if (!st.relay.pending && st.relay.error) {
        throw new Error(st.relay.error)
      }
    }
    throw new Error('等待浏览器确认超时')
  }

  // 离线预绑定：Hub 尚未运行时直接完成设备码授权并落盘，Hub 启动后自动上线
  const relay = new HubOnenatRelay({ hubDir: DEFAULT_HUB_DIR, defaultServerUrl: serverUrl })
  const tunnel = await relay.ensureTunnel()
  const tst = await tunnel.status()
  const clientId = tst.clientId || randomBytes(18).toString('hex')
  const codeRes = await fetch(serverUrl + '/api/device/code', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ client_id: clientId, name: deviceName, app_type: 'agent-web-service' }),
    signal: AbortSignal.timeout(15_000),
  })
  const codeData = await codeRes.json().catch(() => ({}))
  if (!codeRes.ok) throw new Error(codeData.error || `申请设备码失败：HTTP ${codeRes.status}`)
  const verifyUrl = codeData.verification_uri_complete || `${serverUrl}/device?code=${encodeURIComponent(codeData.user_code)}`
  if (!flags.json) {
    printCodeBanner(codeData.user_code, verifyUrl, serverUrl, deviceName, '离线预绑定 · Hub 启动后自动上线')
    if (!flags.noBrowser) tryOpenBrowser(verifyUrl)
  }
  let intervalMs = Math.max(2000, Number(codeData.interval || 3) * 1000)
  const deadline = Date.now() + Number(codeData.expires_in || 600) * 1000
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, intervalMs))
    const tokRes = await fetch(serverUrl + '/api/device/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ device_code: codeData.device_code }),
      signal: AbortSignal.timeout(15_000),
    })
    const tokData = await tokRes.json().catch(() => ({}))
    if (tokData.status === 'authorization_pending' || tokData.status === 'pending' || tokRes.status === 202) continue
    if (tokData.status === 'slow_down') {
      intervalMs = Math.max(intervalMs + 2000, Number(tokData.interval || 5) * 1000)
      continue
    }
    if (tokData.status === 'approved' && tokData.device_token) {
      await relay.storeDeviceToken({
        serverUrl,
        owner: String(tokData.owner || ''),
        deviceName: String(tokData.name || deviceName),
        token: String(tokData.device_token),
        autoStart: true,
      })
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, bound: true, offline: true, serverUrl, owner: tokData.owner, deviceName: tokData.name || deviceName }, null, 2))
      } else {
        console.log('\n✓ 预绑定完成！运行 `agent-web-service setup`（或 `agent-web-service hub`）启动服务后将自动建连上线。')
        const legacy = detectLegacyEngineRelays()
        if (legacy.length) {
          console.log(`⚠️  检测到 ${legacy.length} 个旧版单引擎绑定，建议执行对应 \`<engine>-onenat logout\` 避免重复隧道。`)
        }
      }
      return
    }
    throw new Error(tokData.error || '授权未通过')
  }
  throw new Error('等待浏览器确认超时')
}

export async function cmdLogout(argv) {
  const flags = parseHubFlags(argv)
  if (await isHubRunning(flags.port)) {
    await hubRequest('/api/onenat/unbind', 'POST', {}, flags.port)
    console.log('✓ 已解绑本机 oneNat 隧道并吊销托管密钥。')
    return
  }
  const relay = new HubOnenatRelay({ hubDir: DEFAULT_HUB_DIR })
  await relay.unbind()
  console.log('✓ 已解绑本地 oneNat 凭证。')
}

export async function cmdHubStatus(argv) {
  const flags = parseHubFlags(argv)
  if (await isHubRunning(flags.port)) {
    const data = await hubRequest('/api/status', 'GET', undefined, flags.port)
    if (flags.json) console.log(JSON.stringify(data, null, 2))
    else printStatusTable(data)
    return true
  }
  return false
}

export async function cmdScan(argv) {
  const flags = parseHubFlags(argv)
  if (await isHubRunning(flags.port)) {
    const data = await hubRequest('/api/scan', 'POST', {}, flags.port)
    if (flags.json) {
      console.log(JSON.stringify(data, null, 2))
      return
    }
    if (data.newlyEnabled?.length) {
      console.log(`✓ 新发现并启用应用：${data.newlyEnabled.join('、')}（已自动热同步到 oneNat，无需重新登录）\n`)
    } else {
      console.log('· 未发现新的本机 agent CLI，已同步当前应用列表。\n')
    }
    printStatusTable(data)
    return
  }
  const cfg = loadOrInitHubConfig(DEFAULT_HUB_DIR)
  const added = []
  for (const e of cliEngines()) {
    if (installedPackage(e) && detectAgentCli(e).found && !cfg.engines[e.id]?.enabled) {
      cfg.engines[e.id] = { enabled: true, port: cfg.engines[e.id]?.port || e.defaultPort }
      added.push(e.id)
    }
  }
  saveHubConfig(cfg, DEFAULT_HUB_DIR)
  console.log(added.length ? `✓ 已写入配置新增应用：${added.join('、')}（启动 Hub 后自动上线）` : '· 未发现新的本机 agent CLI。')
}

export async function cmdToggleEngine(argv, enabled) {
  const flags = parseHubFlags(argv)
  const id = flags.positionals[0]
  if (!id || !engineById(id) || engineById(id).kind !== 'cli') {
    throw new Error(`请指定 CLI 引擎名：${cliEngines().map(e => e.id).join(' / ')}`)
  }
  if (await isHubRunning(flags.port)) {
    const data = await hubRequest(`/api/engines/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, 'POST', flags.port ? { port: flags.port } : {}, undefined)
    console.log(`✓ 已${enabled ? '启用' : '停用'} ${id} 并热同步到 oneNat：\n`)
    printStatusTable(data)
    return
  }
  const cfg = loadOrInitHubConfig(DEFAULT_HUB_DIR)
  cfg.engines[id] = { enabled, port: cfg.engines[id]?.port || engineById(id).defaultPort }
  saveHubConfig(cfg, DEFAULT_HUB_DIR)
  console.log(`✓ 已在配置中${enabled ? '启用' : '停用'} ${id}（Hub 启动后生效）。`)
}

/** Linux：检测 systemd 用户总线是否可用（root SSH、容器内通常不可用）。 */
function userSystemdAvailable() {
  const xdg = process.env.XDG_RUNTIME_DIR
  if (!xdg || !existsSync(xdg)) return false
  return spawnSync('systemctl', ['--user', 'show-environment'], { stdio: 'ignore' }).status === 0
}

/** Linux：检测系统级 systemd 是否可注册服务（需 root 且系统 systemd 正在运行）。 */
function systemSystemdAvailable() {
  return typeof process.getuid === 'function' && process.getuid() === 0 && existsSync('/run/systemd/system')
}

/** 一键安装/注册 1 个系统后台服务（launchd / systemd）+ 可选立刻绑定 oneNat。 */
export async function cmdSetup(argv) {
  const flags = parseHubFlags(argv)
  const hubBin = path.join(PROJECT_ROOT, 'bin', 'agent-web-service.mjs')
  const logDir = path.join(DEFAULT_HUB_DIR, 'logs')
  mkdirSync(logDir, { recursive: true, mode: 0o700 })

  if (flags.uninstall) {
    if (process.platform === 'darwin') {
      const label = 'com.agent-web-service.hub'
      const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`)
      spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${label}`], { stdio: 'ignore' })
      rmSync(plist, { force: true })
      console.log('✓ 已停止并移除 macOS launchd 服务 com.agent-web-service.hub（数据保留在 ~/.agent-web-service）')
    } else if (process.platform === 'linux') {
      spawnSync('systemctl', ['--user', 'disable', '--now', 'agent-web-service.service'], { stdio: 'ignore' })
      const userUnit = path.join(os.homedir(), '.config', 'systemd', 'user', 'agent-web-service.service')
      rmSync(userUnit, { force: true })
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
      // 清理可能存在的系统级服务（setup 在 root + 系统 systemd 环境下注册）
      const sysUnit = '/etc/systemd/system/agent-web-service.service'
      if (existsSync(sysUnit)) {
        spawnSync('systemctl', ['disable', '--now', 'agent-web-service.service'], { stdio: 'ignore' })
        rmSync(sysUnit, { force: true })
        spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore' })
      }
      // 清理可能存在的 nohup 回落进程
      const pidFile = path.join(DEFAULT_HUB_DIR, 'hub.pid')
      if (existsSync(pidFile)) {
        const pid = Number(readFileSync(pidFile, 'utf8').trim())
        if (pid > 0) {
          try { process.kill(pid, 'SIGTERM') } catch { /* 进程已退出 */ }
        }
        rmSync(pidFile, { force: true })
      }
      console.log('✓ 已停止并移除 agent-web-service 后台服务（数据保留在 ~/.agent-web-service）')
    }
    return
  }

  // 1. 初始化/更新配置
  const cfg = loadOrInitHubConfig(DEFAULT_HUB_DIR)
  if (flags.name) cfg.nodeName = flags.name
  if (flags.server) cfg.defaultOnenatUrl = cleanOnenatServerUrl(flags.server)
  if (flags.port) cfg.hubPort = flags.port
  if (flags.engineMode) {
    const wanted = flags.engineMode === 'all'
      ? new Set(cliEngines().map(e => e.id))
      : flags.engineMode === 'auto'
        ? new Set(cliEngines().filter(e => installedPackage(e) && detectAgentCli(e).found).map(e => e.id))
        : new Set(flags.engineMode.split(',').map(s => s.trim()).filter(Boolean))
    for (const e of cliEngines()) {
      cfg.engines[e.id] = { enabled: wanted.has(e.id), port: cfg.engines[e.id]?.port || e.defaultPort }
    }
  }
  saveHubConfig(cfg, DEFAULT_HUB_DIR)

  // 2. 注册单一 OS 后台服务（替代旧版 5 个独立服务）
  const envPath = process.env.PATH || '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin'
  const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
  if (process.platform === 'darwin') {
    const label = 'com.agent-web-service.hub'
    const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents')
    mkdirSync(plistDir, { recursive: true })
    const plistPath = path.join(plistDir, `${label}.plist`)
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xmlEsc(label)}</string>
  <key>ProgramArguments</key><array>
    <string>${xmlEsc(process.execPath)}</string>
    <string>${xmlEsc(hubBin)}</string>
    <string>hub</string>
  </array>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>${xmlEsc(envPath)}</string>
    <key>HOME</key><string>${xmlEsc(os.homedir())}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xmlEsc(path.join(logDir, 'hub.out.log'))}</string>
  <key>StandardErrorPath</key><string>${xmlEsc(path.join(logDir, 'hub.err.log'))}</string>
</dict></plist>
`
    writeFileSync(plistPath, plist, 'utf8')
    const uid = process.getuid()
    const domain = `gui/${uid}`
    const target = `${domain}/${label}`
    // bootout 在 macOS 上是异步卸载：先触发 bootout，再轮询等待旧服务彻底退出，避免立即 bootstrap 撞上 Error 5
    spawnSync('launchctl', ['bootout', target], { stdio: 'ignore' })
    const unloadDeadline = Date.now() + 8_000
    while (Date.now() < unloadDeadline) {
      const chk = spawnSync('launchctl', ['print', target], { stdio: 'ignore' })
      if (chk.status !== 0) break
      await new Promise(r => setTimeout(r, 250))
    }
    spawnSync('launchctl', ['enable', target], { stdio: 'ignore' })
    let boot
    for (let attempt = 1; attempt <= 6; attempt++) {
      boot = spawnSync('launchctl', ['bootstrap', domain, plistPath], { encoding: 'utf8' })
      if (boot.status === 0) break
      const errText = `${boot.stderr || ''}${boot.stdout || ''}`
      // 偶发卸载尾迹或已加载态：短暂退避重试，第 3 次起补一次 bootout
      if (attempt === 3) spawnSync('launchctl', ['bootout', target], { stdio: 'ignore' })
      if (!/Input\/output error|already loaded|in progress|try again/i.test(errText) && attempt >= 2) break
      await new Promise(r => setTimeout(r, 400 * attempt))
    }
    if (!boot || boot.status !== 0) {
      throw new Error(`注册 launchd 服务失败：${(boot?.stderr || boot?.stdout || '').trim()}`)
    }
    spawnSync('launchctl', ['kickstart', '-k', target], { stdio: 'ignore' })
  } else if (process.platform === 'linux') {
    const hubUnitBody = `[Unit]
Description=agent-web-service unified hub (single oneNat tunnel for CLI agents)
After=network-online.target

[Service]
Type=simple
ExecStart=${process.execPath} ${hubBin} hub
Environment=PATH=${envPath}
Environment=HOME=${os.homedir()}
Restart=always
RestartSec=3
`
    if (userSystemdAvailable()) {
      const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user')
      mkdirSync(unitDir, { recursive: true })
      const unitPath = path.join(unitDir, 'agent-web-service.service')
      writeFileSync(unitPath, `${hubUnitBody}
[Install]
WantedBy=default.target
`, 'utf8')
      spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore' })
      const en = spawnSync('systemctl', ['--user', 'enable', '--now', 'agent-web-service.service'], { encoding: 'utf8' })
      if (en.status !== 0) {
        throw new Error(`启动 systemd 用户服务失败：${(en.stderr || en.stdout || '').trim()}`)
      }
    } else if (systemSystemdAvailable()) {
      // root SSH / 服务器环境：用户级 systemd 总线不可用，注册系统级服务
      console.log('· 检测到无 systemd 用户会话（常见于 root SSH / 服务器），改用系统级 systemd 服务')
      const sysUnit = '/etc/systemd/system/agent-web-service.service'
      writeFileSync(sysUnit, `${hubUnitBody}
[Install]
WantedBy=multi-user.target
`, 'utf8')
      spawnSync('systemctl', ['daemon-reload'], { stdio: 'ignore' })
      const en = spawnSync('systemctl', ['enable', '--now', 'agent-web-service.service'], { encoding: 'utf8' })
      if (en.status !== 0) {
        throw new Error(`启动 systemd 系统服务失败：${(en.stderr || en.stdout || '').trim()}`)
      }
    } else {
      // 容器等无 systemd 环境：回落 nohup 常驻进程
      console.log('· 当前环境无可用 systemd（如容器），回落为 nohup 后台常驻进程')
      const outFd = openSync(path.join(logDir, 'hub.out.log'), 'a')
      const errFd = openSync(path.join(logDir, 'hub.err.log'), 'a')
      const child = spawn(process.execPath, [hubBin, 'hub'], {
        detached: true,
        stdio: ['ignore', outFd, errFd],
        env: { ...process.env, HOME: os.homedir(), PATH: envPath },
      })
      child.unref()
      writeFileSync(path.join(DEFAULT_HUB_DIR, 'hub.pid'), String(child.pid), 'utf8')
    }
  } else {
    console.log('· 当前系统不支持自动注册后台服务，可手动常驻运行：agent-web-service hub')
    return
  }

  // 3. 等待 Hub 启动就绪并展示应用表
  const deadline = Date.now() + 8_000
  while (Date.now() < deadline && !(await isHubRunning(cfg.hubPort))) {
    await new Promise(r => setTimeout(r, 300))
  }
  if (!(await isHubRunning(cfg.hubPort))) {
    throw new Error(`Hub 服务未能按时就绪，请检查日志：${logDir}`)
  }
  const status = await hubRequest('/api/status', 'GET', undefined, cfg.hubPort)
  console.log('\n✓ agent-web-service 已安装并启动！现在即可直接调用本机 Web Service API：\n')
  printStatusTable(status)

  const firstRunning = (status.engines || []).find(e => e.running)
  if (firstRunning) {
    console.log('\n快速测试本地 API：')
    console.log(`  curl http://127.0.0.1:${firstRunning.port}/api/v1/healthz`)
    console.log(`  浏览器打开接口文档：http://127.0.0.1:${firstRunning.port}/api/v1/docs`)
    // 首个托管 Key：确保存在并输出位置/取值/带 Key 示例——不读源码即可完成首次成功调用
    await printFirstApiKeyGuidance(cfg.hubPort)
  }

  // 4. 仅当用户显式传 --login 时立刻进入 oneNat 公网映射绑定；否则直接完成安装（不阻塞本地使用）
  if (flags.withLogin && !status.relay.bound && !flags.skipLogin) {
    await cmdLogin(argv)
  } else if (!status.relay.bound) {
    console.log('\n【可选】如需把上述本地 API 映射到公网（或接入 WorkBuddy / CrewMate），随时运行：')
    console.log('  agent-web-service login')
  }
}
