// scripts.test.mjs — 开发脚本对当前仓库运行应退出码 0：
//   check-sync（漂移校验）、contract-all（两个已导入插件各 113 项）、test-all（全仓 node --test）。
// codex-web-service 处于占位包状态时按「跳过」处理（由各脚本自己保证）。
// test-all 用例带递归防护：本文件被 test-all 以 AGENT_WS_TEST_ALL=1 再跑时不执行自身，避免无限递归。
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const script = (name) => path.join(ROOT, 'scripts', name)

function runScript(name, args = [], timeoutMs = 600000) {
  return spawnSync(process.execPath, [script(name), ...args], {
    encoding: 'utf8',
    cwd: ROOT,
    timeout: timeoutMs,
    maxBuffer: 256 * 1024 * 1024,
  })
}

test('check-sync：共享模块与契约快照全部一致 → 退出码 0', () => {
  const r = runScript('check-sync.mjs')
  assert.equal(r.status, 0, `应无漂移：\n${r.stdout}\n${r.stderr}`)
  assert.ok((r.stdout + r.stderr).includes('校验通过'))
})

test('contract-all：已导入插件契约全过 → 退出码 0 且每包 pass=113 fail=0', () => {
  const r = runScript('contract-all.mjs')
  assert.equal(r.status, 0, `契约应全过：\n${r.stdout.slice(-4000)}\n${r.stderr.slice(-2000)}`)
  // 每个已导入的 CLI 型插件都应出现 113/113（codex 占位包不参与）
  for (const name of ['zcode-web-service', 'claude-code-web-service']) {
    const line = r.stdout.split('\n').find(l => l.includes(`${name}：总计: pass=`))
    assert.ok(line, `汇总应有 ${name} 行`)
    assert.ok(/pass=113 fail=0/.test(line), `${name} 应 113/113（got：${line}）`)
  }
})

test('test-all：根 + 各 workspace 包 node --test 全绿 → 退出码 0', { skip: process.env.AGENT_WS_TEST_ALL ? '已处于 test-all 子进程中，跳过自身避免递归' : false }, () => {
  const r = runScript('test-all.mjs')
  assert.equal(r.status, 0, `应全绿：\n${r.stdout.slice(-4000)}\n${r.stderr.slice(-2000)}`)
  // codex 占位包应按跳过处理
  assert.ok(r.stdout.includes('codex-web-service：跳过'), 'codex 占位包应被跳过而非失败')
  // 合计行存在且无失败
  const total = r.stdout.split('\n').find(l => l.includes('合计'))
  assert.ok(total && /fail=0/.test(total), `合计应 fail=0（got：${total}）`)
})
