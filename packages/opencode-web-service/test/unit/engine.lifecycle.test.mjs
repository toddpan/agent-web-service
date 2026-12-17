// test/unit/engine.lifecycle.test.mjs — OpencodeEngine 生命周期：启动就绪 / 请求超时 / 崩溃记录。
// 全部离线：宿主是 test/fixtures/fake-opencode-serve.mjs（HTTP + SSE 假 opencode serve）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { OpencodeEngine } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-opencode-serve.mjs')

let engines = []

function makeEngine(extra = {}) {
  const engine = new OpencodeEngine({
    opencodeBin: FAKE_BIN,
    cwd: '/tmp',
    log: () => {},
    ...extra,
  })
  engines.push(engine)
  return engine
}

beforeEach(() => { engines = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  delete process.env.FAKE_OPENCODE_SCRIPT
  await new Promise(r => setTimeout(r, 50))
})

test('握手：start + ensureReady 后 /api/health 就绪，请求回路可用', async () => {
  const engine = makeEngine()
  engine.start()
  await engine.ensureReady(5000)
  assert.equal(engine.running, true)
  assert.equal(engine.ready, true)
  // 会话列表作为就绪探针成功（offline fake）
  const list = await engine.listSessions({})
  assert.ok(Array.isArray(list))
  assert.equal(engine.engineVersion, '1.19.6-fake')
})

test('启动轮询：slowinit 场景 /api/health 延迟 200ms 后就绪（不误判超时）', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'slowinit'
  const engine = makeEngine()
  const t0 = Date.now()
  await engine.ensureReady(5000)
  assert.ok(Date.now() - t0 >= 150, `应等过 slowinit 延迟，实际 ${Date.now() - t0}ms`)
  assert.equal(engine.running, true)
})

test('请求超时：不应答的端点按显式 timeoutMs 超时（TIMEOUT），引擎仍存活', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'hang'
  const engine = makeEngine({ requestTimeoutMs: 5000 })
  await engine.ensureReady(5000)
  await assert.rejects(
    () => engine.request('GET', '/api/model', undefined, { timeoutMs: 150 }),
    /engine request timeout/,
  )
  assert.equal(engine.running, true, '超时不杀引擎进程')
})

test('崩溃：子进程退出后 exitInfo 记录 code=1，stop() 取消后续动作', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'crash'
  const engine = makeEngine()
  const exitPromise = new Promise(resolve => engine.once('engine-exit', resolve))
  engine.start()
  const info = await exitPromise
  assert.equal(info.code, 1)
  assert.ok(engine.exitInfo)
  // 停止自动重启（等待期截断在 restart 前后都行：stop() 会取消定时器）
  engine.stop()
  await new Promise(r => setTimeout(r, 150))
  assert.equal(engine.running, false)
})

test('stop 之后不再自动重启（stopping 位生效）', async () => {
  process.env.FAKE_OPENCODE_SCRIPT = 'crash'
  const engine = makeEngine()
  engine.start()
  await new Promise((resolve) => engine.once('engine-exit', resolve))
  engine.stop()
  const before = engine.exitInfo?.at
  await new Promise(r => setTimeout(r, 200))
  // 未到 3s 重启点，且 stopping 后不会再 spawn
  assert.equal(engine.running, false)
  assert.equal(engine.exitInfo?.at, before)
})

test('spawn 失败（CLI 路径不存在）不崩进程：error 事件受控、exitInfo 可查、按需重试同样受控', async () => {
  // 回归钉：engine.mjs 曾缺 child.on('error')，spawn ENOENT 以未处理 'error' 事件打崩整个服务进程。
  const engine = makeEngine({ opencodeBin: '/nonexistent/opencode' })
  engine.start()
  await assert.rejects(() => engine.ensureReady(5000), /spawn failed/)
  assert.equal(engine.running, false)
  assert.equal(engine.exitInfo?.signal, 'spawn-error')
  // 下一次请求的按需重试同样受控（不抛未处理异常、不无限重启）
  await assert.rejects(() => engine.ensureReady(5000), /spawn failed/)
  assert.equal(engine.exitInfo?.signal, 'spawn-error')
  assert.equal(engine.restartTimer, null, 'spawn 失败不安排自动重启')
})

test('口令：每次启动随机生成且注入子进程环境（fake 校验 Basic 头，错误口令 401）', async () => {
  const engine = makeEngine()
  await engine.ensureReady(5000)
  assert.match(engine.password, /^[0-9a-f]{48}$/, '口令为 48 hex（24 字节）')
  // 引擎自身的请求都通过（口令正确）；直接用错误口令打 /api/health 应 401
  const bad = await fetch(`${engine.baseUrl}/api/health`, { headers: { Authorization: 'Basic ' + Buffer.from('opencode:wrong').toString('base64') } })
  assert.equal(bad.status, 401)
})
