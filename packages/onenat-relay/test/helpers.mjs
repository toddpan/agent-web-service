// helpers.mjs — onenat-relay 测试夹具：keys 适配器桩、假子进程、双路由器测试服务器、
// 假 oneNat 服务端与假 GitHub release 下载源（全部起在回环随机端口，离线可跑）。
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { onenatReleaseAsset } from '../src/tunnel.mjs'

/** 与各插件 server/http.mjs 的 sendJson 同形（补 timestamp、置 Content-Type/Length）。 */
export function sendJson(res, statusCode, payload) {
  if (res.headersSent) return
  payload.timestamp = Date.now()
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(JSON.stringify(payload)))
  res.end(JSON.stringify(payload))
}

export async function tempDir(prefix = 'onenat-relay-test-') {
  return mkdtemp(path.join(tmpdir(), prefix))
}

/** keys 适配器桩：与 README 1.1 节语义一致的最小实现（内存版，sealSecret 走前缀加密）。 */
export class FakeKeys {
  constructor() {
    this.ready = false
    this.authEnabled = false
    this.keys = new Map()
    this.nextId = 1
    this.revokedIds = []
    this.revokeCalls = []
  }

  async ensureReady() { this.ready = true }

  async sealSecret(plain) { return 'sealed:' + Buffer.from(plain).toString('base64') }

  async openSecret(sealed) {
    if (typeof sealed === 'string' && sealed.startsWith('sealed:')) {
      return Buffer.from(sealed.slice(7), 'base64').toString('utf8')
    }
    return ''
  }

  async ensureManagedApiKey() {
    for (const key of this.keys.values()) {
      if (key.source === 'managed' && key.status === 'active' && !key.expiresAt) {
        this.authEnabled = true
        return { id: key.id, plaintext: key.plaintext }
      }
    }
    return this.createKey()
  }

  async revokeManagedKey(id) {
    this.revokeCalls.push(id)
    const key = this.keys.get(id)
    if (key) {
      key.status = 'revoked'
      this.revokedIds.push(id)
    }
  }

  createKey() {
    const id = 'key-' + this.nextId++
    const plaintext = 'zk-' + id.padEnd(24, 'x') + '-' + Math.random().toString(36).slice(2, 8)
    this.keys.set(id, { id, source: 'managed', custom: false, status: 'active', expiresAt: undefined, plaintext })
    this.authEnabled = true
    return { id, plaintext }
  }

  verifyDataToken(token) {
    for (const key of this.keys.values()) {
      if (key.plaintext === token && key.status === 'active') return { ok: true, keyId: key.id }
    }
    return { ok: false }
  }
}

/** 假客户端子进程（与 dsh 测试同形：stdout/stderr 为可写 Duplex 流）。 */
export function fakeSpawnChild() {
  const child = new EventEmitter()
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.exitCode = null
  child.killed = false
  child.kill = function (signal) {
    this.killed = true
    this.exitCode = 0
    queueMicrotask(() => this.emit('exit', 0, signal))
    return true
  }
  return child
}

/** 预置已安装的假客户端（installed.json 携带正确 SHA256，tunnel.load 视为已安装）。 */
export async function preinstallFakeClient(onenatDir, releaseTag = 'r2026.12.13') {
  const asset = onenatReleaseAsset('linux', 'x64')
  const payload = Buffer.from('#!/bin/sh\nexit 0\n')
  const sha = createHash('sha256').update(payload).digest('hex')
  await mkdir(onenatDir, { recursive: true, mode: 0o700 })
  await writeFile(path.join(onenatDir, asset), payload, { mode: 0o700 })
  await writeFile(path.join(onenatDir, 'installed.json'), JSON.stringify({ asset, releaseTag, sha256: sha }))
  return { asset, payload, sha }
}

/** 在回环随机端口起服务器。 */
export function listen(server) {
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

export function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', c => {
      total += c.length
      if (total > maxBytes) { req.destroy(); reject(new Error('too large')); return }
      chunks.push(c)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(e) }
    })
    req.on('error', reject)
  })
}

/**
 * 测试路由器：add/get/post 与兄弟插件 server/http.mjs 同形。
 * startRouterServer 按 mode 决定 POST 体语义：
 *   - 'dsh'：尊重 deferBody 选项（deferBody 路由的 body=null，由 handler 自行读取）；
 *   - 'sibling'：恒预读 JSON 体（忽略 deferBody，未知选项被忽略）。
 */
export class TestRouter {
  constructor() { this.routes = [] }

  add(method, pathPattern, handler, options = {}) {
    const paramNames = []
    const regexStr = pathPattern
      .replace(/:([a-zA-Z0-9_]+)/g, (_, name) => { paramNames.push(name); return '([^/]+)' })
      .replace(/\//g, '\\/')
    this.routes.push({ method: method.toUpperCase(), pattern: new RegExp('^' + regexStr + '$'), paramNames, handler, options })
  }

  get(p, h, o) { this.add('GET', p, h, o) }
  post(p, h, o) { this.add('POST', p, h, o) }
  put(p, h, o) { this.add('PUT', p, h, o) }
  patch(p, h, o) { this.add('PATCH', p, h, o) }
  delete(p, h, o) { this.add('DELETE', p, h, o) }
}

/**
 * 稳健的临时目录清理：relay/tunnel 的关闭路径可能还有一次状态落盘与 rm 走树竞争
 * （递归 rm 先 unlink 后 rmdir，期间目录被再写入 → ENOTEMPTY），小步重试即可收敛。
 */
export async function rmTemp(dir) {
  for (let i = 0; i < 6; i++) {
    try {
      await rm(dir, { recursive: true, force: true })
      return
    } catch (e) {
      if (e?.code !== 'ENOTEMPTY' && e?.code !== 'ENOENT') throw e
      await new Promise(r => setTimeout(r, 50))
    }
  }
}

export async function startRouterServer(router, { mode = 'dsh', basePath = '/api/v1' } = {}) {
  const server = createServer(async (req, res) => {
    // 与真实路由器一致的 CORS 头（local-token 的 removeHeader 才有可观察对象）
    res.setHeader('Access-Control-Allow-Origin', req.headers['origin'] || '*')
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-API-Key, X-Admin-Token, Accept')
    const parsed = new URL(req.url, 'http://127.0.0.1')
    let targetPath = parsed.pathname
    if (basePath && targetPath.startsWith(basePath)) {
      targetPath = targetPath.slice(basePath.length)
      if (!targetPath.startsWith('/')) targetPath = '/' + targetPath
    }
    const method = (req.method || 'GET').toUpperCase()
    const route = router.routes.find(r => r.method === method && r.pattern.test(targetPath))
    if (!route) {
      sendJson(res, 404, { ok: false, error: 'Endpoint not found', code: 'NOT_FOUND' })
      return
    }
    const match = targetPath.match(route.pattern)
    const params = {}
    route.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(match[i + 1] || '') })
    const query = {}
    for (const [k, v] of parsed.searchParams.entries()) query[k] = v
    let body = null
    if (['POST', 'PUT', 'PATCH'].includes(method)) {
      const defer = mode === 'dsh' && route.options.deferBody
      if (!defer) body = await readRequestBody(req).catch(() => null)
    }
    try {
      await route.handler(req, res, params, query, body)
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err?.message || 'Internal Server Error', code: 'INTERNAL_ERROR' })
    }
  })
  const port = await listen(server)
  return {
    server,
    port,
    base: `http://127.0.0.1:${port}${basePath}`,
    // close 时先掐断 keep-alive 连接（fetch 全局连接池会让 close 长时间等待 → teardown 挂起）
    close: () => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve) }),
  }
}

/** 假 GitHub release 下载源（latest/checksums.txt/资产），全部走注入 fetch。 */
export function fakeReleaseTransport({ bytes = Buffer.from('verified ONENAT fixture binary'), assetName = onenatReleaseAsset('linux', 'x64'), tag = 'r2026.11.06', checksums, corrupt = false, blocked = false } = {}) {
  const requests = []
  // checksums.txt 声明的是「正版」摘要；corrupt 只改变资产内容（模拟中间链路损坏数据）
  const sha = checksums ?? createHash('sha256').update(bytes).digest('hex')
  return {
    requests,
    fetch: async input => {
      const url = String(input)
      requests.push(url)
      if (blocked) throw new Error('network unavailable')
      if (url.endsWith('/releases/latest')) {
        return new Response(JSON.stringify({ tag_name: tag }), { headers: { 'content-type': 'application/json' } })
      }
      if (url.endsWith('/checksums.txt')) {
        return new Response(`${sha}  ${assetName}\n`, { headers: { 'content-length': String(`${sha}  ${assetName}\n`.length) } })
      }
      if (url.endsWith('/' + assetName)) {
        return new Response(corrupt ? 'tampered' : bytes, { headers: { 'content-length': String((corrupt ? 'tampered' : bytes).length) } })
      }
      if (url === 'https://dsh-fixture.nat.example/') {
        return new Response('authenticated endpoint', { status: 401 })
      }
      throw new Error('unexpected request ' + url)
    },
  }
}

/** 等待条件成立（deadline 毫秒），超时抛错。 */
export async function waitFor(fn, { deadline = 8000, step = 150, message = 'condition not met' } = {}) {
  const until = Date.now() + deadline
  let value = await fn()
  while (!value && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, step))
    value = await fn()
  }
  if (!value) throw new Error(message)
  return value
}
