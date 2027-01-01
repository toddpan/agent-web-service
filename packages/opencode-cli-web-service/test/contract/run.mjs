// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: run.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// run.mjs — 契约一致性运行器（自包含：import 同目录 suites/ 与 contract/）
//
// 用法：
//   node run.mjs --target <插件目录> [--only <正则>] [--report <json路径>] [--verbose]
//
// 夹具从 `<target>/test/harness.mjs` 动态 import（返回契约 4.3 约定的
// { base, cfg, dataDir, engine, keyStore, app, call, sse, adminHeaders, close }）。
// 每个 suite 使用独立夹具：起一个随机端口服务，跑完该 suite 全部检查项后关闭。
// 有任何失败 → 退出码 1。
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { readFileSync, writeFileSync } from 'node:fs'
import { createT, loadChecks } from './checks.index.mjs'

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--target') out.target = argv[++i]
    else if (a === '--only') out.only = argv[++i]
    else if (a === '--report') out.report = argv[++i]
    else if (a === '--verbose') out.verbose = true
  }
  return out
}

const args = parseArgs(process.argv)
if (!args.target) {
  // 被 node --test 当作测试文件发现执行时（NODE_TEST_CONTEXT 存在）静默退出，
  // 避免 npm test（node --test 自动发现）误把本运行器当失败用例
  if (process.env.NODE_TEST_CONTEXT) process.exit(0)
  console.error('用法: node run.mjs --target <插件目录> [--only <正则>] [--report <json路径>] [--verbose]')
  process.exit(2)
}

const targetDir = path.resolve(args.target)
const harnessUrl = pathToFileURL(path.join(targetDir, 'test', 'harness.mjs')).href
let startHarness
try {
  ;({ startHarness } = await import(harnessUrl))
} catch (e) {
  console.error(`无法加载夹具 ${harnessUrl}: ${e.message}`)
  process.exit(2)
}
if (typeof startHarness !== 'function') {
  console.error(`夹具 ${harnessUrl} 未导出 startHarness()`)
  process.exit(2)
}

const onlyRe = args.only ? new RegExp(args.only) : null
const suites = await loadChecks()
const results = []
let pass = 0
let failCount = 0
let skip = 0

async function runCheck(suite, check) {
  const name = `${suite.name}/${check.name}`
  if (onlyRe && !onlyRe.test(name)) { skip += 1; return { name, suite: suite.name, check: check.name, status: 'skip' } }
  const t = createT(name)
  const started = Date.now()
  try {
    const verdict = await check.run(suite.h, t)
    if (verdict === false) {
      // 能力探测跳过：端点未实现（fs-v2 等渐进对接路由族），不算失败也不算通过
      skip += 1
      if (args.verbose) console.log(`  ⊘ ${check.name}（端点未实现，跳过）`)
      return { name, suite: suite.name, check: check.name, status: 'skip' }
    }
    pass += 1
    if (args.verbose) console.log(`  ✓ ${check.name}`)
    return { name, suite: suite.name, check: check.name, status: 'pass', ms: Date.now() - started }
  } catch (e) {
    failCount += 1
    console.log(`  ✗ ${check.name}`)
    console.log(`      ${String(e && e.message ? e.message : e).split('\n').join('\n      ')}`)
    return { name, suite: suite.name, check: check.name, status: 'fail', ms: Date.now() - started, message: String(e && e.message ? e.message : e) }
  }
}

// 版本：快照后从自身头注释取；包内运行时从 package.json 取（Node 18 兼容：不用 import 属性）
function contractVersion() {
  try {
    const self = readFileSync(fileURLToPath(import.meta.url), 'utf8')
    const m = self.match(/^\/\/ @web-service-contract v([0-9][^\s—-]*)/m)
    if (m) return m[1]
  } catch { /* fallthrough */ }
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version
  } catch { return '?' }
}

console.log(`web-service-contract v${contractVersion()} → target ${targetDir}`)
console.log(`suites: ${suites.map((s) => s.name).join(', ')}`)

for (const suite of suites) {
  console.log(`\n■ suite ${suite.name}（${suite.checks.length} 项）`)
  let h
  try {
    h = await startHarness()
  } catch (e) {
    failCount += suite.checks.length
    console.log(`  ✗ 夹具启动失败：${e.stack || e.message}`)
    for (const check of suite.checks) {
      const name = `${suite.name}/${check.name}`
      results.push({ name, suite: suite.name, check: check.name, status: 'fail', message: `夹具启动失败：${e.message}` })
    }
    continue
  }
  suite.h = h
  for (const check of suite.checks) {
    results.push(await runCheck(suite, check))
  }
  try { await h.close() } catch { /* 关闭失败不掩盖检查结果 */ }
}

console.log(`\n===== 汇总 =====`)
for (const suite of suites) {
  const rs = results.filter((r) => r.suite === suite.name)
  const p = rs.filter((r) => r.status === 'pass').length
  const f = rs.filter((r) => r.status === 'fail').length
  const s = rs.filter((r) => r.status === 'skip').length
  console.log(`${suite.name}: pass=${p} fail=${f}${s ? ` skip=${s}` : ''}`)
}
console.log(`总计: pass=${pass} fail=${failCount}${skip ? ` skip=${skip}` : ''}`)

if (args.report) {
  const report = {
    target: targetDir,
    generatedAt: new Date().toISOString(),
    summary: { pass, fail: failCount, skip },
    results: results.map(({ name, suite: s, check, status, message }) => ({ name, suite: s, check, status, ...(message ? { message } : {}) })),
  }
  writeFileSync(args.report, JSON.stringify(report, null, 2))
  console.log(`报告已写入 ${args.report}`)
}

process.exit(failCount > 0 ? 1 : 0)
