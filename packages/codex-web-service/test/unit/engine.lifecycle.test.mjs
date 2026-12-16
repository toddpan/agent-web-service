// test/unit/engine.lifecycle.test.mjs — CodexEngine 生命周期：握手 / 请求超时 / 崩溃重启。
// 全部离线：宿主是 test/fixtures/fake-codex-app-server.mjs（stdio 逐行 JSON-RPC 假进程）。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { CodexEngine } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-codex-app-server.mjs')

let engines = []

function makeEngine(extra = {}) {
  const engine = new CodexEngine({
    codexBin: FAKE_BIN,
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
  await new Promise(r => setTimeout(r, 50))
})

test('握手：start + ensureReady 后 initialize 完成，请求回路可用', async () => {
  const engine = makeEngine()
  engine.start()
  await engine.ensureReady(5000)
  assert.equal(engine.running, true)
  assert.equal(engine.handshakeDone, true)
  // thread/list 已作为就绪探针成功（offline fake）
  const list = await engine.listSessions({})
  assert.ok(Array.isArray(list))
})

test('请求超时：不应答的方法按 requestTimeoutMs 超时（TIMEOUT），引擎仍存活', async () => {
  // 第一步：慢握手引擎确认 handshakeDone 在延迟后落定
  process.env.FAKE_CODEX_SCRIPT = 'slowinit'
  const slow = makeEngine({ requestTimeoutMs: 60 })
  slow.start()
  await new Promise(r => setTimeout(r, 400))
  assert.equal(slow.handshakeDone, true)
  // 第二步：hang 引擎——thread/list 永不应答 → 显式 timeoutMs 超时收口
  process.env.FAKE_CODEX_SCRIPT = 'hang'
  const hung = makeEngine({ requestTimeoutMs: 120 })
  await assert.rejects(
    () => hung.request('thread/list', {}, { timeoutMs: 150 }),
    /engine request timeout/,
  )
  assert.equal(hung.running, true, '超时不杀引擎进程')
  delete process.env.FAKE_CODEX_SCRIPT
})

test('崩溃重启：子进程退出后 exitInfo 记录并自动重启（约 3s）', async () => {
  process.env.FAKE_CODEX_SCRIPT = 'crash'
  try {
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
  } finally {
    delete process.env.FAKE_CODEX_SCRIPT
  }
})

test('stop 之后不再自动重启（stopping 位生效）', async () => {
  process.env.FAKE_CODEX_SCRIPT = 'crash'
  try {
    const engine = makeEngine()
    engine.start()
    await new Promise((resolve) => engine.once('engine-exit', resolve))
    engine.stop()
    const before = engine.exitInfo?.at
    await new Promise(r => setTimeout(r, 200))
    // 未到 3s 重启点，且 stopping 后不会再 spawn
    assert.equal(engine.running, false)
    assert.equal(engine.exitInfo?.at, before)
  } finally {
    delete process.env.FAKE_CODEX_SCRIPT
  }
})

test('spawn 失败（CLI 路径不存在）不崩进程：error 事件受控、exitInfo 可查、按需重试同样受控', async () => {
  // 回归钉：engine.mjs 曾缺 child.on('error')，spawn ENOENT 以未处理 'error' 事件打崩整个服务进程。
  const engine = makeEngine({ codexBin: '/nonexistent/codex' })
  engine.start()
  await assert.rejects(() => engine.ensureReady(5000), /spawn failed/)
  assert.equal(engine.running, false)
  assert.equal(engine.exitInfo?.signal, 'spawn-error')
  // 下一次请求的按需重试同样受控（不抛未处理异常、不无限重启）
  await assert.rejects(() => engine.ensureReady(5000), /spawn failed/)
  assert.equal(engine.exitInfo?.signal, 'spawn-error')
  assert.equal(engine.restartTimer, null, 'spawn 失败不安排自动重启')
})
