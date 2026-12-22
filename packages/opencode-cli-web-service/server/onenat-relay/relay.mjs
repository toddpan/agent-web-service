// relay.mjs — oneNat Relay（RFC 8628 风格设备码直连，类 `gh auth login`）：宿主无关核心
// 移植自 dsh-web-service@0.10.4 src/onenat-relay.ts。与 dsh 的差异：
//   1. 构造参数从 (config, ApiKeyStore, options, dependencies) 收敛为单一 options 对象；
//      对 dsh ApiKeyStore 的依赖收敛为 keys 适配器（ensureReady/sealSecret/openSecret/
//      ensureManagedApiKey/revokeManagedKey，语义见 README「宿主适配接口」）；
//   2. `status()` 额外给出 `publicApiUrl`（隧道在线时 `https://<节点域名><pathPrefix>`，
//      前缀由选项 publicPathPrefix 传入，缺省 '/api/v1'）——dsh 在设置页里算，这里上移方便三宿主复用；
//   3. `app_type` 从硬编码 'dsh-web-service' 改为选项 appType（缺省 'dsh-web-service'，
//      oneNat 服务端白名单只认 API 协议族，见 onenat/apps_store.go appValidType）；
//   4. 去掉 dsh 专有的 0.9.x `node-connection/onenat` 状态迁移（adoptLegacyOnenatStateSync），
//      兄弟插件不存在该遗留状态。
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { OnenatTunnel } from './tunnel.mjs'

export const DEFAULT_ONENAT_URL = (process.env.ONENAT_RELAY_URL || process.env.DSH_ONENAT_URL || 'https://natpass.yikaihui.com').replace(/\/+$/, '')
export const ONENAT_PROJECT_URL = 'https://github.com/toddpan/onenat'

/** oneNat 服务端 app_type 白名单（ssh, http-api, dsh-web-service, web, database, custom）里的 API 协议族。 */
export const DEFAULT_ONENAT_APP_TYPE = 'dsh-web-service'

/**
 * 清洗 oneNat 服务地址：HTTPS 必须（回环 HTTP 仅供本机测试），禁止账号/查询/片段与控制字符。
 * @param {unknown} input
 * @returns {string}
 */
export function cleanOnenatServerUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw || raw.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(raw)) {
    throw new Error('oneNat 服务地址无效')
  }
  let url
  try { url = new URL(raw) } catch { throw new Error('oneNat 服务地址格式无效，请输入完整 URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('oneNat 服务地址必须使用 HTTPS（本机测试可使用回环 HTTP）')
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('oneNat 服务地址不能包含账号、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '')
}

async function atomicWriteJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(tmp, file)
}

/**
 * oneNat Relay 核心。
 * @param {object} options
 * @param {string} options.dir                 数据目录；中继状态存于 `${dir}/onenat-relay/`
 * @param {{ ensureReady: Function, sealSecret: Function, openSecret: Function,
 *           ensureManagedApiKey: Function, revokeManagedKey: Function }} options.keys
 *        宿主用自家 ApiKeyStore 实现的适配器（语义见 README 5.1）
 * @param {() => number} options.getLocalPort  本地 HTTP 服务端口（隧道回源）
 * @param {() => number} options.getMainPort   本机同源免令牌判定用的端口（兄弟插件 = getLocalPort）
 * @param {() => Promise<{ok: true, message: string}|{ok: false, error: string}>} options.startService
 *        确保本地 API 服务已监听（启动/重绑）
 * @param {string} [options.defaultServerUrl]  缺省 oneNat 服务地址（宿主配置 defaultOnenatUrl）
 * @param {string} [options.appType]           绑定时上报的 app_type，缺省 'dsh-web-service'
 * @param {string} [options.publicPathPrefix]  公网 API 地址前缀，缺省 '/api/v1'（status().publicApiUrl 用）
 * @param {string} [options.hostLabel]         宿主显示名（错误/提示文案用），缺省 '本服务'
 * @param {string} [options.cliName]           宿主的 oneNat CLI 命令名（提示文案用），缺省 'onenat'
 * @param {typeof fetch} [options.fetch]       注入 fetch（测试用）
 * @param {OnenatTunnel} [options.tunnel]      注入隧道实例（测试用）
 * @param {(message: string) => void} [options.log]
 */
export class OnenatRelay {
  constructor(options) {
    this.options = options
    if (!options || typeof options !== 'object') throw new Error('OnenatRelay 需要传入 options 对象')
    if (!options.dir) throw new Error('OnenatRelay 缺少数据目录（options.dir）')
    const keys = options.keys
    const missing = ['ensureReady', 'sealSecret', 'openSecret', 'ensureManagedApiKey', 'revokeManagedKey'].filter(name => typeof keys?.[name] !== 'function')
    if (missing.length) throw new Error('OnenatRelay 缺少 keys 适配器方法：' + missing.join(', ') + '（见 README「宿主适配接口」）')
    for (const name of ['getLocalPort', 'getMainPort', 'startService']) {
      if (typeof options[name] !== 'function') throw new Error('OnenatRelay 缺少选项 ' + name)
    }
    this.keys = keys
    this.appType = typeof options.appType === 'string' && options.appType.trim() ? options.appType.trim() : DEFAULT_ONENAT_APP_TYPE
    this.publicPathPrefix = typeof options.publicPathPrefix === 'string' ? options.publicPathPrefix : '/api/v1'
    this.hostLabel = typeof options.hostLabel === 'string' && options.hostLabel.trim() ? options.hostLabel.trim() : '本服务'
    this.cliName = typeof options.cliName === 'string' && options.cliName.trim() ? options.cliName.trim() : 'onenat'
    this.fetcher = options.fetch ?? globalThis.fetch
    this.dir = path.join(options.dir, 'onenat-relay')
    this.recordFile = path.join(this.dir, 'relay.json')
    this.managedKeyFile = path.join(this.dir, 'managed-key.json')
    this.defaultServerUrl = (options.defaultServerUrl || DEFAULT_ONENAT_URL).replace(/\/+$/, '')
    this.setupToken = randomBytes(32).toString('hex')
    this.loaded = false
    this.pending = undefined
    this.pollTimer = undefined
    this.remoteStatusTimer = undefined
    this.queue = Promise.resolve()
    this.lastError = ''
    this.closed = false
    this.tunnel = options.tunnel ?? new OnenatTunnel({
      dir: path.join(this.dir, 'onenat'),
      onLocalPort: options.getLocalPort,
      fetch: this.fetcher,
      log: options.log,
    })
  }

  async ensureLoaded() {
    if (this.loaded) return
    try {
      const raw = JSON.parse(await readFile(this.recordFile, 'utf8'))
      if (raw && typeof raw.serverUrl === 'string' && (raw.deviceTokenSealed || raw.deviceTokenPlain)) {
        this.record = {
          serverUrl: cleanOnenatServerUrl(raw.serverUrl),
          owner: typeof raw.owner === 'string' ? raw.owner : '',
          deviceName: typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim() : hostname(),
          ...(typeof raw.deviceTokenSealed === 'string' ? { deviceTokenSealed: raw.deviceTokenSealed } : {}),
          ...(typeof raw.deviceTokenPlain === 'string' ? { deviceTokenPlain: raw.deviceTokenPlain } : {}),
          autoStart: raw.autoStart !== false,
          boundAt: typeof raw.boundAt === 'number' ? raw.boundAt : Date.now(),
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') this.lastError = 'oneNat 绑定记录已损坏，请重新绑定'
    }
    this.loaded = true
  }

  async saveRecord(rec) {
    await atomicWriteJson(this.recordFile, rec)
    this.record = rec
  }

  async clearRecord() {
    this.record = undefined
    await unlink(this.recordFile).catch(() => {})
  }

  async readDeviceToken() {
    await this.ensureLoaded()
    if (!this.record) return undefined
    await this.keys.ensureReady()
    if (this.record.deviceTokenSealed) {
      const opened = await this.keys.openSecret(this.record.deviceTokenSealed)
      if (opened) return opened
    }
    if (this.record.deviceTokenPlain) return this.record.deviceTokenPlain
    return undefined
  }

  async storeDeviceToken(input) {
    await this.keys.ensureReady()
    const sealed = await this.keys.sealSecret(input.token)
    const rec = {
      serverUrl: input.serverUrl,
      owner: input.owner,
      deviceName: input.deviceName,
      ...(sealed ? { deviceTokenSealed: sealed } : { deviceTokenPlain: input.token }),
      autoStart: input.autoStart,
      boundAt: Date.now(),
    }
    await this.saveRecord(rec)
  }

  /** 记账：把宿主托管 Key 的 id 落盘到 managed-key.json（幂等；吊销时机在 unbind）。 */
  async rememberManagedKey(id) {
    if (!id) return
    let currentId
    try {
      currentId = JSON.parse(await readFile(this.managedKeyFile, 'utf8')).id
    } catch (err) {
      if (err?.code !== 'ENOENT') currentId = undefined
    }
    if (currentId === id) return
    await atomicWriteJson(this.managedKeyFile, { id })
  }

  /** 解绑时吊销托管 Key：读记账文件 → 交给宿主 revokeManagedKey → 删除记账文件。 */
  async revokeManagedKey() {
    let id
    try {
      id = JSON.parse(await readFile(this.managedKeyFile, 'utf8')).id
    } catch { /* ignore */ }
    if (typeof id === 'string' && id) {
      try {
        await this.keys.revokeManagedKey(id)
      } catch { /* ignore：宿主侧 Key 可能已被手动删除 */ }
    }
    await unlink(this.managedKeyFile).catch(() => {})
  }

  serial(work) {
    const result = this.queue.then(async () => {
      if (this.closed) throw new Error('oneNat Relay 服务已停止')
      return work()
    })
    this.queue = result.catch(() => {})
    return result
  }

  /** 本机 GUI 同源会话：主端口回环、无代理头、Host 同端口、Sec-Fetch-Site/Origin 同源。 */
  localGui(req) {
    const port = this.options.getMainPort()
    if (!port || req.socket.localPort !== port) return false
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) return false
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']) return false
    try {
      const host = new URL('http://' + req.headers.host)
      if (!['127.0.0.1', 'localhost', '[::1]'].includes(host.hostname) || Number(host.port) !== port) return false
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))) return false
      if (req.headers.origin && req.headers.origin !== host.origin) return false
      return true
    } catch { return false }
  }

  /** 本机 GUI 同源会话可取的进程内临时令牌（设置页免去输入管理令牌）。 */
  localSetupToken(req) { return this.localGui(req) ? this.setupToken : undefined }

  /** 校验请求头 X-Relay-Setup-Token 是否与本进程临时令牌一致（且必须来自本机 GUI 同源）。 */
  localSetupAuthorized(req) {
    return this.localGui(req) && req.headers['x-relay-setup-token'] === this.setupToken
  }

  /** 隧道在线时拼出可直接调用的公网 API 地址（dsh 在设置页里做，这里上移到 status）。 */
  formatPublicApiUrl(raw) {
    if (!raw) return ''
    let clean = String(raw).trim().replace(/\/+$/, '')
    if (clean.indexOf('tcp://') === 0) clean = 'http://' + clean.slice(6)
    const prefix = this.publicPathPrefix
    if (prefix && clean.slice(-prefix.length) !== prefix) return clean + prefix
    return clean
  }

  async status() {
    await this.ensureLoaded()
    const tunnel = await this.tunnel.status()
    const pending = this.pending && Date.now() < this.pending.expiresAt ? {
      serverUrl: this.pending.serverUrl,
      userCode: this.pending.userCode,
      verificationUri: this.pending.verificationUri,
      verificationUriComplete: this.pending.verificationUriComplete,
      expiresAt: this.pending.expiresAt,
      intervalSec: this.pending.intervalSec,
      deviceName: this.pending.deviceName,
    } : undefined
    if (this.pending && Date.now() >= this.pending.expiresAt) {
      this.clearPending()
    }
    let publicApiUrl
    if (tunnel.phase === 'online') {
      const raw = tunnel.origin || tunnel.publicUrl || ''
      if (raw) publicApiUrl = this.formatPublicApiUrl(raw) || undefined
    }
    return {
      bound: !!this.record,
      serverUrl: this.record?.serverUrl || pending?.serverUrl || this.defaultServerUrl,
      defaultServerUrl: this.defaultServerUrl,
      owner: this.record?.owner || '',
      deviceName: this.record?.deviceName || hostname(),
      autoStart: this.record?.autoStart ?? true,
      ...(pending ? { pendingAuth: pending } : {}),
      tunnel,
      ...(publicApiUrl ? { publicApiUrl } : {}),
      ...(this.lastError ? { error: this.lastError } : {}),
    }
  }

  clearPending() {
    clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.pending = undefined
  }

  /** 第 1 步：向 oneNat 请求设备码，并在后台开始轮询。 */
  async startDeviceAuth(input = {}) {
    return this.serial(async () => {
      await this.ensureLoaded()
      const serverUrl = cleanOnenatServerUrl(input.serverUrl || this.record?.serverUrl || this.defaultServerUrl)
      const deviceName = (typeof input.name === 'string' ? input.name.trim() : '') || this.record?.deviceName || hostname()
      if (deviceName.length > 64) throw new Error('设备名称不能超过 64 字符')
      const state = await this.tunnel.status()
      const response = await this.fetcher(serverUrl + '/api/device/code', {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_id: state.clientId, name: deviceName, app_type: this.appType }),
        signal: AbortSignal.timeout(15_000),
      })
      const body = await response.json().catch(() => ({}))
      if (!response.ok) {
        throw new Error(typeof body.error === 'string' ? body.error : `获取设备码失败：HTTP ${response.status}`)
      }
      const deviceCode = String(body.device_code || '')
      const userCode = String(body.user_code || '')
      const verificationUri = String(body.verification_uri || serverUrl + '/device')
      const verificationUriComplete = String(body.verification_uri_complete || verificationUri + '?code=' + encodeURIComponent(userCode))
      const expiresIn = Math.max(60, Math.min(3600, Number(body.expires_in) || 600))
      const intervalSec = Math.max(2, Math.min(15, Number(body.interval) || 3))
      if (!deviceCode || !userCode) throw new Error('oneNat 返回的设备码格式无效，请检查服务端版本')

      this.clearPending()
      this.lastError = ''
      this.pending = {
        serverUrl,
        deviceCode,
        userCode,
        verificationUri,
        verificationUriComplete,
        expiresAt: Date.now() + expiresIn * 1000,
        intervalSec,
        deviceName,
      }
      this.schedulePoll(intervalSec * 1000)
      return {
        serverUrl,
        userCode,
        verificationUri,
        verificationUriComplete,
        expiresAt: this.pending.expiresAt,
        intervalSec,
        deviceName,
      }
    })
  }

  schedulePoll(delayMs) {
    clearTimeout(this.pollTimer)
    if (this.closed || !this.pending) return
    this.pollTimer = setTimeout(() => { void this.pollOnce() }, delayMs)
    this.pollTimer.unref?.()
  }

  async pollOnce() {
    const current = this.pending
    if (!current || this.closed) return
    if (Date.now() >= current.expiresAt) {
      this.clearPending()
      this.lastError = '设备码已过期，请重新生成'
      return
    }
    try {
      const response = await this.fetcher(current.serverUrl + '/api/device/token', {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ device_code: current.deviceCode }),
        signal: AbortSignal.timeout(15_000),
      })
      const body = await response.json().catch(() => ({}))
      if (this.pending !== current || this.closed) return

      if (!response.ok) {
        const code = String(body.error || '')
        if (code === 'access_denied') {
          this.clearPending()
          this.lastError = '用户已在 oneNat 网页端拒绝本次绑定'
          return
        }
        if (code === 'expired_token') {
          this.clearPending()
          this.lastError = '设备码已过期，请重新生成'
          return
        }
        // 服务端瞬时错误：稍微退避后继续重试，直到设备码过期
        this.schedulePoll(Math.min(10_000, (current.intervalSec + 2) * 1000))
        return
      }

      const status = String(body.status || '')
      if (status === 'authorization_pending') {
        this.schedulePoll(current.intervalSec * 1000)
        return
      }
      if (status === 'slow_down') {
        current.intervalSec = Math.min(15, Number(body.interval) || current.intervalSec + 2)
        this.schedulePoll(current.intervalSec * 1000)
        return
      }
      if (status === 'approved') {
        const token = String(body.device_token || '')
        if (!token.startsWith('ond-')) {
          this.clearPending()
          this.lastError = 'oneNat 未返回有效设备令牌'
          return
        }
        const owner = String(body.owner || '')
        const deviceName = String(body.name || current.deviceName || hostname()).trim()
        const serverUrl = current.serverUrl
        this.clearPending()
        await this.serial(async () => {
          await this.storeDeviceToken({ serverUrl, owner, deviceName, token, autoStart: true })
          await this.connectInternal()
        }).catch(err => {
          this.lastError = err?.message || 'oneNat 隧道建立失败'
        })
        return
      }
      this.schedulePoll(current.intervalSec * 1000)
    } catch {
      if (this.pending === current && !this.closed) {
        this.schedulePoll(Math.min(10_000, (current.intervalSec + 2) * 1000))
      }
    }
  }

  async cancelDeviceAuth() {
    this.clearPending()
    this.lastError = ''
    return this.status()
  }

  async onenatApi(endpoint, body) {
    const token = await this.readDeviceToken()
    if (!token || !this.record) throw Object.assign(new Error('尚未绑定 oneNat 设备'), { status: 400 })
    const response = await this.fetcher(this.record.serverUrl + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: {
        accept: 'application/json',
        authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const data = await response.json().catch(() => ({}))
    return { status: response.status, data }
  }

  async refreshRemote() {
    const state = await this.tunnel.status()
    if (!state.running || !state.clientId || !this.record) return
    const { status, data } = await this.onenatApi('/api/client/status?client_id=' + encodeURIComponent(state.clientId))
    if (status === 401) {
      clearInterval(this.remoteStatusTimer)
      await this.tunnel.stop()
      await this.clearRecord()
      this.lastError = 'oneNat 设备授权已被撤销，请重新绑定'
      return
    }
    if (status >= 200 && status < 300) {
      await this.tunnel.updateRemoteState(data)
    }
  }

  monitorRemote() {
    clearInterval(this.remoteStatusTimer)
    let busy = false
    let ticks = 0
    this.remoteStatusTimer = setInterval(() => {
      if (busy || this.closed) return
      ticks++
      busy = true
      void (async () => {
        const st = await this.tunnel.status()
        // 连接阶段每 2 秒轮询；上线后放宽到 ~14 秒
        if (st.phase === 'online' && ticks % 7 !== 0) return
        await this.refreshRemote()
      })().catch(err => { this.lastError = err.message }).finally(() => { busy = false })
    }, 2_000)
    this.remoteStatusTimer.unref?.()
  }

  async connectInternal() {
    await this.ensureLoaded()
    if (!this.record) throw new Error('尚未绑定 oneNat，请先获取设备码完成绑定')
    const service = await this.options.startService()
    if (!service.ok) throw new Error(service.error)
    const { id: managedKeyId, plaintext: apiKey } = await this.keys.ensureManagedApiKey()
    await this.rememberManagedKey(managedKeyId)
    const state = await this.tunnel.status()
    const { status, data } = await this.onenatApi('/api/client/bootstrap', {
      client_id: state.clientId,
      name: this.record.deviceName,
      protocol: 'https',
      local_port: this.options.getLocalPort(),
      app_type: this.appType,
      api_key: apiKey,
    })
    if (status === 401) {
      await this.tunnel.stop()
      await this.clearRecord()
      throw new Error('oneNat 设备授权已失效或被撤销，请重新绑定')
    }
    if (status < 200 || status >= 300) {
      throw new Error(typeof data.error === 'string' ? data.error : `oneNat 注册失败：HTTP ${status}`)
    }
    await this.tunnel.startManaged({
      config: String(data.config || ''),
      clientId: String(data.client_id || state.clientId),
      mappingId: String(data.mapping_id || ''),
      tunnelId: String(data.tunnel_id || ''),
      serverUrl: this.record.serverUrl,
      name: String(data.name || this.record.deviceName),
      protocol: data.protocol === 'tcp' ? 'tcp' : 'https',
      subdomain: String(data.subdomain || ''),
      remotePort: Number(data.remote_port || 0),
    })
    if (!this.record.autoStart) {
      await this.saveRecord({ ...this.record, autoStart: true })
    }
    await this.refreshRemote().catch(() => {})
    this.lastError = ''
    this.monitorRemote()
    return this.status()
  }

  start() {
    return this.serial(async () => {
      try {
        return await this.connectInternal()
      } catch (err) {
        this.lastError = err?.message || 'oneNat 连接失败'
        throw err
      }
    })
  }

  stop() {
    return this.serial(async () => {
      clearInterval(this.remoteStatusTimer)
      await this.ensureLoaded()
      if (this.record) await this.saveRecord({ ...this.record, autoStart: false })
      await this.tunnel.stop()
      this.lastError = ''
      return this.status()
    })
  }

  unbind() {
    return this.serial(async () => {
      this.clearPending()
      clearInterval(this.remoteStatusTimer)
      await this.ensureLoaded()
      if (this.record) {
        await this.onenatApi('/api/client/revoke', {}).catch(() => {})
      }
      await this.tunnel.stop()
      await this.revokeManagedKey()
      await this.clearRecord()
      this.lastError = ''
      return this.status()
    })
  }

  /** 进程启动时恢复：已绑定且 autoStart 才自动重连；由 agent-web-service Hub 统一托管时跳过，避免重复占隧道。 */
  async restore() {
    if (process.env.ONENAT_RELAY_MANAGED_BY === 'hub') return
    try {
      await this.ensureLoaded()
      if (!this.record) {
        console.log(`[${this.hostLabel}] 提示：尚未绑定 oneNat 公网中继，无桌面服务器可运行宿主提供的 ${this.cliName} CLI 完成授权`)
        return
      }
      if (!this.record.autoStart) return
      await this.serial(() => this.connectInternal())
    } catch (err) {
      this.lastError = err?.message || 'oneNat 自动重连失败'
    }
  }

  checkClientUpdate() {
    return this.tunnel.checkUpdate()
  }

  installClient(options = {}) {
    return this.serial(() => this.tunnel.installClient(options))
  }

  upgradeClient(force) {
    return this.serial(() => this.tunnel.upgrade({ force }))
  }

  async clientLogs() {
    return { lines: this.tunnel.tailLogs(80) }
  }

  async close() {
    this.closed = true
    this.clearPending()
    clearInterval(this.remoteStatusTimer)
    await this.queue.catch(() => {})
    await this.tunnel.close()
  }
}

/** dsh 风格的严格 JSON 请求体读取（限 16 KiB、仅 application/json）；routes.mjs 的缺省实现。 */
export async function readJsonBody(req) {
  if (!req.headers['content-type']) return {}
  if (req.headers['content-encoding'] || !/^application\/json(?:;|$)/i.test(req.headers['content-type'] || '')) {
    throw Object.assign(new Error('请使用 JSON 请求'), { status: 415 })
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 16_384) throw Object.assign(new Error('请求体过大'), { status: 413 })
    chunks.push(Buffer.from(chunk))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    const value = JSON.parse(text)
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error()
    return value
  } catch { throw Object.assign(new Error('请求 JSON 无效'), { status: 400 }) }
}
