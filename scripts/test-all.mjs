#!/usr/bin/env node
// test-all.mjs — 依次在根目录与每个实际存在的 workspace 包目录里跑 node --test
//
// 规则：
//   - cwd 切到该目录执行 `node --test <该目录 test/ 下显式列出的 *.test.mjs>`；
//     显式文件参数在 Node 18–24 上行为一致（目录参数在 Node 22+ 不被接受，
//     而 Node ≥20 的无参自动发现会从 cwd 递归把 packages/ 里的测试也捞进来，故不采用）；
//   - 解析输出的「ℹ tests/pass/fail」汇总行逐包汇报；
//   - 任一包 fail>0 或运行异常 → 退出码 1；
//   - 没有任何测试文件的包按「跳过」处理：web-service-contract 没有自己的测试目录
//     （vendor/run.test.mjs 只在插件内、有 harness 时才有意义），codex-web-service
//     导入前只有占位目录；真实插件导入后若一个测试都没有仍会被根 test/ 的断言拦住；
//   - packages/dsh-web-service 不是 workspace 成员（DSH 插件形态），不在这里跑；
//   - codex-web-service 尚未导入（占位包，无 test/ 目录）时按「跳过」处理；
//   - 子进程带 AGENT_WS_TEST_ALL=1：根 test/ 里的嵌套 test-all 冒烟用例据此跳过自己，避免无限递归。
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const EXEMPT = new Set(['web-service-contract']) // 没有自己的测试目录
// 单包测试的整体兜底超时（毫秒）：正常几秒到两分钟；超时记为该包失败，绝不挂死 npm test
const PER_PACKAGE_TIMEOUT_MS = 10 * 60 * 1000

/** Node ≥22 支持 --test-force-exit：全部测试跑完后即使有残留句柄也强制退出子进程，
 *  避免个别测试文件的 teardown 挂起拖死整个 node --test（Node 18/20 无此参数，原样运行）。 */
const NODE_MAJOR = Number(process.versions.node.split('.')[0])
const testRunnerFlags = NODE_MAJOR >= 22 ? ['--test-force-exit'] : []
const ORDER = [
  '.', // 根（合并项目自己的 test/*.test.mjs）
  'zcode-web-service',
  'claude-code-web-service',
  'codex-web-service',
  'pi-web-service',
  'opencode-cli-web-service',
  'antigravity-web-service',
  'onenat-relay',
  'web-service-shared',
]

/** 递归收集 <dir>/test 下的 *.test.mjs（相对 dir 的路径数组；无 test 目录返回 []） */
function collectTestFiles(dir) {
  const base = path.join(dir, 'test')
  const out = []
  function walk(cur) {
    let entries
    try {
      entries = readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(cur, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.test.mjs')) out.push(path.relative(dir, full))
    }
  }
  if (existsSync(base)) walk(base)
  return out.sort()
}

const totals = { tests: 0, pass: 0, fail: 0 }
let failed = false
const report = []

for (const rel of ORDER) {
  const dir = rel === '.' ? root : path.resolve(root, 'packages', rel)
  const label = rel === '.' ? '（根）' : `packages/${rel}`
  if (rel !== '.' && !existsSync(path.join(dir, 'package.json'))) {
    report.push({ label, status: 'skip', reason: '尚未导入' })
    console.log(`· 跳过（尚未导入）：${label}`)
    continue
  }
  // 占位包（如 codex-web-service 导入前的占位目录）：没有 test/ 目录 → 按未导入处理
  const testFiles = collectTestFiles(dir)
  if (!testFiles.length) {
    if (EXEMPT.has(rel)) {
      report.push({ label, status: 'skip', reason: '无自有测试目录（契约包）' })
      console.log(`· 跳过（无自有测试目录）：${label}`)
    } else {
      report.push({ label, status: 'skip', reason: '无 test/ 目录（占位包，等待导入）' })
      console.log(`· 跳过（无 test/ 目录，占位包）：${label}`)
    }
    continue
  }

  console.log(`\n===== node --test：${label}（${testFiles.length} 个测试文件） =====`)
  const r = spawnSync(process.execPath, [...testRunnerFlags, '--test', ...testFiles], {
    cwd: dir,
    env: { ...process.env, AGENT_WS_TEST_ALL: '1' },
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 128 * 1024 * 1024,
    timeout: PER_PACKAGE_TIMEOUT_MS,
  })
  const out = (r.stdout || '').toString('utf8')
  // Node ≥18 spec reporter 的汇总行（ℹ tests N / ℹ pass N / ℹ fail N）
  const t = out.match(/ℹ tests (\d+)/)
  const p = out.match(/ℹ pass (\d+)/)
  const f = out.match(/ℹ fail (\d+)/)
  if (!t || !p || !f) {
    console.log(`✗ ${label}：未解析到 node --test 汇总行（退出码 ${r.status}）`)
    failed = true
    report.push({ label, status: 'error' })
    continue
  }
  const tests = Number(t[1])
  const pass = Number(p[1])
  const fail = Number(f[1])
  report.push({ label, tests, pass, fail })
  totals.tests += tests
  totals.pass += pass
  totals.fail += fail
  if (r.status !== 0 || fail > 0) {
    console.log(`✗ ${label}：tests=${tests} pass=${pass} fail=${fail}`)
    failed = true
  } else {
    console.log(`✓ ${label}：tests=${tests} pass=${pass} fail=${fail}`)
  }
}

console.log('\n===== 测试汇总 =====')
for (const row of report) {
  if (row.status === 'skip') console.log(`· ${row.label}：跳过（${row.reason}）`)
  else if (row.status === 'error') console.log(`✗ ${row.label}：运行异常`)
  else console.log(`${row.fail > 0 ? '✗' : '✓'} ${row.label}：tests=${row.tests} pass=${row.pass} fail=${row.fail}`)
}
console.log(`合计（不含跳过）：tests=${totals.tests} pass=${totals.pass} fail=${totals.fail}`)

if (failed) {
  console.error('\n存在失败包：退出码 1')
  process.exit(1)
}
console.log('\n全部通过。')
