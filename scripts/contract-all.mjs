#!/usr/bin/env node
// contract-all.mjs — 对 packages/ 下每个带契约快照的 CLI 型插件跑契约一致性套件，并汇总
//
// 用法：
//   node scripts/contract-all.mjs                # 全部（存在 test/contract/run.mjs 的包）
//   node scripts/contract-all.mjs --target <dir> # 只跑一个包目录
//
// 每个包执行：node test/contract/run.mjs --target .（cwd = 该包目录），解析其输出的
// 「总计: pass=N fail=M」行；任一包 fail>0 或解析失败 → 退出码 1。
// codex-web-service 目录尚不存在时按「跳过」处理，不算失败。
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packagesDir = path.join(root, 'packages')

const args = process.argv.slice(2)
let onlyTarget = null
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target') onlyTarget = path.resolve(args[++i])
}

// 选出要跑的包目录（目录名排序保证顺序稳定）
let pkgDirs
if (onlyTarget) {
  if (!existsSync(path.join(onlyTarget, 'test', 'contract', 'run.mjs'))) {
    console.error(`错误：${onlyTarget} 下没有 test/contract/run.mjs，无法运行契约套件`)
    process.exit(2)
  }
  pkgDirs = [onlyTarget]
} else {
  pkgDirs = readdirSync(packagesDir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => path.join(packagesDir, d.name))
    .filter(dir => existsSync(path.join(dir, 'test', 'contract', 'run.mjs')))
    .sort()
}

if (!pkgDirs.length) {
  console.error('错误：packages/ 下没有任何带 test/contract/run.mjs 的包（先运行 scripts/import-plugins.mjs 导入插件）')
  process.exit(2)
}

let anyFail = false
const summary = []
for (const dir of pkgDirs) {
  const name = path.basename(dir)
  console.log(`\n===== 契约套件：${name} =====`)
  const r = spawnSync(process.execPath, ['test/contract/run.mjs', '--target', '.'], {
    cwd: dir,
    stdio: ['ignore', 'pipe', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  })
  const out = (r.stdout || '').toString('utf8')
  process.stdout.write(out)
  const m = out.match(/总计: pass=(\d+) fail=(\d+)/)
  if (r.status !== 0 || !m) {
    console.log(`✗ ${name}：契约套件运行异常（退出码 ${r.status}${m ? '' : '，未解析到总计行'}）`)
    anyFail = true
    summary.push({ name, pass: null, fail: null })
    continue
  }
  const pass = Number(m[1])
  const fail = Number(m[2])
  summary.push({ name, pass, fail })
  if (fail > 0) anyFail = true
}

console.log('\n===== 契约汇总 =====')
for (const s of summary) {
  console.log(s.pass === null
    ? `✗ ${s.name}：运行异常`
    : `${s.fail > 0 ? '✗' : '✓'} ${s.name}：总计: pass=${s.pass} fail=${s.fail}`)
}
if (anyFail) {
  console.error('\n存在契约检查失败：退出码 1')
  process.exit(1)
}
console.log('\n全部契约检查通过。')
