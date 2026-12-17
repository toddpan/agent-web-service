// fake-onenat.mjs — 契约测试用 oneNat Relay 替身（契约 3.7 / 4.3）
//
// 实现全部 11 条路由背后的方法：status()/startDeviceAuth()/cancelDeviceAuth()/start()/stop()/
// unbind()/checkClientUpdate()/installClient()/upgradeClient()/clientLogs()/localSetupToken(req)/
// localSetupAuthorized(req)/close()，返回与 dsh OnenatRelay 完全一致的形状（全程离线，不触网）。
import { hostname } from 'node:os'
import { randomBytes } from 'node:crypto'

const LOOPBACK_ADDRS = ['127.0.0.1', '::1', '::ffff:127.0.0.1']
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '[::1]']

export class FakeOnenatRelay {
  constructor({ defaultServerUrl = 'https://natpass.yikaihui.com', getMainPort = () => 0 } = {}) {
    this.defaultServerUrl = String(defaultServerUrl).replace(/\/+$/, '')
    this.getMainPort = getMainPort
    this.setupToken = randomBytes(32).toString('hex')
    this.pending = null
    /** 宿主接线行为记录（restore/close 调用计数，供接线单测断言） */
    this.calls = { restore: 0, close: 0 }
  }

  /** 宿主监听成功后调用的恢复入口（真实 OnenatRelay.restore；替身只记录） */
  async restore() { this.calls.restore += 1 }

  /** OnenatTunnel.status() 的未安装/未连接形状（静态确定） */
  #tunnelState() {
    return {
      configured: false,
      managed: false,
      installed: false,
      running: false,
      phase: 'stopped',
      clientId: '',
      serverUrl: this.defaultServerUrl,
      name: '',
      protocol: 'http',
      subdomain: '',
      remotePort: 0,
      localPort: this.getMainPort() || 0,
      restarts: 0,
    }
  }

  async status() {
    const out = {
      bound: false,
      serverUrl: this.pending?.serverUrl || this.defaultServerUrl,
      defaultServerUrl: this.defaultServerUrl,
      owner: '',
      deviceName: hostname(),
      autoStart: false,
      tunnel: this.#tunnelState(),
    }
    if (this.pending) out.pendingAuth = { ...this.pending }
    return out
  }

  async startDeviceAuth({ serverUrl, name } = {}) {
    const chosen = String(serverUrl || this.defaultServerUrl).replace(/\/+$/, '')
    const userCode = 'CONTRACT-1234'
    this.pending = {
      serverUrl: chosen,
      userCode,
      verificationUri: chosen + '/device',
      verificationUriComplete: chosen + '/device?code=' + encodeURIComponent(userCode),
      expiresAt: Date.now() + 600_000,
      intervalSec: 3,
      deviceName: String(name || hostname()).slice(0, 64),
    }
    return { ...this.pending }
  }

  async cancelDeviceAuth() { this.pending = null; return this.status() }
  async start() { return this.status() }
  async stop() { return this.status() }
  async unbind() { this.pending = null; return this.status() }

  async checkClientUpdate() {
    return { installed: false, current: '0.0.0', latest: '0.0.0', updateAvailable: false }
  }

  async installClient({ force } = {}) { return { installed: false, skipped: !force } }
  async upgradeClient(force) { return { upgraded: false, skipped: !force } }
  async clientLogs() { return { lines: ['[fake] oneNat relay ready (contract fixture)'] } }

  // ---------- 本机同源免令牌判定（与 dsh OnenatRelay.localGui 同逻辑） ----------

  #localGui(req) {
    const port = this.getMainPort() || 0
    if (!port || req.socket?.localPort !== port) return false
    if (!LOOPBACK_ADDRS.includes(req.socket?.remoteAddress || '')) return false
    if (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']) return false
    try {
      const host = new URL('http://' + req.headers.host)
      if (!LOOPBACK_HOSTS.includes(host.hostname) || Number(host.port) !== port) return false
      if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(String(req.headers['sec-fetch-site']))) return false
      if (req.headers.origin && req.headers.origin !== host.origin) return false
      return true
    } catch { return false }
  }

  localSetupToken(req) { return this.#localGui(req) ? this.setupToken : undefined }
  localSetupAuthorized(req) {
    return this.#localGui(req) && req.headers['x-relay-setup-token'] === this.setupToken
  }

  async close() { this.calls.close += 1; this.pending = null }
}
