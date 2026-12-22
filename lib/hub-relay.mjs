// hub-relay.mjs — agent-web-service 统一节点级 oneNat 中继（1 次登录 = 1 条隧道 = N 个应用端口映射）
//
// 状态目录：~/.agent-web-service/
//   - relay-seal.key          32 字节 AES-256-GCM 封印密钥（0600）
//   - onenat/relay.json       加密后的设备令牌（ond-...）与服务端地址
//   - onenat/private.json     唯一的节点 clientId + 受管隧道状态
//   - onenat/managed.yml      onenat-client managed 配置
//   - onenat/onenat-client_*  唯一的受管隧道二进制
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cliEngines, engineDataDir } from './engines.mjs'
import { OnenatTunnel } from './onenat-tunnel.mjs'

export const DEFAULT_HUB_DIR = process.env.AGENT_WS_HOME || path.join(os.homedir(), '.agent-web-service')
export const DEFAULT_ONENAT_URL = (process.env.ONENAT_RELAY_URL || process.env.DSH_ONENAT_URL || 'https://natpass.yikaihui.com').replace(/\/+$/, '')

const SEAL_VERSION = 'v1'
const SEAL_AAD = Buffer.from('agent-web-service/hub-relay-seal/v1', 'utf8')
const b64 = (buf) => Buffer.from(buf).toString('base64url')
const unb64 = (s) => Buffer.from(s, 'base64url')

export function cleanOnenatServerUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw || raw.length > 2048 || /[\\\u0000-\u0020\u007f]/.test(raw)) {
    throw new Error('oneNat 服务地址无效')
  }
  let url
  try { url = new URL(raw) } catch { throw new Error('oneNat 服务地址格式无效，请输入完整 URL') }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new Error('oneNat 服务地址必须使用 HTTPS（本机测试允许 http://127.0.0.1）')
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

/** 直接返回随包分发的 OnenatTunnel 实现（支持单隧道多映射与热同步）。 */
export async function loadOnenatTunnelClass() {
  return OnenatTunnel
}

export function createHubSealer(hubDir) {
  const sealKeyFile = path.join(hubDir, 'relay-seal.key')
  function getKey() {
    if (!existsSync(sealKeyFile)) {
      mkdirSync(hubDir, { recursive: true, mode: 0o700 })
      try { writeFileSync(sealKeyFile, randomBytes(32), { mode: 0o600, flag: 'wx' }) } catch (e) { if (e?.code !== 'EEXIST') throw e }
      try { chmodSync(sealKeyFile, 0o600) } catch { /* ignore */ }
    }
    const key = readFileSync(sealKeyFile)
    if (key.length !== 32) throw new Error('relay-seal.key 长度非法')
    return key
  }
  return {
    sealSecret(plain) {
      if (!plain || typeof plain !== 'string') return undefined
      try {
        const key = getKey()
        const iv = randomBytes(12)
        const cipher = createCipheriv('aes-256-gcm', key, iv)
        cipher.setAAD(SEAL_AAD)
        const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
        const tag = cipher.getAuthTag()
        return [SEAL_VERSION, b64(iv), b64(tag), b64(ct)].join('.')
      } catch { return undefined }
    },
    openSecret(sealed) {
      if (!sealed || typeof sealed !== 'string') return undefined
      try {
        const [v, iv, tag, ct] = sealed.split('.')
        if (v !== SEAL_VERSION || !iv || !tag || !ct) return undefined
        const key = getKey()
        const decipher = createDecipheriv('aes-256-gcm', key, unb64(iv))
        decipher.setAAD(SEAL_AAD)
        decipher.setAuthTag(unb64(tag))
        return Buffer.concat([decipher.update(unb64(ct)), decipher.final()]).toString('utf8')
      } catch { return undefined }
    },
  }
}

/** 检测旧版各单引擎是否残留独立的 onenat-relay/relay.json 绑定记录。 */
export function detectLegacyEngineRelays() {
  const found = []
  for (const engine of cliEngines()) {
    const dir = engineDataDir(engine)
    if (!dir) continue
    const relayFile = path.join(dir, 'onenat-relay', 'relay.json')
    if (existsSync(relayFile)) {
      let info = {}
      try { info = JSON.parse(readFileSync(relayFile, 'utf8')) } catch { /* ignore */ }
      found.push({
        engineId: engine.id,
        appName: engine.appName || engine.host,
        relayFile,
        onenatCli: engine.onenatCli,
        deviceName: info.deviceName || '',
        serverUrl: info.serverUrl || '',
      })
    }
  }
  return found
}

/**
 * 统一节点级 oneNat 中继：维护 1 个 device_token + 1 个 OnenatTunnel + N 条应用映射。
 */
export class HubOnenatRelay {
  constructor(options = {}) {
    this.hubDir = options.hubDir || DEFAULT_HUB_DIR
    this.relayDir = path.join(this.hubDir, 'onenat')
    this.recordFile = path.join(this.relayDir, 'relay.json')
    this.defaultServerUrl = (options.defaultServerUrl || DEFAULT_ONENAT_URL).replace(/\/+$/, '')
    this.fetcher = options.fetch ?? globalThis.fetch
    this.log = options.log || (() => {})
    this.sealer = createHubSealer(this.hubDir)
    this.getMappings = options.getMappings || (async () => [])
    this.onBeforeUnbind = options.onBeforeUnbind || (async () => {})
    this.tunnel = options.tunnel || null
    this.loaded = false
    this.record = undefined
    this.pending = undefined
    this.pollTimer = undefined
    this.remoteStatusTimer = undefined
    this.queue = Promise.resolve()
    this.lastError = ''
    this.lastMappings = []
    this.closed = false
  }

  async ensureTunnel() {
    if (this.tunnel) return this.tunnel
    const TunnelClass = await loadOnenatTunnelClass()
    this.tunnel = new TunnelClass({
      dir: this.relayDir,
      onLocalPort: () => 0,
      fetch: this.fetcher,
      log: this.log,
    })
    return this.tunnel
  }

  async ensureLoaded() {
    if (this.loaded) return
    try {
      const raw = JSON.parse(await readFile(this.recordFile, 'utf8'))
      if (raw && typeof raw.serverUrl === 'string' && (raw.deviceTokenSealed || raw.deviceTokenPlain)) {
        this.record = {
          serverUrl: cleanOnenatServerUrl(raw.serverUrl),
          owner: typeof raw.owner === 'string' ? raw.owner : '',
          deviceName: typeof raw.deviceName === 'string' && raw.deviceName.trim() ? raw.deviceName.trim() : os.hostname(),
          ...(typeof raw.deviceTokenSealed === 'string' ? { deviceTokenSealed: raw.deviceTokenSealed } : {}),
          ...(typeof raw.deviceTokenPlain === 'string' ? { deviceTokenPlain: raw.deviceTokenPlain } : {}),
          autoStart: raw.autoStart !== false,
          boundAt: typeof raw.boundAt === 'number' ? raw.boundAt : Date.now(),
        }
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') this.lastError = 'oneNat 绑定记录损坏，请重新执行 agent-web-service login'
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

  readDeviceToken() {
    if (!this.record) return undefined
    if (this.record.deviceTokenSealed) {
      const opened = this.sealer.openSecret(this.record.deviceTokenSealed)
      if (opened) return opened
    }
    if (this.record.deviceTokenPlain) return this.record.deviceTokenPlain
    return undefined
  }

  async storeDeviceToken({ serverUrl, owner, deviceName, token, autoStart = true }) {
    const sealed = this.sealer.sealSecret(token)
    await this.saveRecord({
      serverUrl,
      owner: owner || '',
      deviceName: deviceName || os.hostname(),
      ...(sealed ? { deviceTokenSealed: sealed } : { deviceTokenPlain: token }),
      autoStart,
      boundAt: Date.now(),
    })
  }

  serial(work) {
    const p = this.queue.then(async () => {
      if (this.closed) throw new Error('Hub oneNat 中继已停止')
      return work()
    })
    this.queue = p.catch(() => {})
    return p
  }

  clearPending() {
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = undefined
    this.pending = undefined
  }

  async onenatApi(endpoint, body) {
    await this.ensureLoaded()
    if (!this.record) throw new Error('尚未绑定 oneNat')
    const token = this.readDeviceToken()
    if (!token) throw new Error('无法解密 oneNat 设备令牌，请重新绑定')
    const res = await this.fetcher(this.record.serverUrl + endpoint, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        accept: 'application/json',
        authorization: 'Bearer ' + token,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(20_000),
    })
    const data = await res.json().catch(() => ({}))
    return { status: res.status, data }
  }

  formatApiUrl(raw) {
    if (!raw) return ''
    let clean = String(raw).trim().replace(/\/+$/, '')
    if (clean.startsWith('tcp://')) clean = 'http://' + clean.slice(6)
    return clean.endsWith('/api/v1') ? clean : clean + '/api/v1'
  }

  async status() {
    await this.ensureLoaded()
    const tunnel = await this.ensureTunnel()
    const st = await tunnel.status()
    const pending = this.pending && Date.now() < this.pending.expiresAt ? {
      serverUrl: this.pending.serverUrl,
      userCode: this.pending.userCode,
      verificationUri: this.pending.verificationUri,
      verificationUriComplete: this.pending.verificationUriComplete,
      expiresAt: this.pending.expiresAt,
      intervalSec: this.pending.intervalSec,
      deviceName: this.pending.deviceName,
    } : undefined
    if (this.pending && Date.now() >= this.pending.expiresAt) this.clearPending()
    const mappings = (Array.isArray(st.mappings) && st.mappings.length ? st.mappings : this.lastMappings).map(m => ({
      slot: m.slot || '',
      appKey: m.app_key || m.slot || '',
      appName: m.app_name || m.slot || '',
      mappingId: m.mapping_id || '',
      localPort: Number(m.local_port || 0),
      subdomain: m.subdomain || '',
      publicUrl: m.public_url || '',
      publicApiUrl: m.public_url ? this.formatApiUrl(m.public_url) : '',
      error: m.error || '',
    }))
    let phase = 'unbound'
    if (pending) phase = 'awaiting_approval'
    else if (this.record) {
      if (st.phase === 'online') phase = 'online'
      else if (st.phase === 'installing' || st.phase === 'connecting' || st.running) phase = st.phase || 'connecting'
      else if (this.lastError || st.error) phase = 'error'
      else phase = 'stopped'
    }
    return {
      bound: Boolean(this.record),
      phase,
      serverUrl: this.record?.serverUrl || pending?.serverUrl || this.defaultServerUrl,
      owner: this.record?.owner || '',
      deviceName: this.record?.deviceName || pending?.deviceName || os.hostname(),
      clientId: st.clientId || '',
      tunnelId: st.tunnelId || '',
      running: Boolean(st.running),
      autoStart: this.record ? this.record.autoStart : true,
      error: this.lastError || st.error || '',
      pending,
      mappings,
    }
  }

  /** 发起 1 次节点级设备码授权（app_type: "agent-web-service"）。 */
  startDeviceAuth(input = {}) {
    return this.serial(async () => {
      await this.ensureLoaded()
      const tunnel = await this.ensureTunnel()
      const st = await tunnel.status()
      const serverUrl = cleanOnenatServerUrl(input.serverUrl || this.record?.serverUrl || this.defaultServerUrl)
      const deviceName = String(input.name || this.record?.deviceName || os.hostname()).trim().slice(0, 64) || os.hostname()
      this.clearPending()
      this.lastError = ''
      const res = await this.fetcher(serverUrl + '/api/device/code', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ client_id: st.clientId, name: deviceName, app_type: 'agent-web-service' }),
        signal: AbortSignal.timeout(15_000),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || `申请设备码失败：HTTP ${res.status}`)
      this.pending = {
        serverUrl,
        deviceName,
        deviceCode: String(data.device_code || ''),
        userCode: String(data.user_code || ''),
        verificationUri: String(data.verification_uri || serverUrl + '/device'),
        verificationUriComplete: String(data.verification_uri_complete || `${serverUrl}/device?code=${encodeURIComponent(data.user_code || '')}`),
        expiresAt: Date.now() + Number(data.expires_in || 600) * 1000,
        intervalSec: Math.max(2, Number(data.interval || 3)),
      }
      this.schedulePoll()
      return this.status()
    })
  }

  cancelDeviceAuth() {
    return this.serial(async () => {
      this.clearPending()
      return this.status()
    })
  }

  schedulePoll() {
    if (!this.pending || this.closed) return
    this.pollTimer = setTimeout(() => {
      void this.pollOnce().catch(err => {
        this.lastError = err?.message || '轮询设备授权失败'
      })
    }, this.pending.intervalSec * 1000)
    this.pollTimer.unref?.()
  }

  async pollOnce() {
    const p = this.pending
    if (!p || this.closed) return
    if (Date.now() >= p.expiresAt) {
      this.clearPending()
      this.lastError = '设备码已过期，请重新执行 agent-web-service login'
      return
    }
    const res = await this.fetcher(p.serverUrl + '/api/device/token', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ device_code: p.deviceCode }),
      signal: AbortSignal.timeout(15_000),
    })
    const data = await res.json().catch(() => ({}))
    if (data.status === 'authorization_pending' || data.status === 'pending' || res.status === 202) {
      if (Number(data.interval) > 0) p.intervalSec = Math.max(2, Number(data.interval))
      this.schedulePoll()
      return
    }
    if (data.status === 'slow_down') {
      p.intervalSec = Math.max(p.intervalSec + 2, Number(data.interval) || (p.intervalSec + 2))
      this.schedulePoll()
      return
    }
    if (data.status === 'approved' && data.device_token) {
      this.clearPending()
      await this.storeDeviceToken({
        serverUrl: p.serverUrl,
        owner: String(data.owner || ''),
        deviceName: String(data.name || p.deviceName),
        token: String(data.device_token),
        autoStart: true,
      })
      await this.syncMappings()
      return
    }
    this.clearPending()
    this.lastError = data.message || data.error || (data.status === 'denied' || data.error === 'access_denied' ? '授权已在浏览器中被拒绝' : '设备授权未完成')
  }

  /** 将当前所有活跃引擎同步到唯一一条 oneNat 隧道（新增/移除应用均热同步，不重登）。 */
  syncMappings(explicitMappings) {
    return this.serial(async () => {
      await this.ensureLoaded()
      if (!this.record) return this.status()
      const tunnel = await this.ensureTunnel()
      const st = await tunnel.status()
      const mappings = Array.isArray(explicitMappings) ? explicitMappings : await this.getMappings()
      const { status, data } = await this.onenatApi('/api/client/bootstrap', {
        client_id: st.clientId,
        name: this.record.deviceName,
        app_type: 'agent-web-service',
        mappings,
      })
      if (status === 401) {
        await tunnel.stop()
        await this.clearRecord()
        this.lastError = 'oneNat 设备授权已失效或被撤销，请重新执行 agent-web-service login'
        throw new Error(this.lastError)
      }
      if (status < 200 || status >= 300) {
        const msg = typeof data.error === 'string' ? data.error : `oneNat 同步映射失败：HTTP ${status}`
        this.lastError = msg
        throw new Error(msg)
      }
      this.lastMappings = Array.isArray(data.mappings) ? data.mappings : []
      await tunnel.startManaged({
        config: String(data.config || ''),
        clientId: String(data.client_id || st.clientId),
        mappingId: String(data.mapping_id || ''),
        tunnelId: String(data.tunnel_id || ''),
        serverUrl: this.record.serverUrl,
        name: String(data.name || this.record.deviceName),
        protocol: 'https',
        mappings: this.lastMappings,
      })
      await this.refreshRemote().catch(() => {})
      this.lastError = ''
      this.monitorRemote()
      return this.status()
    })
  }

  async refreshRemote() {
    const tunnel = await this.ensureTunnel()
    const st = await tunnel.status()
    if (!st.running || !st.clientId || !this.record) return
    const { status, data } = await this.onenatApi('/api/client/status?client_id=' + encodeURIComponent(st.clientId))
    if (status === 401) {
      clearInterval(this.remoteStatusTimer)
      await tunnel.stop()
      await this.clearRecord()
      this.lastError = 'oneNat 设备授权已被撤销，请重新绑定'
      return
    }
    if (status >= 200 && status < 300) {
      if (Array.isArray(data.mappings)) this.lastMappings = data.mappings
      await tunnel.updateRemoteState(data)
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
        const tunnel = await this.ensureTunnel()
        const st = await tunnel.status()
        if (st.phase === 'online' && ticks % 7 !== 0) return
        await this.refreshRemote()
      })().catch(err => { this.lastError = err?.message || String(err) }).finally(() => { busy = false })
    }, 2_000)
    this.remoteStatusTimer.unref?.()
  }

  async restore() {
    try {
      await this.ensureLoaded()
      if (!this.record || !this.record.autoStart) return
      await this.syncMappings()
    } catch (err) {
      this.lastError = err?.message || 'oneNat 自动重连失败'
    }
  }

  unbind() {
    return this.serial(async () => {
      this.clearPending()
      clearInterval(this.remoteStatusTimer)
      await this.ensureLoaded()
      if (this.record) {
        await this.onenatApi('/api/client/revoke', {}).catch(() => {})
      }
      const tunnel = await this.ensureTunnel()
      await tunnel.stop()
      await this.onBeforeUnbind().catch(() => {})
      this.lastMappings = []
      await this.clearRecord()
      this.lastError = ''
      return this.status()
    })
  }

  async tailLogs(limit = 80) {
    const tunnel = await this.ensureTunnel()
    return tunnel.tailLogs(limit)
  }

  async close() {
    this.closed = true
    this.clearPending()
    clearInterval(this.remoteStatusTimer)
    await this.queue.catch(() => {})
    if (this.tunnel) await this.tunnel.close()
  }
}
