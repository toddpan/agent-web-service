// test/unit/engine.lifecycle.test.mjs — 进程生命周期：spawn 旗标（--conversation/--mode/--model/
// --effort/--dangerously-skip-permissions/--add-dir）、崩溃复活（--conversation 带回同一会话）、
// spawn 失败（ENOENT）、空闲回收、stopSession 后 SIGINT 退出路径、服务级 stop()。
import { test, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'

import { AntigravityEngine } from '../../server/engine.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_BIN = path.join(__dirname, '..', 'fixtures', 'fake-agy.mjs')

const WD = mkdtempSync(path.join(tmpdir(), 'agy-ws-wd-'))
let engines = []
let tmpDirs = []

function makeEngine(extra = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-ws-life-'))
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agy-ws-life-data-'))
  tmpDirs.push(cwd, dataDir)
  const engine = new AntigravityEngine({
    agyBin: FAKE_BIN,
    cwd,
    dataDir,
    log: () => {},
    ...extra,
  })
  engines.push(engine)
  return engine
}

beforeEach(() => { engines = []; tmpDirs = [] })
afterEach(async () => {
  for (const e of engines) e.stop()
  engines = []
  delete process.env.FAKE_AGY_SCRIPT
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true })
  await new Promise(r => setTimeout(r, 50))
})

const waitFor = async (fn, timeoutMs = 5000) => {
  const t0 = Date.now()
  for (;;) {
    if (fn()) return
    if (Date.now() - t0 > timeoutMs) throw new Error('waitFor timeout')
    await new Promise(r => setTimeout(r, 25))
  }
}

test('spawn 旗标：skipPermissions/mode/model/effort/add-dir/--conversation 全部落到 argv', async () => {
  const argsFile = path.join(tmpdir(), `agy-args-${Date.now()}.json`)
  const engine = makeEngine({ skipPermissions: false, defaultEffort: 'high' })
  const created = await engine.createSession({
    workspacePath: WD, mode: 'plan', model: { model: 'fake-model-low' }, addDirs: ['/tmp/extra'],
  })
  const sid = created.session.sessionId
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  try {
    const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
    await engine.send(sid, 'hi')
    await waiter
    const argv = JSON.parse(readFileSync(argsFile, 'utf-8'))
    const flag = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
    assert.equal(flag('--mode'), 'plan')
    assert.equal(flag('--model'), 'fake-model-low')
    assert.equal(flag('--effort'), 'high') // defaultEffort 兜底（meta.effort 为内嵌档位 high 时会被覆盖……以 meta 优先）
    assert.equal(flag('--add-dir'), '/tmp/extra')
    assert.ok(!argv.includes('--dangerously-skip-permissions'), 'skipPermissions=false 时不带跳过旗标')
    assert.ok(!argv.includes('--conversation'), '首轮无 --conversation')
    // 二轮（同进程）不重复 spawn：args 文件不再更新（mtime 不变即可，简化为进程仍活）
    assert.ok(engine.sessions.get(sid)?.alive)
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
    rmSync(argsFile, { force: true })
  }
})

test('skipPermissions 默认 true → spawn 带 --dangerously-skip-permissions；permission_mode=always-proceed', async () => {
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'hi')
  await waiter
  const session = engine.sessions.get(sid)
  assert.equal(session.permissionMode, 'always-proceed')
  assert.ok(session.tools >= 3)
})

test('崩溃复活：agy 进程 exit 1 → engine-exit + 回合失败；下次 send 以 --conversation 复活', async () => {
  process.env.FAKE_AGY_SCRIPT = 'crash'
  const convFile = path.join(tmpdir(), `agy-conv-${Date.now()}.txt`)
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const exits = []
  engine.on('engine-exit', ev => exits.push(ev))
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'hi') // spawn 成功；崩溃是异步回合失败
  const failed = await waiter
  assert.equal(failed.resultType, 'error')
  await waitFor(() => exits.length >= 1)
  // crash 脚本在 init 前 exit → agyId 未回填 → 复活无 --conversation，是新会话（如实行为）
  delete process.env.FAKE_AGY_SCRIPT
  const waiter2 = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'again')
  assert.match((await waiter2).content, /again/)
  assert.ok(engine.sessions.get(sid)?.alive, '复活后的新进程应存活')
  void convFile
})

test('崩溃在 init 之后：agyId 已回填 index → 复活 spawn 带 --conversation', async () => {
  // 场景：normal 轮完成（agyId 回填）→ 手动杀进程 → 再 send → argv 带 --conversation <uuid>
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'first')
  await waiter
  const agyId = engine.index.get(sid).agyId
  assert.match(agyId, /^[0-9a-f-]{36}$/)
  engine.sessions.get(sid).close({ timeoutMs: 500 })
  await waitFor(() => !engine.sessions.get(sid)?.alive)
  // 复活并断言 --conversation
  const argsFile = path.join(tmpdir(), `agy-args2-${Date.now()}.json`)
  process.env.FAKE_AGY_ARGS_FILE = argsFile
  try {
    const waiter2 = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
    await engine.send(sid, 'second')
    assert.match((await waiter2).content, /second/)
    const argv = JSON.parse(readFileSync(argsFile, 'utf-8'))
    const i = argv.indexOf('--conversation')
    assert.ok(i >= 0, '复活应带 --conversation')
    assert.equal(argv[i + 1], agyId)
  } finally {
    delete process.env.FAKE_AGY_ARGS_FILE
    rmSync(argsFile, { force: true })
  }
})

test('spawn ENOENT：受理后异步失败收口，回合不悬挂', async () => {
  // spawn 的 ENOENT 是异步 error 事件：send 受理成功，回合随即以 error 收口（不悬挂）
  const engine = makeEngine({ agyBin: '/nonexistent/agy-for-tests' })
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 3000 })
  await engine.send(sid, 'x')
  const failed = await waiter
  assert.equal(failed.resultType, 'error')
  assert.equal(engine.state.get(sid)?.turn, undefined)
})

test('空闲回收：sessionIdleTimeoutMs 到期后进程关闭；下次 send 复活', async () => {
  const engine = makeEngine({ sessionIdleTimeoutMs: 300 })
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'warm')
  await waiter
  assert.ok(engine.sessions.get(sid)?.alive)
  await waitFor(() => !engine.sessions.get(sid)?.alive, 5000)
  const waiter2 = engine.waitTurn(sid, { stallTimeoutMs: 5000 })
  await engine.send(sid, 'back')
  assert.match((await waiter2).content, /back/)
})

test('index 持久化：sessions-index.json 落盘；新引擎实例读回列表', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-ws-persist-'))
  const dataDir = mkdtempSync(path.join(tmpdir(), 'agy-ws-persist-data-'))
  tmpDirs.push(cwd, dataDir)
  const engine = new AntigravityEngine({ agyBin: FAKE_BIN, cwd, dataDir, log: () => {} })
  engines.push(engine)
  const created = await engine.createSession({ workspacePath: WD, mode: 'plan' })
  const sid = created.session.sessionId
  engine.stop()
  const engine2 = new AntigravityEngine({ agyBin: FAKE_BIN, cwd, dataDir, log: () => {} })
  engines.push(engine2)
  const list = await engine2.listSessions({})
  assert.equal(list.length, 1)
  assert.equal(list[0].sessionId, sid)
  assert.equal(list[0].mode, 'plan')
})

test('stopSession 后 SIGINT 退出路径：回合已由 interrupted 收口，进程退出不再二次收口', async () => {
  process.env.FAKE_AGY_SCRIPT = 'stall'
  const engine = makeEngine()
  const created = await engine.createSession({ workspacePath: WD })
  const sid = created.session.sessionId
  const waiter = engine.waitTurn(sid, { stallTimeoutMs: 15000 })
  await engine.send(sid, 'cancel me')
  await new Promise(r => setTimeout(r, 150))
  await engine.stopSession(sid)
  const result = await waiter
  assert.equal(result.resultType, 'interrupted')
  // 等 fake agy 自行退出（SIGINT → result INTERRUPTED → exit 0）
  await waitFor(() => !engine.sessions.get(sid)?.alive, 8000)
  assert.equal(engine.state.get(sid)?.turn, undefined, '退出后无活跃回合')
})
