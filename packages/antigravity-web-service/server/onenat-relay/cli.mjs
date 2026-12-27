// cli.mjs — 宿主 oneNat 公网中继的终端授权 CLI（类 `gh auth login` 体验，宿主无关）
// 移植自 dsh-web-service@0.10.4 src/onenat-cli.ts（dsh-onenat）。
// 与 dsh 版本的差异（写进 README）：
//   1. dsh 版从 `${dshHome}/dsh-web-service/service-settings.json` 读独立服务端口、从
//      `admin-token` 文件读管理令牌；通用版由宿主注入 loadServiceEndpoint()（取 { port, bind }）
//      与 adminToken（令牌），并经 apiPrefix（缺省 '/api/v1'）拼出本地管理端点；
//   2. 热绑定语义一致：对本地运行中的服务调用 POST <prefix>/onenat-relay/device/start 并轮询
//      GET <prefix>/onenat-relay 直到隧道上线；服务未运行则离线预绑定——直连 oneNat 完成设备码
//      授权后写入 `${dataDir}/onenat-relay/relay.json`，待宿主启动后自动建连上线；
//   3. dsh 专有的 `node-connection/onenat` 遗留 clientId 迁移（ensureOfflineClientId 里的
//      legacy 分支与缓存二进制拷贝）去掉——兄弟插件不存在该遗留状态；
//   4. `--dsh-home` 旗标去掉，数据目录由宿主经 resolveDataDir() 注入；
//   5. 离线预绑定的设备令牌默认明文写入（relay 兼容读取）；宿主可注入 sealSecret() 先静态加密。
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { hostname } from 'node:os'
import path from 'node:path'
import { DEFAULT_ONENAT_URL } from './relay.mjs'

function cleanCliServerUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) throw new Error('请输入 oneNat 服务地址')
  let url
  try { url = new URL(raw) } catch { throw new Error('oneNat 服务地址格式无效，例如 https://natpass.yikaihui.com') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('oneNat 服务地址必须使用 HTTPS（本机测试允许 http://127.0.0.1）')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('oneNat 服务地址不能包含账号、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '')
}

async function sleep(ms) {
  await new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * 创建宿主的 oneNat CLI（login | status | logout | logs）。
 * @param {object} options
 * @param {string} options.appName                 宿主显示名（如 'ZCode Web Service'）
 * @param {string} options.binName                 CLI 命令名（如 'zcode-onenat'），帮助/提示文案用
 * @param {() => string} options.resolveDataDir    宿主数据目录（relay.json 存于 `${dir}/onenat-relay/`）
 * @param {() => Promise<{port: number, bind?: string}|null>} options.loadServiceEndpoint
 *        取本服务监听端点（宿主配置）；取不到可返回 null 或抛错（CLI 走 fallback 端口探测）
 * @param {string|(() => string|Promise<string>)} [options.adminToken]
 *        管理令牌（远程/严格宿主需要；回环免令牌的宿主可省）
 * @param {string} [options.apiPrefix]             API 前缀，缺省 '/api/v1'
 * @param {string} [options.defaultServerUrl]      缺省 oneNat 服务地址，缺省 DEFAULT_ONENAT_URL
 * @param {number[]} [options.fallbackPorts]       探测 fallback 端口，缺省 [3081, 3080]
 * @param {(plain: string) => string|Promise<string>} [options.sealSecret]
 *        离线预绑定时加密设备令牌（与 keys.sealSecret 同语义）；缺省明文写入
 * @param {typeof fetch} [options.fetch]           注入 fetch（测试用）
 * @returns {{ run(argv?: string[]): Promise<void>, printHelp(): void, parseArgs(argv: string[]): object }}
 */
export function createOnenatCli(options = {}) {
  const appName = options.appName || 'Web Service'
  const binName = options.binName || 'onenat'
  const apiPrefix = typeof options.apiPrefix === 'string' ? options.apiPrefix : '/api/v1'
  const defaultServerUrl = (options.defaultServerUrl || DEFAULT_ONENAT_URL).replace(/\/+$/, '')
  const fallbackPorts = Array.isArray(options.fallbackPorts) && options.fallbackPorts.length ? options.fallbackPorts : [3081, 3080]
  const doFetch = options.fetch ?? globalThis.fetch
  const resolveDataDir = () => {
    const dir = typeof options.resolveDataDir === 'function' ? options.resolveDataDir() : options.resolveDataDir
    if (!dir) throw new Error('宿主未提供数据目录（resolveDataDir）')
    return dir
  }

  function parseArgs(argv) {
    const args = (argv || []).slice(2)
    let command = ''
    let server
    let name
    let port
    let json = false
    let timeoutSec = 600
    for (let i = 0; i < args.length; i++) {
      const a = args[i]
      if (!a.startsWith('-') && !command) { command = a; continue }
      if (a === '-h' || a === '--help') { command = 'help'; continue }
      if (a === '--json') { json = true; continue }
      if (a === '--server' || a === '-s') { server = args[++i]; continue }
      if (a.startsWith('--server=')) { server = a.slice('--server='.length); continue }
      if (a === '--name' || a === '-n') { name = args[++i]; continue }
      if (a.startsWith('--name=')) { name = a.slice('--name='.length); continue }
      if (a === '--port' || a === '-p') { port = Number(args[++i]) || undefined; continue }
      if (a.startsWith('--port=')) { port = Number(a.slice('--port='.length)) || undefined; continue }
      if (a === '--timeout') { timeoutSec = Math.max(30, Number(args[++i]) || 600); continue }
      if (a.startsWith('--timeout=')) { timeoutSec = Math.max(30, Number(a.slice('--timeout='.length)) || 600); continue }
    }
    return { command: command || 'help', server, name, port, json, timeoutSec }
  }

  function printHelp() {
    console.log(`${binName} — ${appName} 公网中继（oneNat）终端授权工具

用法:
  ${binName} login  [选项]    发起设备码授权（类似 gh auth login，无桌面服务器免转发直连）
  ${binName} status [选项]    查看当前 oneNat 绑定与隧道在线状态
  ${binName} logout [选项]    解绑并向 oneNat 吊销设备令牌
  ${binName} logs   [选项]    查看受管 onenat-client 最近日志

选项:
  -s, --server <URL>     oneNat 服务地址（默认 ${defaultServerUrl}）
  -n, --name <名称>       设备显示名称（默认本机主机名 ${hostname()}）
  -p, --port <端口>       本机 ${appName} 管理端口（默认读取宿主配置后按 ${fallbackPorts.join('/')} 探测）
      --timeout <秒>      等待浏览器确认超时时间（默认 600）
      --json              以 JSON 格式输出，便于脚本集成
  -h, --help              显示帮助`)
  }

  async function resolveAdminToken() {
    if (typeof options.adminToken === 'function') return String(await options.adminToken() || '')
    return String(options.adminToken || '')
  }

  /** 探测本地运行中的服务：flags.port → 宿主 loadServiceEndpoint → fallbackPorts。 */
  async function resolveLocalService(flags) {
    const adminToken = await resolveAdminToken()
    const ports = []
    if (flags.port) ports.push(flags.port)
    try {
      const endpoint = typeof options.loadServiceEndpoint === 'function' ? await options.loadServiceEndpoint() : null
      if (endpoint && endpoint.port && !ports.includes(endpoint.port)) ports.push(endpoint.port)
    } catch { /* fallback ports */ }
    for (const fallback of fallbackPorts) {
      if (!ports.includes(fallback)) ports.push(fallback)
    }
    for (const port of ports) {
      const baseUrl = `http://127.0.0.1:${port}${apiPrefix}`
      try {
        const headers = { Accept: 'application/json' }
        if (adminToken) headers['X-Admin-Token'] = adminToken
        const resp = await doFetch(`${baseUrl}/onenat-relay`, { headers, signal: AbortSignal.timeout(2500) })
        if (resp.ok) return { baseUrl, adminToken }
      } catch { /* try next port */ }
    }
    return undefined
  }

  async function localApi(conn, endpoint, method = 'GET', body) {
    const resp = await doFetch(`${conn.baseUrl}${endpoint}`, {
      method,
      headers: {
        ...(conn.adminToken ? { 'X-Admin-Token': conn.adminToken } : {}),
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const payload = await resp.json().catch(() => ({}))
    if (!resp.ok || payload?.ok === false) {
      throw new Error(String(payload?.error || `HTTP ${resp.status}`))
    }
    return payload?.data
  }

  function renderCodeBanner(userCode, verifyUrl, serverUrl, deviceName, modeLabel) {
    const line = '─'.repeat(58)
    console.log('')
    console.log(`┌${line}┐`)
    console.log(`│  oneNat 设备授权（${modeLabel}）`)
    console.log(`├${line}┤`)
    console.log(`│  服务端   : ${serverUrl}`)
    console.log(`│  设备名称 : ${deviceName}`)
    console.log(`│  设备码   : ${userCode}`)
    console.log(`│  确认链接 : ${verifyUrl}`)
    console.log(`└${line}┘`)
    console.log('')
    console.log('请在任意电脑或手机浏览器打开上方链接，登录 oneNat 并点击「确认绑定此设备」...')
  }

  /** 离线预绑定：确保 `${dataDir}/onenat-relay/onenat/private.json` 有合法 clientId。 */
  async function ensureOfflineClientId(dataDir) {
    const relayOnenatDir = path.join(dataDir, 'onenat-relay', 'onenat')
    const targetPrivate = path.join(relayOnenatDir, 'private.json')
    try {
      const p = JSON.parse(await readFile(targetPrivate, 'utf8'))
      if (p?.clientId && /^[A-Za-z0-9_-]{16,80}$/.test(p.clientId)) return p.clientId
    } catch { /* generate new */ }
    const clientId = randomBytes(18).toString('hex')
    await mkdir(relayOnenatDir, { recursive: true, mode: 0o700 })
    const tmp = targetPrivate + '.tmp.' + randomBytes(4).toString('hex')
    await writeFile(tmp, JSON.stringify({ clientId }, null, 2) + '\n', { mode: 0o600 })
    await rename(tmp, targetPrivate)
    return clientId
  }

  async function cmdLogin(flags) {
    const deviceName = (flags.name || '').trim() || hostname()
    const conn = await resolveLocalService(flags)

    // 模式 1：本地服务热绑定（浏览器点「确认」后立即拉起隧道上线，无需重启宿主）
    if (conn) {
      const pending = await localApi(conn, '/onenat-relay/device/start', 'POST', {
        ...(flags.server ? { serverUrl: flags.server } : {}),
        name: deviceName,
      })
      if (flags.json) {
        console.log(JSON.stringify({
          event: 'device_code',
          mode: 'live',
          serverUrl: pending.serverUrl,
          deviceName: pending.deviceName,
          userCode: pending.userCode,
          verificationUri: pending.verificationUri,
          verificationUriComplete: pending.verificationUriComplete,
          expiresAt: pending.expiresAt,
        }))
      } else {
        renderCodeBanner(pending.userCode, pending.verificationUriComplete, pending.serverUrl, pending.deviceName, `热绑定 · ${appName} 运行中`)
      }

      const deadline = Math.min(pending.expiresAt || (Date.now() + flags.timeoutSec * 1000), Date.now() + flags.timeoutSec * 1000)
      let boundNotified = false
      while (Date.now() < deadline) {
        await sleep(2000)
        const st = await localApi(conn, '/onenat-relay', 'GET')
        if (st.bound && !st.pendingAuth) {
          if (!boundNotified && !flags.json) {
            boundNotified = true
            console.log(`✓ 授权成功（账号: ${st.owner || '-'} · 设备: ${st.deviceName}），正在等待隧道上线...`)
          }
          const t = st.tunnel || {}
          if (t.phase === 'online' || t.publicUrl) {
            if (flags.json) {
              console.log(JSON.stringify({ event: 'online', mode: 'live', status: st }))
            } else {
              console.log('')
              console.log('✓ oneNat 隧道已上线！')
              console.log(`  公网入口 : ${t.publicUrl || '-'}`)
              console.log(`  映射 ID  : ${t.mappingId || '-'}`)
              console.log(`  隧道 ID  : ${t.tunnelId || '-'}`)
              console.log(`  本地端口 : 127.0.0.1:${t.localPort || '-'}`)
            }
            return
          }
          if (t.phase === 'error' && t.error) {
            throw new Error(`绑定成功，但隧道启动失败：${t.error}`)
          }
        } else if (!st.pendingAuth && st.error) {
          throw new Error(st.error)
        }
      }
      throw new Error(`等待授权或隧道上线超时，请重新执行 ${binName} login`)
    }

    // 模式 2：离线预绑定（宿主未运行）——直接连 oneNat 完成授权并写入 relay.json
    const serverUrl = cleanCliServerUrl(flags.server || defaultServerUrl)
    const dataDir = resolveDataDir()
    const clientId = await ensureOfflineClientId(dataDir)
    const startResp = await doFetch(`${serverUrl}/api/device/code`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ client_id: clientId, name: deviceName, app_type: 'dsh-web-service' }),
      signal: AbortSignal.timeout(15_000),
    })
    const startData = await startResp.json().catch(() => ({}))
    if (!startResp.ok || !startData.device_code || !startData.user_code) {
      throw new Error(String(startData.error || `请求设备码失败：HTTP ${startResp.status}`))
    }
    const verifyUrl = String(startData.verification_uri_complete || `${serverUrl}/device?code=${encodeURIComponent(startData.user_code)}`)
    const expiresAt = Date.now() + Math.min(flags.timeoutSec, Number(startData.expires_in) || 600) * 1000
    let intervalMs = Math.max(2000, (Number(startData.interval) || 3) * 1000)

    if (flags.json) {
      console.log(JSON.stringify({
        event: 'device_code',
        mode: 'offline',
        serverUrl,
        deviceName,
        userCode: startData.user_code,
        verificationUriComplete: verifyUrl,
        expiresAt,
      }))
    } else {
      renderCodeBanner(String(startData.user_code), verifyUrl, serverUrl, deviceName, `离线预绑定 · 未检测到运行中的 ${appName}`)
    }

    while (Date.now() < expiresAt) {
      await sleep(intervalMs)
      const tokResp = await doFetch(`${serverUrl}/api/device/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ device_code: startData.device_code }),
        signal: AbortSignal.timeout(12_000),
      })
      const tokData = await tokResp.json().catch(() => ({}))
      if (tokData.status === 'authorization_pending' || tokData.status === 'slow_down') {
        if (typeof tokData.interval === 'number' && tokData.interval >= 2) intervalMs = tokData.interval * 1000
        continue
      }
      if (tokResp.ok && tokData.status === 'approved' && typeof tokData.device_token === 'string') {
        let sealed = ''
        if (typeof options.sealSecret === 'function') {
          try { sealed = await options.sealSecret(tokData.device_token) || '' } catch { sealed = '' }
        }
        const relayDir = path.join(dataDir, 'onenat-relay')
        await mkdir(relayDir, { recursive: true, mode: 0o700 })
        const rec = {
          serverUrl,
          owner: String(tokData.owner || ''),
          deviceName: String(tokData.name || deviceName),
          ...(sealed ? { deviceTokenSealed: sealed } : { deviceTokenPlain: tokData.device_token }),
          autoStart: true,
          boundAt: Date.now(),
        }
        const recordFile = path.join(relayDir, 'relay.json')
        const tmp = recordFile + '.tmp.' + randomBytes(4).toString('hex')
        await writeFile(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 })
        await rename(tmp, recordFile)
        if (flags.json) {
          console.log(JSON.stringify({ event: 'bound_offline', mode: 'offline', serverUrl, owner: rec.owner, deviceName: rec.deviceName, clientId }))
        } else {
          console.log('')
          console.log(`✓ 离线预绑定完成！（账号: ${rec.owner || '-'} · 设备: ${rec.deviceName} · clientId: ${clientId}）`)
          console.log(`  请启动或重启 ${appName} 服务，隧道将自动建立并上线。`)
        }
        return
      }
      throw new Error(String(tokData.message || tokData.error || '设备授权未通过'))
    }
    throw new Error(`等待浏览器确认超时，请重新执行 ${binName} login`)
  }

  async function cmdStatus(flags) {
    const conn = await resolveLocalService(flags)
    if (conn) {
      const st = await localApi(conn, '/onenat-relay', 'GET')
      if (flags.json) { console.log(JSON.stringify(st, null, 2)); return }
      const t = st.tunnel || {}
      console.log(`${appName} 状态 : 运行中 (${conn.baseUrl})`)
      console.log(`绑定状态   : ${st.bound ? `已绑定 (${st.owner || '-'} @ ${st.serverUrl})` : '未绑定'}`)
      console.log(`设备名称   : ${st.deviceName || '-'}`)
      console.log(`Client ID  : ${t.clientId || '-'}`)
      console.log(`隧道状态   : ${t.phase || 'stopped'}${t.error ? ' (' + t.error + ')' : ''}`)
      console.log(`公网入口   : ${t.publicUrl || '-'}`)
      console.log(`映射 ID    : ${t.mappingId || '-'}`)
      return
    }
    const relayFile = path.join(resolveDataDir(), 'onenat-relay', 'relay.json')
    try {
      const rec = JSON.parse(await readFile(relayFile, 'utf8'))
      if (flags.json) { console.log(JSON.stringify({ running: false, bound: true, serverUrl: rec.serverUrl, owner: rec.owner, deviceName: rec.deviceName }, null, 2)); return }
      console.log(`${appName} 状态 : 未运行（读取离线配置）`)
      console.log(`绑定状态   : 已绑定 (${rec.owner || '-'} @ ${rec.serverUrl})`)
      console.log(`设备名称   : ${rec.deviceName || '-'}`)
    } catch {
      if (flags.json) { console.log(JSON.stringify({ running: false, bound: false }, null, 2)); return }
      console.log(`${appName} 状态 : 未运行`)
      console.log(`绑定状态   : 未绑定（可运行 ${binName} login 完成授权）`)
    }
  }

  async function cmdLogout(flags) {
    const conn = await resolveLocalService(flags)
    if (conn) {
      await localApi(conn, '/onenat-relay/unbind', 'POST', {})
      console.log('✓ 已解绑 oneNat 并吊销设备令牌。')
      return
    }
    const relayFile = path.join(resolveDataDir(), 'onenat-relay', 'relay.json')
    await unlink(relayFile).catch(() => {})
    console.log(`✓ 已清除本地 oneNat 绑定记录（${appName} 未运行）。`)
  }

  async function cmdLogs(flags) {
    const conn = await resolveLocalService(flags)
    if (!conn) throw new Error(`未检测到运行中的本机 ${appName}，请先启动服务`)
    const data = await localApi(conn, '/onenat-relay/client/logs', 'GET')
    const lines = Array.isArray(data?.lines) ? data.lines : []
    if (!lines.length) { console.log('（暂无 onenat-client 运行日志）'); return }
    console.log(lines.join('\n'))
  }

  async function run(argv = process.argv) {
    const flags = parseArgs(argv)
    switch (flags.command) {
      case 'login':
      case 'bind':
        await cmdLogin(flags)
        break
      case 'status':
        await cmdStatus(flags)
        break
      case 'logout':
      case 'unbind':
        await cmdLogout(flags)
        break
      case 'logs':
        await cmdLogs(flags)
        break
      default:
        printHelp()
    }
  }

  return { run, printHelp, parseArgs }
}
