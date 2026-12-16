// system-prompt-engine.test.mjs — 引擎级 systemPrompt 单测（契约 3.1 宿主原生生效面）：
//   - createSession 带 systemPrompt → spawn 参数含 --append-system-prompt-file，文件 0600、内容一致；
//   - 空闲时 applySystemPrompt(新文本) → 进程被回收，下一次 prompt 以新提示 --resume 复活；
//   - 回合进行中 applySystemPrompt → 抛错（中文原因），文件不变；
//   - applySystemPrompt('') / clearSystemPrompt → 提示文件删除。
// 真实引擎 + 假 claude 子进程脚本（test/unit/fixtures/fake-claude.mjs），全程不发真实模型回合。
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync, statSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { ClaudeEngine } from '../../server/engine.mjs'
import { SessionSystemPromptStore } from '../../server/shared/system-prompt-store.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const FAKE_CLAUDE = path.join(__dirname, 'fixtures', 'fake-claude.mjs')

/** 建一个可执行的 sh 包装脚本：带 FAKE_CLAUDE_ACTIVE 标记 exec node fake-claude.mjs "$@"（引擎 spawn 的 claudeBin） */
function makeWrapper(dir) {
  const file = path.join(dir, 'fake-claude.sh')
  writeFileSync(file, `#!/bin/sh\nFAKE_CLAUDE_ACTIVE=1 exec "${process.execPath}" "${FAKE_CLAUDE}" "$@"\n`, { mode: 0o755 })
  chmodSync(file, 0o755)
  return file
}

function makeSpyPath(dir, name) {
  return path.join(dir, `${name}.spy.json`)
}

function readSpy(spyFile) {
  return JSON.parse(readFileSync(spyFile, 'utf-8'))
}

function promptFileOf(dataDir, sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return path.join(dataDir, 'system-prompts', `${safe}.txt`)
}

async function makeEngine(dataDir) {
  const store = new SessionSystemPromptStore({ dir: dataDir })
  await store.ensureReady()
  const engine = new ClaudeEngine({
    claudeBin: makeWrapper(dataDir),
    dataDir,
    cwd: dataDir,
    systemPromptStore: store,
    log: () => {},
  })
  return { engine, store }
}

test('createSession 带 systemPrompt：spawn 带 --append-system-prompt-file，文件 0600 且内容一致', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ccwsp-eng1-'))
  const { engine, store } = await makeEngine(dataDir)
  try {
    const spy = makeSpyPath(dataDir, 'spawn1')
    process.env.FAKE_CLAUDE_SPY = spy
    const { session } = await engine.createSession({ workspacePath: dataDir, systemPrompt: 'SP ONE' })
    const argv = readSpy(spy)
    const file = promptFileOf(dataDir, session.sessionId)
    const idx = argv.indexOf('--append-system-prompt-file')
    assert.ok(idx >= 0, `spawn 参数应含 --append-system-prompt-file：${argv.join(' ')}`)
    assert.equal(argv[idx + 1], file, 'spawn 参数应指向 <dataDir>/system-prompts/<id>.txt')
    assert.equal(readFileSync(file, 'utf-8'), 'SP ONE', '提示文件内容应与入参一致')
    const mode = statSync(file).mode & 0o777
    assert.equal(mode, 0o600, `提示文件应为 0600 权限，实际 ${mode.toString(8)}`)
    assert.equal(engine.sessions.get(session.sessionId).appliedSystemPrompt, 'SP ONE')
    assert.equal(store.peek(session.sessionId), null, '引擎不替 store 落盘（期望状态由共享模块持有）')
  } finally {
    delete process.env.FAKE_CLAUDE_SPY
    engine.stop()
  }
})

test('空闲时 applySystemPrompt(新文本)：进程回收 + 文件更新 + 下一次 prompt 以新提示 --resume 复活', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ccwsp-eng2-'))
  const { engine, store } = await makeEngine(dataDir)
  try {
    const spy = makeSpyPath(dataDir, 'spawn2')
    process.env.FAKE_CLAUDE_SPY = spy
    const { session } = await engine.createSession({ workspacePath: dataDir, systemPrompt: 'OLD' })
    const id = session.sessionId
    engine.touchIndex(id, { claudeId: 'fake-claude-warm' }) // 预置真实 id，保证复活走 --resume
    await store.set(id, 'NEW') // 共享模块先落期望状态
    await engine.applySystemPrompt(id, 'NEW')
    assert.ok(!engine.sessions.has(id), '空闲进程应被回收（下次 prompt 复活）')
    assert.equal(readFileSync(promptFileOf(dataDir, id), 'utf-8'), 'NEW', '提示文件应更新为新文本')
    await engine.sendActive(id, 'again')
    const argv = readSpy(spy)
    const idx = argv.indexOf('--append-system-prompt-file')
    assert.ok(idx >= 0, '复活进程应再次携带 --append-system-prompt-file')
    assert.ok(argv.includes('--resume'), '复活进程应以 --resume 续接历史')
    assert.equal(readFileSync(argv[idx + 1], 'utf-8'), 'NEW', '复活进程应使用新提示文件')
    assert.equal(engine.sessions.get(id).appliedSystemPrompt, 'NEW')
  } finally {
    delete process.env.FAKE_CLAUDE_SPY
    engine.stop()
  }
})

test('回合进行中 applySystemPrompt：抛错（中文原因）且文件不变；空闲后可再次应用', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ccwsp-eng3-'))
  const { engine, store } = await makeEngine(dataDir)
  try {
    const { session } = await engine.createSession({ workspacePath: dataDir, systemPrompt: 'BASE' })
    const id = session.sessionId
    const live = engine.sessions.get(id)
    live.turnActive = true // 模拟回合进行中（假 CLI 回包太快，直接置位确定性强）
    await assert.rejects(
      () => engine.applySystemPrompt(id, 'NEXT'),
      (e) => /当前回合进行中/.test(e.message),
      '回合进行中 apply 应抛中文原因错误',
    )
    assert.equal(readFileSync(promptFileOf(dataDir, id), 'utf-8'), 'BASE', '抛错时提示文件不得变化')
    live.turnActive = false
    await store.set(id, 'NEXT')
    await engine.applySystemPrompt(id, 'NEXT')
    assert.ok(!engine.sessions.has(id), '空闲后应用新提示应回收进程')
  } finally {
    engine.stop()
  }
})

test("applySystemPrompt('') 清除提示文件；clearSystemPrompt 兜底清理（幂等）", async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ccwsp-eng4-'))
  const { engine } = await makeEngine(dataDir)
  try {
    const { session } = await engine.createSession({ workspacePath: dataDir, systemPrompt: 'TMP' })
    const id = session.sessionId
    const file = promptFileOf(dataDir, id)
    assert.ok(existsSync(file), '初始应存在提示文件')
    await engine.applySystemPrompt(id, '')
    assert.ok(!existsSync(file), "applySystemPrompt('') 应删除提示文件")
    // 再走一遍「写文件 → clearSystemPrompt」验证 onDelete 兜底
    engine.writeSystemPromptFile(id, 'X')
    assert.ok(existsSync(file))
    engine.clearSystemPrompt(id)
    assert.ok(!existsSync(file), 'clearSystemPrompt 应删除提示文件')
    engine.clearSystemPrompt(id) // 幂等
    assert.ok(!existsSync(file))
  } finally {
    engine.stop()
  }
})

test('同文本重复 apply 不回收进程；supportsSystemPrompt 能力位为 true', async () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'ccwsp-eng5-'))
  const { engine } = await makeEngine(dataDir)
  try {
    assert.equal(engine.supportsSystemPrompt, true)
    const { session } = await engine.createSession({ workspacePath: dataDir, systemPrompt: 'SAME' })
    const id = session.sessionId
    await engine.applySystemPrompt(id, 'SAME')
    assert.ok(engine.sessions.get(id)?.alive, '同文本重复 apply 不应回收进程')
  } finally {
    engine.stop()
  }
})
