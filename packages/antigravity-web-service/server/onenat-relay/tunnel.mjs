// tunnel.mjs — oneNat 受管隧道：客户端二进制下载/校验/托管进程（宿主无关）
// 移植自 dsh-web-service@0.10.4 src/onenat-tunnel.ts。
// 与 dsh 的差异：
//   1. 不移植 Android 相关（vendor/security-node/android-env.mjs、linker64 加载与最小 env）——
//      兄弟插件不跑在 Android；onenatReleaseAsset 对 android 平台按「不支持」抛同样的中文错误；
//   2. 不移植直连 oneNat 的账号密码 fallback（ensure()/login()/api()）——relay 只走受管
//      startManaged 流程，兄弟插件没有 WorkBuddy 账号面；
//   3. GitHub API 的 User-Agent 从 'dsh-web-service-onenat' 改为 'onenat-relay'。
import { createHash, randomBytes } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'

const RELEASE_REPO = 'toddpan/onenat'
/** GitHub 直连被墙/限速时的加速镜像；仅替换下载主机，SHA256 校验兜底保证内容与官方一致。 */
const RELEASE_SOURCE_WRAPS = [
  p => p,
  p => 'https://ghfast.top/' + p,
  p => 'https://gh-proxy.com/' + p,
]
/** 首源（直连 GitHub）的单次尝试预算：直连被限速时尽快换源，已下载字节经断点续传跨源累积。 */
const DIRECT_ATTEMPT_BUDGET_MS = 45_000
/** 连接/响应头阶段限时；头到达后解除，正文交给停滞守卫，避免慢链路被总超时腰斩。 */
const CONNECT_TIMEOUT_MS = 20_000
/** 正文 30 秒无字节视为停滞，换下一个源/尝试。 */
const STALL_TIMEOUT_MS = 30_000
const MAX_ASSET_BYTES = 100 * 1024 * 1024

/** Asset names match ONENAT's Makefile release-clients and GitHub Releases. */
export function onenatReleaseAsset(platform = process.platform, arch = process.arch) {
  const os = ({ darwin: 'darwin', linux: 'linux', win32: 'windows' })[platform]
  const cpu = ({ x64: 'amd64', arm64: 'arm64', arm: 'arm' })[arch]
  if (!os || !cpu || (cpu === 'arm' && os !== 'linux')) throw new Error('ONENAT 不支持当前平台：' + platform + '/' + arch)
  return 'onenat-client_' + os + '_' + cpu + (os === 'windows' ? '.exe' : '')
}

/** 比较 v1.2.3 / r2026.11.16 形态的 release tag；解析失败的一方视为更旧（宁可漏报升级也不误报），预发布排在正式版之前。 */
export function compareVersionTags(a, b) {
  const parse = tag => {
    const match = /^v?r?(\d+(?:\.\d+)*)(?:[-+](.*))?$/i.exec(String(tag).trim())
    return match ? { parts: match[1].split('.').map(Number), pre: match[2] || undefined } : null
  }
  const left = parse(a)
  const right = parse(b)
  if (!left && !right) return 0
  if (!left) return -1
  if (!right) return 1
  const width = Math.max(left.parts.length, right.parts.length)
  for (let i = 0; i < width; i++) {
    const x = left.parts[i] ?? 0
    const y = right.parts[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  if (!!left.pre !== !!right.pre) return left.pre ? -1 : 1
  return 0
}

/** GitHub API 优先，限流/直连失败时退回 releases/latest 的 HTML 重定向（含加速镜像源）。 */
async function latestReleaseTag(fetcher) {
  try {
    const response = await fetcher('https://api.github.com/repos/' + RELEASE_REPO + '/releases/latest', { signal: AbortSignal.timeout(20_000), headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'onenat-relay' } })
    if (response.ok) return String((await response.json()).tag_name ?? '')
  } catch { /* GitHub's HTML redirect remains usable when the API is rate limited. */ }
  let last
  for (const wrap of RELEASE_SOURCE_WRAPS) {
    try {
      const response = await fetchWithConnectTimeout(fetcher, wrap('https://github.com/' + RELEASE_REPO + '/releases/latest'), {})
      if (!response.ok) throw new Error('HTTP ' + response.status)
      // 镜像源的最终 URL 可能是 github.com 原形，也可能带镜像前缀，宽松匹配 tag 段即可。
      const match = /github\.com\/toddpan\/onenat\/releases\/tag\/([^/?#]+)/.exec(response.url)
      await response.body?.cancel()
      if (match) return decodeURIComponent(match[1])
      throw new Error('ONENAT GitHub latest 未返回有效的 release tag')
    } catch (error) { last = error }
  }
  throw last instanceof Error ? last : new Error('无法查询 ONENAT GitHub Release')
}

function checksumFor(text, asset) {
  for (const line of text.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+[*]?(.+)$/.exec(line.trim())
    if (m && m[2].replace(/^\.\//, '') === asset) return m[1].toLowerCase()
  }
  throw new Error('ONENAT checksums.txt 未包含 ' + asset)
}

async function privateWrite(file, content, mode = 0o600) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = file + '.' + randomBytes(6).toString('hex') + '.tmp'
  try {
    await fs.writeFile(temporary, content, { mode, flag: 'wx' })
    await fs.rename(temporary, file)
    await fs.chmod(file, mode)
  } finally { await fs.unlink(temporary).catch(() => {}) }
}

/** 连接/响应头阶段限时；头到达后解除中止信号，正文由停滞守卫接管。 */
function fetchWithConnectTimeout(fetcher, url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CONNECT_TIMEOUT_MS)
  return fetcher(url, { ...init, signal: controller.signal }).finally(() => clearTimeout(timer))
}

/** 单次读：30 秒无字节视为停滞并取消流。 */
async function readChunk(reader) {
  let stallTimer
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        stallTimer = setTimeout(() => { reject(new Error('下载停滞超过 ' + Math.round(STALL_TIMEOUT_MS / 1000) + ' 秒')); void reader.cancel().catch(() => {}) }, STALL_TIMEOUT_MS)
      }),
    ])
  } finally { clearTimeout(stallTimer) }
}

/** 多源断点续传下载：字节跨尝试累积，206 续传、源不支持 Range 时回退全量，SHA256 由调用方校验。 */
async function downloadBytes(fetcher, sources, maxBytes, onProgress) {
  const maxAttempts = sources.length * 2
  let chunks = []
  let received = 0
  let total
  let last
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const sourceIndex = (attempt - 1) % sources.length
    // 直连预算按整次尝试计时：涓流限速（每秒都有字节、永不触发停滞守卫）也能在预算内换源。
    const deadlineAt = new URL(sources[sourceIndex]).hostname === 'github.com' ? Date.now() + DIRECT_ATTEMPT_BUDGET_MS : undefined
    try {
      onProgress?.(received, total, attempt)
      const resumed = received > 0
      const response = await fetchWithConnectTimeout(fetcher, sources[sourceIndex], resumed ? { headers: { Range: 'bytes=' + received + '-' } } : {})
      if (!response.ok) throw new Error('下载 ONENAT 失败：HTTP ' + response.status)
      if (response.status !== 206 && resumed) { chunks = []; received = 0 }
      if (response.status === 206) {
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '')
        if (!range || Number(range[1]) !== received || Number(range[2]) < received || Number(range[2]) >= Number(range[3])) {
          await response.body?.cancel()
          throw new Error('ONENAT 断点续传响应范围无效')
        }
        total = Number(range[3])
      } else {
        const declared = Number(response.headers.get('content-length') || 0)
        total = declared > 0 ? declared : undefined
      }
      if ((total ?? 0) > maxBytes) throw new Error('ONENAT 下载文件超过大小限制')
      const reader = response.body?.getReader()
      if (!reader) throw new Error('ONENAT 下载响应为空')
      let clearBudget
      const budget = deadlineAt ? new Promise((_, reject) => {
        const timer = setTimeout(() => { reject(new Error('直连下载过慢，换源重试')); void reader.cancel().catch(() => {}) }, Math.max(1_000, deadlineAt - Date.now()))
        clearBudget = () => clearTimeout(timer)
      }) : undefined
      try {
        for (;;) {
          const { value, done } = await Promise.race([readChunk(reader), ...(budget ? [budget] : [])])
          if (done) break
          chunks.push(Buffer.from(value))
          received += value.byteLength
          if (received > maxBytes) { await reader.cancel().catch(() => {}); throw new Error('ONENAT 下载文件超过大小限制') }
          onProgress?.(received, total, attempt)
        }
      } finally { clearBudget?.(); void reader.cancel().catch(() => {}) }
      if (total !== undefined && received !== total) throw new Error('ONENAT 下载响应提前结束，继续断点续传')
      return Buffer.concat(chunks)
    } catch (error) {
      last = error
      if (attempt < maxAttempts) await new Promise(resolve => setTimeout(resolve, Math.min(8_000, 1_000 * 2 ** (attempt - 1))))
    }
  }
  throw new Error('ONENAT 下载失败（已尝试直连与镜像源共 ' + maxAttempts + ' 次）： ' + errorText(last))
}

/**
 * 下载并校验 oneNat 客户端二进制（GitHub release toddpan/onenat，checksums.txt SHA256 兜底）。
 * @param {object} options
 * @param {string} options.dir              客户端目录（缓存 installed.json 与二进制）
 * @param {typeof fetch} [options.fetch]    注入 fetch（测试用）
 * @param {string} [options.platform]       缺省 process.platform
 * @param {string} [options.arch]           缺省 process.arch
 * @param {boolean} [options.refresh]       true 跳过本地缓存校验，强制重新下载
 * @param {(progress: OnenatInstallProgress) => void} [options.onProgress]
 * @returns {Promise<{ binary: string, releaseTag: string }>}
 */
export async function installOnenatClient(options) {
  const startedAt = Date.now()
  const report = (phase, message, extra = {}) => options.onProgress?.({ phase, message, startedAt, ...extra })
  report('resolving', '正在检查本地客户端与发行版')
  const fetcher = options.fetch ?? globalThis.fetch
  const asset = onenatReleaseAsset(options.platform, options.arch)
  const binary = path.join(options.dir, asset)
  const manifestFile = path.join(options.dir, 'installed.json')
  if (!options.refresh) {
    try {
      const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'))
      const bytes = await fs.readFile(binary)
      if (manifest.asset === asset && /^[a-f0-9]{64}$/.test(manifest.sha256) && createHash('sha256').update(bytes).digest('hex') === manifest.sha256) {
        await fs.chmod(binary, 0o700)
        report('done', '已验证本地客户端，无需下载')
        return { binary, releaseTag: manifest.releaseTag }
      }
    } catch { /* Install only after verified cache lookup failed. */ }
  }
  const releaseTag = await latestReleaseTag(fetcher)
  if (!/^[a-zA-Z0-9._-]+$/.test(releaseTag)) throw new Error('ONENAT GitHub release tag 无效')
  const base = 'https://github.com/' + RELEASE_REPO + '/releases/download/' + encodeURIComponent(releaseTag) + '/'
  report('checksums', '正在获取 SHA256 校验清单')
  const sums = await downloadBytes(fetcher, RELEASE_SOURCE_WRAPS.map(wrap => wrap(base + 'checksums.txt')), 2 * 1024 * 1024)
  const expected = checksumFor(sums.toString('utf8'), asset)
  // 直连可能返回被中间链路损坏的「完整」数据：单源下载成功但校验失败时按源重拉，直到校验通过或源耗尽。
  let bytes
  let lastError
  for (let sourceOffset = 0; sourceOffset < RELEASE_SOURCE_WRAPS.length; sourceOffset++) {
    try {
      const candidate = await downloadBytes(fetcher, RELEASE_SOURCE_WRAPS.slice(sourceOffset).map(wrap => wrap(base + asset)), MAX_ASSET_BYTES, (bytesDone, bytesTotal, attempt) => {
        report('downloading', attempt > 1 ? `下载重试中（第 ${attempt} 次尝试，自动换源/断点续传）` : '正在下载 ONENAT 客户端，首次下载可能需要几分钟', {
          bytesDone, bytesTotal, attempt,
          percent: bytesTotal ? Math.min(100, Math.floor(bytesDone / bytesTotal * 100)) : undefined,
        })
      })
      report('verifying', '下载完成，正在校验 SHA256')
      if (createHash('sha256').update(candidate).digest('hex') !== expected) throw new Error('ONENAT 客户端 SHA256 校验失败（该源数据损坏），换源重试')
      bytes = candidate
      break
    } catch (error) { lastError = error }
  }
  if (!bytes) throw lastError instanceof Error ? lastError : new Error('ONENAT 客户端下载失败')
  report('installing', '校验通过，正在安装客户端')
  await privateWrite(binary, bytes, 0o700)
  await privateWrite(manifestFile, JSON.stringify({ asset, releaseTag, sha256: expected }))
  report('done', '客户端安装完成')
  return { binary, releaseTag }
}

function errorText(error) { return error instanceof Error ? error.message : String(error) }

/**
 * 受管 oneNat 隧道：持有客户端二进制、私有状态（private.json/managed.yml）与子进程。
 * @param {object} options
 * @param {string} options.dir                       客户端目录（含 private.json / managed.yml / 二进制）
 * @param {() => number} options.onLocalPort         隧道回源的本地服务端口
 * @param {(message: string) => void} [options.log]
 * @param {typeof fetch} [options.fetch]             注入 fetch（测试用）
 * @param {(binary: string, args: string[]) => ChildProcess} [options.spawnClient] 注入子进程（测试用）
 * @param {string} [options.platform] / [options.arch]  资产名映射（测试用）
 */
export class OnenatTunnel {
  constructor(options) {
    this.opts = options
    this.fetcher = options.fetch ?? globalThis.fetch
    this.file = path.join(options.dir, 'private.json')
    this.configFile = path.join(options.dir, 'managed.yml')
    this.saved = { clientId: randomBytes(18).toString('hex') }
    this.child = undefined
    this.binary = undefined
    this.releaseTag = undefined
    this.installProgress = undefined
    this.startedAt = undefined
    this.restarts = 0
    this.logs = []
    this.phase = 'stopped'
    this.lastError = undefined
    this.publicUrl = undefined
    this.origin = undefined
    this.operation = Promise.resolve()
    this.restart = undefined
    this.stopped = true
    this.closed = false
    this.retries = 0
    this.ready = this.load()
  }

  async load() {
    await fs.mkdir(this.opts.dir, { recursive: true, mode: 0o700 })
    await fs.chmod(this.opts.dir, 0o700)
    try {
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'))
      if (!/^[a-zA-Z0-9_-]{16,80}$/.test(saved.clientId)) throw new Error('invalid client_id')
      this.saved = saved
      await fs.chmod(this.file, 0o600)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new Error('ONENAT 私有配置损坏；请检查后重试')
      await this.save()
    }
    const asset = onenatReleaseAsset(this.opts.platform, this.opts.arch)
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(this.opts.dir, 'installed.json'), 'utf8'))
      const binary = path.join(this.opts.dir, asset)
      if (manifest.asset === asset && createHash('sha256').update(await fs.readFile(binary)).digest('hex') === manifest.sha256) {
        this.binary = binary
        this.releaseTag = manifest.releaseTag
      }
    } catch { /* Not installed yet. */ }
  }

  save() { return privateWrite(this.file, JSON.stringify(this.saved, null, 2) + '\n') }

  enqueue(fn) {
    const pending = this.operation.then(() => this.ready).then(fn)
    this.operation = pending.catch(() => {})
    return pending
  }

  sanitize(message) {
    const password = this.saved.settings?.password
    if (password) message = message.split(password).join('[redacted]')
    return message.replace(/ngk-[a-zA-Z0-9-]+/g, '[redacted]').replace(/(authtoken|password|cookie)\s*[:=]\s*[^\s]+/gi, '$1=[redacted]')
  }

  fail(error) { this.lastError = this.sanitize(errorText(error)); this.phase = 'error'; this.origin = undefined; this.publicUrl = undefined }

  view() {
    const direct = this.saved.settings
    const managed = this.saved.managed
    const protocol = managed?.protocol ?? direct?.protocol ?? 'https'
    const serverUrl = managed?.serverUrl ?? direct?.serverUrl ?? ''
    const name = managed?.name ?? direct?.name ?? ''
    const subdomain = managed?.subdomain ?? direct?.subdomain ?? ''
    const remotePort = managed?.remotePort ?? direct?.remotePort ?? 0
    return {
      configured: !!managed || !!direct, managed: !!managed, installed: !!this.binary, running: !!this.child && this.child.exitCode === null && !this.child.killed,
      phase: this.phase, clientId: this.saved.clientId, serverUrl, name, protocol, subdomain, remotePort,
      localPort: this.opts.onLocalPort(), tunnelId: managed?.tunnelId, mappingId: managed?.mappingId,
      publicUrl: this.publicUrl, origin: this.origin, mappings: this.remoteMappings ?? [], error: this.lastError, releaseTag: this.releaseTag,
      startedAt: this.startedAt, restarts: this.restarts, binaryPath: this.binary, installProgress: this.installProgress,
      settings: { serverUrl, username: direct?.username ?? '', name, protocol, subdomain, remotePort, autoStart: managed?.autoStart ?? direct?.autoStart ?? true, passwordSet: !!direct?.password },
    }
  }

  async status() { await this.ready; return this.view() }

  async install() {
    if (this.binary) return
    this.phase = 'installing'
    const installed = await installOnenatClient({ ...this.opts, fetch: this.fetcher, onProgress: progress => { this.installProgress = progress } })
    this.binary = installed.binary
    this.releaseTag = installed.releaseTag
  }

  async terminate() {
    if (this.restart) clearTimeout(this.restart)
    this.restart = undefined
    const child = this.child
    this.child = undefined
    if (!child || child.exitCode !== null) return
    await new Promise(resolve => {
      const kill = setTimeout(() => { child.kill('SIGKILL'); resolve() }, 3_000)
      kill.unref()
      child.once('exit', () => { clearTimeout(kill); resolve() })
      child.kill('SIGTERM')
    })
  }

  /** 环形日志缓冲：供设置页 oneNat 客户端 TAB 展示最近输出。 */
  pushLog(text) {
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      this.logs.push(line.slice(0, 500))
    }
    if (this.logs.length > 120) this.logs.splice(0, this.logs.length - 120)
  }

  tailLogs(limit = 80) { return this.logs.slice(-limit) }

  async checkUpdate() {
    await this.ready
    const latest = await latestReleaseTag(this.fetcher)
    const current = this.releaseTag ?? ''
    return { installed: !!this.binary, current, latest, updateAvailable: !!this.binary && !!latest && compareVersionTags(latest, current) > 0 }
  }

  /** 升级 = 强制重新安装最新 release；校验通过前旧二进制不动，失败时原进程照常恢复。 */
  upgrade(options = {}) {
    return this.enqueue(async () => {
      if (this.closed) throw new Error('ONENAT 管理器已关闭')
      if (!this.saved.managed && !this.saved.settings) throw new Error('ONENAT 尚未配置，无需升级客户端')
      const wasRunning = !!this.child
      const latest = await latestReleaseTag(this.fetcher)
      if (!options.force && this.binary && latest && compareVersionTags(latest, this.releaseTag ?? '') <= 0) {
        return { ...this.view(), noop: true, message: '已是最新版本 ' + (this.releaseTag || latest) }
      }
      this.stopped = true
      await this.terminate()
      this.phase = 'installing'
      try {
        const installed = await installOnenatClient({ ...this.opts, fetch: this.fetcher, refresh: true, onProgress: progress => { this.installProgress = progress } })
        this.binary = installed.binary
        this.releaseTag = installed.releaseTag
        this.retries = 0
        if (wasRunning) this.launch()
        else this.phase = 'stopped'
      } catch (error) {
        this.fail(error)
        if (wasRunning) this.launch()
        throw error
      }
      return this.view()
    })
  }

  /** 手动下载/安装客户端：仅下载校验、不启动进程（Windows 预装与排障用）。 */
  installClient(options = {}) {
    return this.enqueue(async () => {
      if (this.closed) throw new Error('ONENAT 管理器已关闭')
      if (this.binary && !options.force) {
        return { ...this.view(), noop: true, message: '客户端已安装 ' + (this.releaseTag || '') }
      }
      this.stopped = true
      await this.terminate()
      this.phase = 'installing'
      try {
        const installed = await installOnenatClient({ ...this.opts, fetch: this.fetcher, refresh: options.force === true, onProgress: progress => { this.installProgress = progress } })
        this.binary = installed.binary
        this.releaseTag = installed.releaseTag
        this.retries = 0
        this.phase = 'stopped'
      } catch (error) {
        this.fail(error)
        throw error
      }
      return this.view()
    })
  }

  launch() {
    if (!this.binary) throw new Error('ONENAT 客户端尚未安装')
    this.stopped = false
    this.phase = 'connecting'
    this.lastError = undefined
    this.publicUrl = undefined
    this.origin = undefined
    this.startedAt = Date.now()
    const spawnArgs = ['-log=stdout', '-log-level=INFO', '-config=' + this.configFile, 'managed']
    const child = this.opts.spawnClient
      ? this.opts.spawnClient(this.binary, spawnArgs)
      : spawn(this.binary, spawnArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, cwd: this.opts.dir })
    this.child = child
    const log = chunk => {
      const text = this.sanitize(chunk.toString('utf8').slice(-8_000))
      this.opts.log?.(text)
      this.pushLog(text)
    }
    child.stdout?.on('data', log)
    child.stderr?.on('data', log)
    child.once('error', error => { if (this.child === child) { this.child = undefined; this.fail(error) } })
    child.once('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = undefined
      this.publicUrl = undefined
      this.origin = undefined
      if (this.stopped || this.closed) return
      this.fail(new Error('ONENAT 客户端退出：' + (signal ?? code)))
      this.restarts++
      this.restart = setTimeout(() => { if (!this.stopped && !this.closed) this.launch() }, Math.min(30_000, 1_000 * 2 ** Math.min(this.retries++, 5)))
      this.restart.unref()
    })
  }

  /** 受管流程：oneNat 服务端下发配置（bootstrap），本模块只负责落盘 + 拉起 + 校验。 */
  startManaged(input) {
    return this.enqueue(async () => {
      try {
        if (this.closed) throw new Error('ONENAT 管理器已关闭')
        const hasMappingTarget = Boolean(input.mappingId) || Array.isArray(input.mappings)
        if (!/^[a-zA-Z0-9_-]{16,80}$/.test(input.clientId) || !hasMappingTarget || !input.tunnelId || !input.config || input.config.length > 64 * 1024) throw new Error('ONENAT 受管配置不完整')
        if (!/^server_addr:\s*.+$/m.test(input.config) || !/^(?:auth_token|authtoken):\s*.+$/m.test(input.config)) throw new Error('ONENAT 受管配置缺少控制地址或隧道凭证')
        const prevConfig = await fs.readFile(this.configFile, 'utf8').catch(() => '')
        const runningSameConfig = Boolean(this.child && this.child.exitCode === null && !this.child.killed && prevConfig === input.config)
        this.saved.clientId = input.clientId
        const { config, ...managed } = input
        this.saved.managed = { ...managed, protocol: input.protocol ?? 'https' }
        this.saved.settings = undefined
        if (Array.isArray(input.mappings)) this.remoteMappings = input.mappings
        if (runningSameConfig) {
          // 隧道控制连接仍在且凭证未变：服务端已通过 ConfigSync 热推送新映射，无需重启 onenat-client
          await this.save()
          return this.view()
        }
        this.stopped = true
        await this.terminate()
        await privateWrite(this.configFile, config)
        await this.save()
        await this.install()
        this.launch()
      } catch (error) { this.fail(error) }
      return this.view()
    })
  }

  /** 以服务端返回的权威运行状态更新隧道（绝不自行合成在线 URL）。 */
  updateRemoteState(input) {
    return this.enqueue(async () => {
      if (this.stopped || !this.child) { this.publicUrl = undefined; this.origin = undefined; return this.view() }
      if (input.error) { this.fail(new Error(input.error)); return this.view() }
      if (Array.isArray(input.mappings) && !input.public_url) {
        this.remoteMappings = input.mappings
        if (!input.online) {
          this.phase = 'connecting'
          this.publicUrl = undefined
          this.origin = undefined
          return this.view()
        }
        const firstUrl = input.mappings.map(m => m?.public_url).find(Boolean)
        this.publicUrl = firstUrl ? String(firstUrl).replace(/\/$/, '') : undefined
        this.origin = this.publicUrl && this.publicUrl.startsWith('https://') ? new URL(this.publicUrl).origin : undefined
        this.phase = 'online'
        this.lastError = undefined
        this.retries = 0
        return this.view()
      }
      if (!input.online || !input.public_url) { this.phase = 'connecting'; this.publicUrl = undefined; this.origin = undefined; return this.view() }
      try {
        const url = new URL(input.public_url)
        if (url.username || url.password || url.search || url.hash || !['https:', 'tcp:'].includes(url.protocol)) throw new Error('ONENAT 返回了不安全或无效的公网 URL')
        if (this.view().protocol === 'https' && url.protocol !== 'https:') throw new Error('ONENAT HTTPS 映射未返回 HTTPS origin')
        if (url.protocol === 'https:') {
          const response = await this.fetcher(url.origin + '/', { redirect: 'manual', signal: AbortSignal.timeout(10_000) })
          await response.body?.cancel()
          if (response.status >= 500) throw new Error('公网 HTTPS 入口尚未就绪：HTTP ' + response.status)
          this.origin = url.origin
        } else this.origin = undefined
        this.publicUrl = url.href.replace(/\/$/, '')
        this.phase = 'online'
        this.lastError = undefined
        this.retries = 0
      } catch (error) { this.fail(error) }
      return this.view()
    })
  }

  start() {
    return this.enqueue(async () => {
      try {
        if (!this.saved.managed) throw new Error('ONENAT 尚未获得受管配置')
        if (this.closed) throw new Error('ONENAT 管理器已关闭')
        if (!this.child) { await fs.access(this.configFile); await this.install(); this.launch() }
      } catch (error) { this.fail(error) }
      return this.view()
    })
  }

  stop() {
    return this.enqueue(async () => {
      this.stopped = true
      await this.terminate()
      this.phase = 'stopped'
      this.lastError = undefined
      this.publicUrl = undefined
      this.origin = undefined
      return this.view()
    })
  }

  async close() { this.closed = true; await this.stop() }
}
