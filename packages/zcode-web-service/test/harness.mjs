// harness.mjs — 契约测试夹具（契约 4.3）
//
// startHarness({ dataDir, cfg: overrides = {}, deps = {} } = {}) →
//   { base, port, prefix, cfg, dataDir, engine, keyStore, app, adminHeaders(), call(), sse(), close() }
//
// 默认：临时数据目录、随机端口（port 0）、allowRemote=false、真实 CLI 路径指向不存在的文件
// （绝不误启真实 ZCode）、注入 FakeEngine 与 FakeOnenatRelay、技能根指向临时目录。
// call/sse 均带默认 10s 超时，任何检查都不会永久挂起。
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { createApp, DEFAULT_CONFIG, DEFAULT_RUNTIME_PREFS } from '../server/app.mjs'
import { FakeEngine } from './fake-engine.mjs'
import { FakeOnenatRelay } from './fake-onenat.mjs'

const CALL_TIMEOUT_MS = 10_000

export async function startHarness({ dataDir, cfg: overrides = {}, deps = {} } = {}) {
  dataDir = dataDir || await mkdtemp(path.join(tmpdir(), 'zcode-ws-contract-'))
  await mkdir(path.join(dataDir, 'skills'), { recursive: true })
  // 数据面鉴权默认关闭（对齐 dsh 缺省：无 Key 时不强制）；
  // 需要 401/鉴权用例的 suite 自行经 PUT /api-keys/auth 开启。
  await writeFile(path.join(dataDir, 'api-keys.json'), JSON.stringify({ authEnabled: false, keys: [] }), 'utf-8')

  const cfg = {
    ...DEFAULT_CONFIG,
    runtimePreferences: { ...DEFAULT_RUNTIME_PREFS },
    dataDir,
    port: 0,
    bind: '127.0.0.1',
    allowRemote: false,
    // 真实 CLI 路径替换为不存在的文件：确保任何 --version 探测/引擎拉起都必然失败且无副作用
    zcodeCli: '/nonexistent/zcode-cli-for-contract-tests',
    // 测试收敛体积上限：413 用例可在毫秒级触发
    maxUploadBytes: 64 * 1024,
    // APP 任务索引整体关闭（避免测试写 backups/扫描真实应用）
    appTaskIndex: false,
    // 技能根指向临时目录：skills CRUD 绝不触碰用户真实技能目录
    customSkillDirs: [path.join(dataDir, 'skills')],
    apiKeys: [],
    ...overrides,
  }

  const engine = deps.engine || new FakeEngine({ cwd: dataDir, log: () => {} })
  const keyStore = deps.keyStore || null

  const portRef = { port: 0 }
  const relay = deps.onenatRelay || new FakeOnenatRelay({ defaultServerUrl: cfg.defaultOnenatUrl, getMainPort: () => portRef.port })

  const app = await createApp({
    cfg,
    dataDir,
    engine,
    ...(keyStore ? { keyStore } : {}),
    log: () => {},
    deps: { onenatRelay: relay, onenatFactory: () => relay },
  })
  const { port } = await app.listen({ port: 0, bind: '127.0.0.1' })
  portRef.port = port
  const prefix = app.prefix
  const base = `http://127.0.0.1:${port}${prefix}`

  // ---------- HTTP 辅助 ----------

  // 管理面路由（rejectAdmin 同一闸：/api-keys*、/model-config*、/onenat-relay*、/onenat*、
  // /workbuddy*）：夹具自动附带管理令牌（含回环，token 取自 keyStore.ensureAdminToken()）。
  // 显式 headers 优先于自动附带；adminAuth:false 可关闭自动附带（用于 401/限流负路径用例）。
  const ADMIN_ROUTE_RE = /^\/(api-keys|model-config|onenat-relay|onenat|workbuddy)(\/|$|\?)/
  function adminHeaders() {
    let token = ''
    try { token = app.keyStore?.ensureAdminToken?.() || '' } catch { /* 令牌不可用则不带 */ }
    return token ? { 'x-admin-token': token } : {}
  }

  async function call(method, reqPath, { body, headers = {}, raw, signal, adminAuth } = {}) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error(`call timeout after ${CALL_TIMEOUT_MS}ms: ${method} ${reqPath}`)), CALL_TIMEOUT_MS)
    if (signal) signal.addEventListener('abort', () => ac.abort(signal.reason), { once: true })
    try {
      const url = reqPath.startsWith('http') ? reqPath : base + reqPath
      const routePath = reqPath.startsWith('http') ? new URL(reqPath).pathname : reqPath.split('?')[0]
      const autoAdmin = adminAuth !== false && !reqPath.startsWith('http') && ADMIN_ROUTE_RE.test(routePath)
      const fetchOpts = { method, headers: { ...(autoAdmin ? adminHeaders() : {}), ...headers }, signal: ac.signal }
      const upper = method.toUpperCase()
      if (!['GET', 'HEAD'].includes(upper)) {
        if (raw !== undefined) {
          fetchOpts.body = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))
        } else if (body !== undefined) {
          fetchOpts.body = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
          if (!fetchOpts.headers['content-type']) fetchOpts.headers['content-type'] = 'application/json'
        }
      }
      const res = await fetch(url, fetchOpts)
      const headerMap = {}
      for (const [k, v] of res.headers.entries()) headerMap[k.toLowerCase()] = v
      const text = await res.text()
      let json
      const ctype = headerMap['content-type'] || ''
      if (ctype.includes('json')) { try { json = JSON.parse(text) } catch { /* 保留 text */ } }
      return { status: res.status, headers: headerMap, json, text, buffer: Buffer.from(text) }
    } finally {
      clearTimeout(timer)
    }
  }

  /** 解析一个 SSE 块（'\n\n' 分隔）为 { event, data, raw }；无 event: 名的 data: 帧归一为 'data'/'[DONE]' */
  function parseSseBlock(block) {
    const lines = block.split('\n')
    let name = null
    const dataLines = []
    let hasContent = false
    for (const line of lines) {
      if (line.startsWith(':')) continue // 注释帧心跳
      if (line.startsWith('event:')) { name = line.slice(6).trim(); hasContent = true }
      else if (line.startsWith('data:')) { dataLines.push(line.slice(5).replace(/^ /, '')); hasContent = true }
    }
    if (!hasContent) return null
    const dataText = dataLines.join('\n')
    let data = dataText
    if (!name) name = dataText === '[DONE]' ? '[DONE]' : 'data'
    if (name !== '[DONE]') { try { data = JSON.parse(dataText) } catch { /* 保持字符串 */ } }
    return { event: name, data, raw: block }
  }

  /**
   * 收集 SSE 帧直至：流关闭 / until(ev) 为 true / 达到 maxEvents / 超时（默认 10s）。
   * 返回 [{ event, data, raw }]。
   */
  async function sse(reqPath, { method = 'GET', body, headers = {}, until, maxEvents = 200, timeoutMs = CALL_TIMEOUT_MS } = {}) {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(new Error(`sse timeout after ${timeoutMs}ms: ${method} ${reqPath}`)), timeoutMs)
    const events = []
    try {
      const url = reqPath.startsWith('http') ? reqPath : base + reqPath
      const fetchOpts = { method, headers: { accept: 'text/event-stream', ...headers }, signal: ac.signal }
      if (body !== undefined) {
        fetchOpts.body = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
        if (!fetchOpts.headers['content-type']) fetchOpts.headers['content-type'] = 'application/json'
      }
      const res = await fetch(url, fetchOpts)
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      let finished = false
      const stop = () => { if (!finished) { finished = true; try { ac.abort() } catch { /* already */ } } }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        for (;;) {
          const idx = buf.indexOf('\n\n')
          if (idx < 0) break
          const block = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          const ev = parseSseBlock(block)
          if (!ev) continue
          events.push(ev)
          if (until && until(ev)) { stop(); break }
          if (events.length >= maxEvents) { stop(); break }
        }
        if (finished) break
      }
      return events
    } catch (e) {
      if (!finished && events.length === 0) throw e
      return events
    } finally {
      clearTimeout(timer)
    }
  }

  /** 管理面请求头：回环下兄弟插件免管理令牌，恒为空对象 */
  function adminHeaders() {
    let token = ''
    try { token = app.keyStore?.ensureAdminToken?.() || '' } catch { /* 令牌不可用则不带 */ }
    return token ? { 'x-admin-token': token } : {}
  }

  async function close() {
    try { await app.close() } catch { /* 尽力而为 */ }
  }

  return { base, port, prefix, cfg, dataDir, engine, keyStore: app.keyStore, app, adminHeaders, call, sse, close }
}
