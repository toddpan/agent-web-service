// hub.mjs — agent-web-service 统一节点 Hub 守护进程
//
// 职责：
//   1. 单进程统一守护本机所有已启用的 CLI 引擎（PI / Claude Code / Codex / OpenCode / ZCode / 未来扩展）
//      —— 不托管 DSH 插件（DSH 继续走独立隧道）；
//   2. 启动每个引擎子进程时注入 ONENAT_RELAY_MANAGED_BY=hub，避免子引擎各自启重复隧道；
//   3. 通过标准回环契约接口（/api/v1/api-keys*）为每个运行中引擎自动确保独立托管 API Key；
//   4. 聚合全部活跃引擎为 1 份 mappings[]，经 HubOnenatRelay 映射到 1 条 oneNat 隧道；
//   5. 提供 127.0.0.1:3079 极简管理 API 与本地 Web 控制台（查看状态、开关引擎、扫描新 CLI、一键绑定 oneNat）。
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { cliEngines, detectAgentCli, engineById, engineDataDir, installedPackage } from './engines.mjs'
import { DEFAULT_HUB_DIR, DEFAULT_ONENAT_URL, HubOnenatRelay, detectLegacyEngineRelays } from './hub-relay.mjs'

export const DEFAULT_HUB_PORT = 3079
const HUB_MANAGED_KEY_NAME = 'oneNat Hub（自动托管）'
const HUB_MANAGED_KEY_NOTE = 'agent-web-service Hub 统一单隧道托管的访问密钥'

function loadJsonSync(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return fallback }
}

function saveJsonSync(file, data) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
}

/** 读取或自动初始化 ~/.agent-web-service/config.json（自动扫描本机已装 CLI）。 */
export function loadOrInitHubConfig(hubDir = DEFAULT_HUB_DIR) {
  const file = path.join(hubDir, 'config.json')
  const existing = loadJsonSync(file, null)
  if (existing && typeof existing === 'object') {
    return {
      hubPort: Number(existing.hubPort) || DEFAULT_HUB_PORT,
      nodeName: String(existing.nodeName || os.hostname()).trim() || os.hostname(),
      defaultOnenatUrl: String(existing.defaultOnenatUrl || DEFAULT_ONENAT_URL).replace(/\/+$/, ''),
      engines: existing.engines && typeof existing.engines === 'object' ? existing.engines : {},
    }
  }
  const engines = {}
  for (const e of cliEngines()) {
    const pkg = installedPackage(e)
    const det = detectAgentCli(e)
    engines[e.id] = {
      enabled: Boolean(pkg && det.found),
      port: readEngineConfiguredPort(e),
    }
  }
  const cfg = {
    hubPort: DEFAULT_HUB_PORT,
    nodeName: os.hostname(),
    defaultOnenatUrl: DEFAULT_ONENAT_URL,
    engines,
  }
  saveJsonSync(file, cfg)
  return cfg
}

export function saveHubConfig(cfg, hubDir = DEFAULT_HUB_DIR) {
  saveJsonSync(path.join(hubDir, 'config.json'), cfg)
}

function readEngineConfiguredPort(engine) {
  const dir = engineDataDir(engine)
  if (dir) {
    const cfg = loadJsonSync(path.join(dir, 'config.json'), null)
    if (cfg && Number.isInteger(cfg.port) && cfg.port > 0) return cfg.port
  }
  return engine.defaultPort
}

async function readJsonBody(req) {
  let size = 0
  const chunks = []
  for await (const c of req) {
    size += c.length
    if (size > 65536) throw Object.assign(new Error('请求体过大'), { status: 413 })
    chunks.push(Buffer.from(c))
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

function sendJson(res, status, data) {
  res.statusCode = status
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(data))
}

function isLoopbackReq(req) {
  const addr = req.socket?.remoteAddress || ''
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

/** 读取引擎数据目录下的管理令牌（admin-token 由引擎惰性生成；不存在/不可读返回空串）。 */
function readEngineAdminToken(engineId) {
  const e = engineById(engineId)
  const dir = e ? engineDataDir(e) : null
  if (!dir) return ''
  try { return readFileSync(path.join(dir, 'admin-token'), 'utf8').trim() } catch { return '' }
}

export class AgentHub {
  constructor(options = {}) {
    this.hubDir = options.hubDir || DEFAULT_HUB_DIR
    this.config = options.config || loadOrInitHubConfig(this.hubDir)
    this.port = Number(options.port || this.config.hubPort || DEFAULT_HUB_PORT)
    this.fetcher = options.fetch ?? globalThis.fetch
    this.log = options.log || ((msg) => console.log(`[agent-hub] ${msg}`))
    this.children = new Map() // engineId -> { child, port, retries, restartTimer, stopping, managedKeyId, apiKey }
    this.syncTimer = undefined
    this.server = null
    this.closed = false
    this.relay = options.relay || new HubOnenatRelay({
      hubDir: this.hubDir,
      defaultServerUrl: this.config.defaultOnenatUrl,
      fetch: this.fetcher,
      log: (m) => this.log(`[onenat] ${String(m).trim()}`),
      getMappings: () => this.collectActiveMappings(),
      onBeforeUnbind: () => this.revokeAllManagedKeys(),
    })
  }

  /** 启动所有已启用引擎、恢复 oneNat 隧道并监听本地控制端口。 */
  async start() {
    for (const e of cliEngines()) {
      const ec = this.config.engines[e.id]
      if (ec?.enabled) this.startEngineProcess(e.id)
    }
    this.server = http.createServer((req, res) => void this.handleRequest(req, res))
    await new Promise((resolve, reject) => {
      this.server.once('error', reject)
      this.server.listen(this.port, '127.0.0.1', resolve)
    })
    const addr = this.server.address()
    if (addr && typeof addr === 'object') this.port = addr.port
    this.log(`管理服务已启动: http://127.0.0.1:${this.port}`)
    // 等子引擎启动几秒后自动恢复 oneNat 单隧道（已绑定时）
    await this.waitInitialEnginesReady(4_000)
    await this.relay.restore()
    return { port: this.port }
  }

  async waitInitialEnginesReady(timeoutMs) {
    const deadline = Date.now() + timeoutMs
    const enabled = cliEngines().filter(e => this.config.engines[e.id]?.enabled)
    if (!enabled.length) return
    while (Date.now() < deadline) {
      const statuses = await Promise.all(enabled.map(e => this.probeEngineHealth(e.id)))
      if (statuses.every(s => s.running)) return
      await new Promise(r => setTimeout(r, 300))
    }
  }

  enginePort(engineId) {
    const e = engineById(engineId)
    return Number(this.config.engines[engineId]?.port) || e?.defaultPort || 0
  }

  async probeEngineHealth(engineId) {
    const port = this.enginePort(engineId)
    if (!port) return { running: false, port: 0 }
    try {
      const res = await this.fetcher(`http://127.0.0.1:${port}/api/v1/healthz`, { signal: AbortSignal.timeout(1500) })
      const body = await res.json().catch(() => null)
      return { running: res.ok, port, version: body?.version || '' }
    } catch {
      return { running: false, port }
    }
  }

  /** 启动单个 CLI 引擎子进程（带 ONENAT_RELAY_MANAGED_BY=hub 防重复隧道）。 */
  startEngineProcess(engineId) {
    const engine = engineById(engineId)
    if (!engine || engine.kind !== 'cli') return false
    const existing = this.children.get(engineId)
    if (existing?.child && existing.child.exitCode === null && !existing.child.killed) return true
    const pkg = installedPackage(engine)
    if (!pkg) {
      this.log(`跳过 ${engineId}：包 ${engine.pkg} 未安装`)
      return false
    }
    const servicePath = path.join(pkg.dir, 'server', 'service.mjs')
    if (!existsSync(servicePath)) return false
    const port = this.enginePort(engineId)
    const dataDir = engineDataDir(engine)
    const env = { ...process.env, ONENAT_RELAY_MANAGED_BY: 'hub' }
    // macOS 下 claude-code 经 caffeinate -i 规避 launchd TCC 死锁
    const useCaffeinate = process.platform === 'darwin' && engineId === 'claude-code' && existsSync('/usr/bin/caffeinate')
    const cmd = useCaffeinate ? '/usr/bin/caffeinate' : process.execPath
    const args = useCaffeinate
      ? ['-i', process.execPath, servicePath, '--port', String(port), ...(dataDir ? ['--data-dir', dataDir] : [])]
      : [servicePath, '--port', String(port), ...(dataDir ? ['--data-dir', dataDir] : [])]
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true })
    const entry = {
      child,
      port,
      retries: existing?.retries || 0,
      restartTimer: undefined,
      stopping: false,
      managedKeyId: existing?.managedKeyId || '',
      apiKey: existing?.apiKey || '',
    }
    this.children.set(engineId, entry)
    this.log(`启动引擎 ${engine.appName} (127.0.0.1:${port}, pid=${child.pid})`)
    child.stderr?.on('data', (d) => {
      const line = d.toString('utf8').trim()
      if (line) this.log(`[${engineId}] ${line.slice(0, 300)}`)
    })
    child.once('exit', (code, sig) => {
      if (this.children.get(engineId)?.child !== child) return
      entry.child = null
      if (entry.stopping || this.closed) return
      if (!this.config.engines[engineId]?.enabled) return
      const delay = Math.min(30_000, 1_500 * 2 ** Math.min(entry.retries++, 4))
      this.log(`引擎 ${engineId} 意外退出 (${sig ?? code})，${Math.round(delay / 1000)}s 后自动拉起`)
      entry.restartTimer = setTimeout(() => {
        if (!this.closed && this.config.engines[engineId]?.enabled) this.startEngineProcess(engineId)
      }, delay)
      entry.restartTimer.unref?.()
    })
    return true
  }

  async stopEngineProcess(engineId) {
    const entry = this.children.get(engineId)
    if (!entry) return
    entry.stopping = true
    if (entry.restartTimer) clearTimeout(entry.restartTimer)
    const child = entry.child
    entry.child = null
    if (child && child.exitCode === null) {
      await new Promise(resolve => {
        const kill = setTimeout(() => { try { child.kill('SIGKILL') } catch {} resolve() }, 3_000)
        kill.unref()
        child.once('exit', () => { clearTimeout(kill); resolve() })
        try { child.kill('SIGTERM') } catch { clearTimeout(kill); resolve() }
      })
    }
    this.log(`已停止引擎 ${engineId}`)
  }

  /** 回环调用引擎管理接口（/api/v1/api-keys*）：自动携带该引擎 admin-token 头
   * （pi/zcode 已对回环请求强制校验 X-Admin-Token，对齐 dsh 安全模型）。
   * 引擎 admin-token 惰性落盘：首个被拒请求会让引擎生成令牌文件，此时重读并重试一次。 */
  async engineAdminFetch(engineId, port, pathname, init = {}) {
    const base = `http://127.0.0.1:${port}/api/v1`
    const call = () => {
      const token = readEngineAdminToken(engineId)
      return this.fetcher(`${base}${pathname}`, {
        ...init,
        headers: { accept: 'application/json', ...(token ? { 'x-admin-token': token } : {}), ...(init.headers || {}) },
        signal: init.signal || AbortSignal.timeout(4000),
      })
    }
    let res = await call()
    if (res.status === 401) {
      try { await res.arrayBuffer() } catch { /* 排空首次被拒响应 */ }
      res = await call()
    }
    return res
  }

  /** 通过标准回环 /api/v1/api-keys* 契约接口确保该引擎有独立托管 Key 且已开启鉴权。 */
  async ensureEngineApiKey(engineId, port) {
    const entry = this.children.get(engineId) || {}
    // 1. 列出已有 Key，优先复用同名活跃托管 Key
    const listRes = await this.engineAdminFetch(engineId, port, '/api-keys')
    const listJson = await listRes.json().catch(() => ({}))
    if (!listRes.ok || !listJson?.ok) throw new Error(`${engineId} 无法读取 API Keys：HTTP ${listRes.status}`)
    const keys = Array.isArray(listJson.data?.keys) ? listJson.data.keys : []
    let keyId = entry.managedKeyId
    let existing = keyId ? keys.find(k => k.id === keyId && k.status === 'active') : null
    if (!existing) existing = keys.find(k => k.name === HUB_MANAGED_KEY_NAME && k.status === 'active')
    let plaintext = ''
    if (existing) {
      const rev = await this.engineAdminFetch(engineId, port, `/api-keys/${encodeURIComponent(existing.id)}/reveal`, { method: 'POST' })
      const revJson = await rev.json().catch(() => ({}))
      if (rev.ok && revJson?.data?.plaintext) {
        keyId = existing.id
        plaintext = revJson.data.plaintext
      }
    }
    if (!plaintext) {
      const created = await this.engineAdminFetch(engineId, port, '/api-keys', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: HUB_MANAGED_KEY_NAME, note: HUB_MANAGED_KEY_NOTE }),
      })
      const cJson = await created.json().catch(() => ({}))
      if (!created.ok || !cJson?.data?.plaintext) throw new Error(`${engineId} 创建托管 Key 失败`)
      keyId = cJson.data.key?.id || ''
      plaintext = cJson.data.plaintext
    }
    // 确保开启数据面鉴权
    if (!listJson.data?.authEnabled) {
      await this.engineAdminFetch(engineId, port, '/api-keys/auth', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      }).catch(() => {})
    }
    if (this.children.has(engineId)) {
      this.children.get(engineId).managedKeyId = keyId
      this.children.get(engineId).apiKey = plaintext
    }
    return { id: keyId, plaintext }
  }

  async revokeAllManagedKeys() {
    for (const e of cliEngines()) {
      const port = this.enginePort(e.id)
      if (!port) continue
      const health = await this.probeEngineHealth(e.id)
      if (!health.running) continue
      try {
        const listRes = await this.engineAdminFetch(e.id, port, '/api-keys', { signal: AbortSignal.timeout(3000) })
        const listJson = await listRes.json().catch(() => ({}))
        for (const k of listJson?.data?.keys || []) {
          if (k.name === HUB_MANAGED_KEY_NAME && k.status === 'active') {
            await this.engineAdminFetch(e.id, port, `/api-keys/${encodeURIComponent(k.id)}/revoke`, { method: 'POST', signal: AbortSignal.timeout(3000) }).catch(() => {})
          }
        }
      } catch { /* ignore */ }
    }
  }

  /** 为所有已启用且运行中的引擎确保托管 Key（setup 完成输出用）：返回 Key 明细（含明文与文件路径）。
   * 单个引擎失败不阻断其他引擎，失败项带 error 字段如实上报。 */
  async ensureAllManagedKeys() {
    const keys = []
    for (const e of cliEngines()) {
      if (!this.config.engines[e.id]?.enabled) continue
      const port = this.enginePort(e.id)
      if (!port) continue
      const health = await this.probeEngineHealth(e.id)
      if (!health.running) continue
      try {
        const k = await this.ensureEngineApiKey(e.id, port)
        const dir = engineDataDir(e)
        keys.push({
          engineId: e.id,
          appName: e.appName || e.host,
          port,
          keyId: k.id,
          plaintext: k.plaintext,
          keysFile: dir ? path.join(dir, 'api-keys.json') : '',
          adminTokenFile: dir ? path.join(dir, 'admin-token') : '',
        })
      } catch (err) {
        keys.push({ engineId: e.id, appName: e.appName || e.host, port, error: err?.message || String(err) })
      }
    }
    return { keys }
  }

  /** 汇总所有已启用且健康运行中的 CLI 引擎为 oneNat 多映射数组。 */
  async collectActiveMappings() {
    const out = []
    for (const e of cliEngines()) {
      if (!this.config.engines[e.id]?.enabled) continue
      const port = this.enginePort(e.id)
      if (!port) continue
      const health = await this.probeEngineHealth(e.id)
      if (!health.running) continue
      let apiKey = ''
      try {
        const k = await this.ensureEngineApiKey(e.id, port)
        apiKey = k.plaintext
      } catch (err) {
        this.log(`警告：获取 ${e.id} 托管 Key 失败（${err?.message || err}），跳过该映射`)
        continue
      }
      out.push({
        slot: e.id,
        app_key: e.appKey || e.id,
        app_name: e.appName || e.host,
        app_type: 'agent-web-service',
        protocol: 'https',
        local_port: port,
        note: e.appName || e.host,
        api_key: apiKey,
      })
    }
    return out
  }

  scheduleSync() {
    clearTimeout(this.syncTimer)
    this.syncTimer = setTimeout(() => {
      void this.relay.syncMappings().catch(err => this.log(`同步映射失败: ${err?.message || err}`))
    }, 600)
    this.syncTimer.unref?.()
  }

  async enableEngine(engineId, opts = {}) {
    const e = engineById(engineId)
    if (!e || e.kind !== 'cli') throw new Error(`未知或不支持的 CLI 引擎：${engineId}`)
    const port = Number(opts.port) || this.enginePort(engineId)
    this.config.engines[engineId] = { enabled: true, port }
    saveHubConfig(this.config, this.hubDir)
    this.startEngineProcess(engineId)
    // 等最多 4s 让新引擎就绪后立即热同步到 oneNat
    const deadline = Date.now() + 4_000
    while (Date.now() < deadline) {
      if ((await this.probeEngineHealth(engineId)).running) break
      await new Promise(r => setTimeout(r, 250))
    }
    await this.relay.syncMappings().catch(err => this.log(`同步失败: ${err?.message || err}`))
    return this.fullStatus()
  }

  async disableEngine(engineId) {
    const e = engineById(engineId)
    if (!e || e.kind !== 'cli') throw new Error(`未知或不支持的 CLI 引擎：${engineId}`)
    this.config.engines[engineId] = { ...(this.config.engines[engineId] || {}), enabled: false, port: this.enginePort(engineId) }
    saveHubConfig(this.config, this.hubDir)
    await this.stopEngineProcess(engineId)
    await this.relay.syncMappings().catch(err => this.log(`同步失败: ${err?.message || err}`))
    return this.fullStatus()
  }

  /** 重新扫描本机已安装的 agent CLI，自动启用新发现的引擎并热同步到 oneNat（无需重登）。 */
  async scanAndSync() {
    const newlyEnabled = []
    for (const e of cliEngines()) {
      const pkg = installedPackage(e)
      const det = detectAgentCli(e)
      const cur = this.config.engines[e.id]
      if (pkg && det.found && !cur?.enabled) {
        this.config.engines[e.id] = { enabled: true, port: cur?.port || readEngineConfiguredPort(e) }
        newlyEnabled.push(e.id)
        this.startEngineProcess(e.id)
      }
    }
    if (newlyEnabled.length) {
      saveHubConfig(this.config, this.hubDir)
      const deadline = Date.now() + 4_000
      while (Date.now() < deadline) {
        const checks = await Promise.all(newlyEnabled.map(id => this.probeEngineHealth(id)))
        if (checks.every(c => c.running)) break
        await new Promise(r => setTimeout(r, 250))
      }
    }
    await this.relay.syncMappings().catch(err => this.log(`同步失败: ${err?.message || err}`))
    return { newlyEnabled, ...(await this.fullStatus()) }
  }

  async fullStatus() {
    const relay = await this.relay.status()
    const mapBySlot = new Map((relay.mappings || []).map(m => [m.slot, m]))
    const engines = []
    for (const e of cliEngines()) {
      const pkg = installedPackage(e)
      const det = detectAgentCli(e)
      const ec = this.config.engines[e.id] || { enabled: false, port: e.defaultPort }
      const health = await this.probeEngineHealth(e.id)
      const mapped = mapBySlot.get(e.id)
      engines.push({
        id: e.id,
        appKey: e.appKey || e.id,
        appName: e.appName || e.host,
        pkg: e.pkg,
        pkgInstalled: Boolean(pkg),
        pkgVersion: pkg?.version || '',
        cliDetected: det.found,
        cliVersion: det.version || '',
        enabled: Boolean(ec.enabled),
        port: Number(ec.port) || e.defaultPort,
        running: health.running,
        version: health.version || '',
        mapping: mapped || null,
      })
    }
    return {
      hub: { port: this.port, hubDir: this.hubDir, nodeName: this.config.nodeName },
      relay,
      engines,
      legacyRelays: detectLegacyEngineRelays(),
    }
  }

  renderDashboardHtml() {
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>agent-web-service 节点控制台</title>
<style>
  body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f172a;color:#e2e8f0;margin:0;padding:24px}
  .wrap{max-width:920px;margin:0 auto}
  h1{font-size:20px;margin:0 0 6px} .sub{color:#94a3b8;font-size:13px;margin:0 0 20px}
  .card{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:16px 20px;margin-bottom:16px}
  .row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
  .btn{background:#2563eb;color:#fff;border:0;border-radius:6px;padding:7px 14px;cursor:pointer;font-size:13px}
  .btn.ghost{background:#334155;color:#e2e8f0} .btn.danger{background:#dc2626}
  .badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;background:#334155}
  .badge.ok{background:#15803d;color:#fff} .badge.err{background:#b91c1c;color:#fff}
  table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}
  th,td{text-align:left;padding:8px 6px;border-bottom:1px solid #334155}
  .mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}
  input{background:#0f172a;color:#e2e8f0;border:1px solid #475569;border-radius:6px;padding:6px 10px;font-size:13px}
  a{color:#60a5fa}
</style></head><body><div class="wrap">
  <h1>agent-web-service 本地控制台</h1>
  <p class="sub">① 开箱即用：把本机 PI / Claude Code / Codex / OpenCode / ZCode 暴露为统一 HTTP + SSE Web Service API；② 可选绑定 oneNat，用 1 条隧道把全部本地 API 映射到外网。</p>
  <div class="card" id="engines-card">加载中…</div>
  <div class="card" id="relay-card">加载中…</div>
</div>
<script>
async function req(p, m, b){
  const r = await fetch(p, { method: m||'GET', headers: b?{'content-type':'application/json'}:{}, body: b?JSON.stringify(b):undefined });
  const j = await r.json().catch(()=>({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || 'HTTP '+r.status);
  return j.data;
}
function esc(s){ return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
async function load(){
  const d = await req('/api/status');
  const r = d.relay;
  let rh = '<div class="row"><div><b>公网映射 · oneNat（可选）</b> ' +
    '<span class="badge '+(r.phase==='online'?'ok':r.phase==='error'?'err':'')+'">'+(r.bound?esc(r.phase):'未启用 · 仅本地使用')+'</span>' +
    (r.bound ? ' <span class="mono">'+esc(r.deviceName)+' ('+esc(r.owner||'-')+')</span>' : '') + '</div><div>';
  if (!r.bound && !r.pending) rh += '<button class="btn" onclick="startBind()">绑定 oneNat 映射到公网</button>';
  if (r.bound) rh += '<button class="btn ghost" onclick="syncNow()">同步映射</button> <button class="btn danger" onclick="unbind()">解绑</button>';
  rh += '</div></div>';
  if (!r.bound && !r.pending) {
    rh += '<div class="row" style="margin-top:10px"><input id="srv" value="'+esc(r.serverUrl)+'" style="flex:1" placeholder="oneNat 服务地址"><input id="name" value="'+esc(d.hub.nodeName)+'" placeholder="节点名称"></div>';
  }
  if (r.pending) {
    rh += '<div style="margin-top:12px;padding:12px;background:#0f172a;border-radius:8px">请打开确认链接：<a target="_blank" href="'+esc(r.pending.verificationUriComplete)+'">'+esc(r.pending.verificationUriComplete)+'</a><br>设备码：<b class="mono" style="font-size:18px">'+esc(r.pending.userCode)+'</b> <button class="btn ghost" style="margin-left:10px" onclick="cancelBind()">取消</button></div>';
  }
  if (r.error) rh += '<div style="margin-top:8px;color:#fca5a5">错误：'+esc(r.error)+'</div>';
  document.getElementById('relay-card').innerHTML = rh;

  let eh = '<div class="row"><b>本地 Web Service API 应用</b><button class="btn ghost" onclick="scan()">扫描新安装的 CLI</button></div>';
  eh += '<table><thead><tr><th>应用</th><th>CLI</th><th>本地 API / 文档</th><th>运行态</th><th>公网映射（可选）</th><th>操作</th></tr></thead><tbody>';
  for (const e of d.engines) {
    const localApi = 'http://127.0.0.1:'+e.port+'/api/v1';
    const localCell = '<span class="mono">'+esc(localApi)+'</span>' + (e.running ? ' <a target="_blank" href="'+esc(localApi+'/docs')+'">文档</a> · <a target="_blank" href="'+esc(localApi+'/settings/api-keys')+'">密钥</a>' : '');
    const pub = e.mapping && e.mapping.publicApiUrl ? '<span class="mono">'+esc(e.mapping.publicApiUrl)+'</span>' : '<span style="color:#64748b">仅本地</span>';
    eh += '<tr><td><b>'+esc(e.appName)+'</b> <span class="mono" style="color:#94a3b8">'+esc(e.appKey)+'</span></td>'+
      '<td>'+(e.cliDetected?'✓ '+esc(e.cliVersion||'已安装'):'<span style="color:#64748b">未检测到</span>')+'</td>'+
      '<td>'+localCell+'</td>'+
      '<td><span class="badge '+(e.running?'ok':'')+'">'+(e.running?'运行中':'未运行')+'</span></td>'+
      '<td>'+pub+'</td>'+
      '<td>'+(e.enabled?'<button class="btn ghost" onclick="toggle(\\''+esc(e.id)+'\\',false)">停用</button>':'<button class="btn" onclick="toggle(\\''+esc(e.id)+'\\',true)">启用</button>')+'</td></tr>';
  }
  eh += '</tbody></table>';
  document.getElementById('engines-card').innerHTML = eh;
}
async function startBind(){ try{ await req('/api/onenat/device/start','POST',{ serverUrl: document.getElementById('srv')?.value, name: document.getElementById('name')?.value }); await load(); }catch(e){ alert(e.message); } }
async function cancelBind(){ await req('/api/onenat/device/cancel','POST'); await load(); }
async function syncNow(){ try{ await req('/api/onenat/sync','POST'); await load(); }catch(e){ alert(e.message); } }
async function unbind(){ if(!confirm('确定解绑本机 oneNat 隧道？')) return; await req('/api/onenat/unbind','POST'); await load(); }
async function scan(){ try{ await req('/api/scan','POST'); await load(); }catch(e){ alert(e.message); } }
async function toggle(id, on){ try{ await req('/api/engines/'+encodeURIComponent(id)+'/'+(on?'enable':'disable'),'POST'); await load(); }catch(e){ alert(e.message); } }
load(); setInterval(load, 4000);
</script></body></html>`
  }

  async handleRequest(req, res) {
    if (!isLoopbackReq(req)) {
      return sendJson(res, 403, { ok: false, error: 'Hub 管理接口仅允许本机回环访问' })
    }
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    const p = url.pathname
    const m = req.method || 'GET'
    try {
      if (p === '/' && m === 'GET') {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        return res.end(this.renderDashboardHtml())
      }
      if (p === '/api/healthz' && m === 'GET') return sendJson(res, 200, { ok: true })
      if (p === '/api/status' && m === 'GET') return sendJson(res, 200, { ok: true, data: await this.fullStatus() })
      if (p === '/api/keys/ensure' && m === 'POST') {
        return sendJson(res, 200, { ok: true, data: await this.ensureAllManagedKeys() })
      }
      if (p === '/api/scan' && m === 'POST') return sendJson(res, 200, { ok: true, data: await this.scanAndSync() })
      if (p === '/api/onenat/device/start' && m === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, { ok: true, data: await this.relay.startDeviceAuth(body) })
      }
      if (p === '/api/onenat/device/cancel' && m === 'POST') {
        return sendJson(res, 200, { ok: true, data: await this.relay.cancelDeviceAuth() })
      }
      if (p === '/api/onenat/sync' && m === 'POST') {
        return sendJson(res, 200, { ok: true, data: await this.relay.syncMappings() })
      }
      if (p === '/api/onenat/unbind' && m === 'POST') {
        return sendJson(res, 200, { ok: true, data: await this.relay.unbind() })
      }
      if (p === '/api/onenat/logs' && m === 'GET') {
        return sendJson(res, 200, { ok: true, data: { lines: await this.relay.tailLogs(80) } })
      }
      const em = /^\/api\/engines\/([^/]+)\/(enable|disable)$/.exec(p)
      if (em && m === 'POST') {
        const id = decodeURIComponent(em[1])
        const body = await readJsonBody(req).catch(() => ({}))
        const data = em[2] === 'enable' ? await this.enableEngine(id, body) : await this.disableEngine(id)
        return sendJson(res, 200, { ok: true, data })
      }
      sendJson(res, 404, { ok: false, error: 'Not Found' })
    } catch (err) {
      sendJson(res, err?.status || 400, { ok: false, error: err?.message || String(err) })
    }
  }

  async close() {
    this.closed = true
    clearTimeout(this.syncTimer)
    await this.relay.close().catch(() => {})
    await Promise.all([...this.children.keys()].map(id => this.stopEngineProcess(id)))
    if (this.server) {
      await new Promise(resolve => this.server.close(() => resolve()))
      this.server = null
    }
  }
}
