#!/usr/bin/env node
// import-plugins.mjs — 把 `*-web-service` 插件仓库导入合并项目的 packages/<包目录名>/
//
// 用法：
//   node scripts/import-plugins.mjs <包目录名>=<来源仓库路径> [...] [--archive] [--dry-run]
//
// 两种模式（对本次命令行里的所有来源生效）：
//   默认（worktree）：git -C <来源> ls-files -co --exclude-standard 枚举「已跟踪 + 未跟踪但未被
//     gitignore 忽略」的文件，并跳过工作区里已删除的路径（索引里有但磁盘上没有的文件）。
//   --archive：git -C <来源> archive HEAD 解包（只含已提交内容，工作区改动/未跟踪文件一律不带）。
//
// 排除规则（两种模式一致）：.git、node_modules、.DS_Store、*.tgz、backlog/、Screenshot_*、*.log。
// 行为：导入前清空目标目录；幂等（重复导入结果一致）；每次导入后重新生成 docs/PROVENANCE.md
// （保留此前导入过的其他包的记录行，更新本次导入包的行）。
//
// 红线：本脚本只读来源仓库；绝不修改来源；绝不执行 git commit/push。
import { spawn, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const packagesDir = path.join(root, 'packages')

// 不允许被导入覆盖的包（合并项目自有资产）
const PROTECTED = new Set(['web-service-shared', 'onenat-relay', 'web-service-contract'])

const args = process.argv.slice(2)
const archiveMode = args.includes('--archive')
const dryRun = args.includes('--dry-run')

// ---------- 参数解析 ----------
const sources = [] // { name, src }
for (const raw of args) {
  if (raw.startsWith('--')) continue
  const eq = raw.indexOf('=')
  if (eq <= 0) {
    console.error(`参数格式错误（应为 <包目录名>=<来源仓库路径>）：${raw}`)
    process.exit(2)
  }
  const name = raw.slice(0, eq)
  const src = path.resolve(raw.slice(eq + 1))
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) {
    console.error(`包目录名不合法：${name}`)
    process.exit(2)
  }
  if (PROTECTED.has(name)) {
    console.error(`拒绝导入：packages/${name} 是合并项目自有包，不允许覆盖`)
    process.exit(2)
  }
  if (!existsSync(path.join(src, 'package.json'))) {
    console.error(`来源目录不是插件仓库（缺 package.json）：${src}`)
    process.exit(2)
  }
  sources.push({ name, src })
}
if (!sources.length) {
  console.error('用法: node scripts/import-plugins.mjs <包目录名>=<来源仓库路径> [...] [--archive] [--dry-run]')
  process.exit(2)
}

// ---------- 排除规则 ----------
/** 判断相对路径是否应被排除（规则与 README/注释一致） */
function isExcluded(rel) {
  const segs = rel.split(path.sep)
  if (segs.some(s => s === '.git' || s === 'node_modules')) return true
  if (segs.includes('backlog')) return true
  const base = segs[segs.length - 1]
  if (base === '.DS_Store') return true
  if (base.endsWith('.tgz') || base.endsWith('.log')) return true
  if (base.startsWith('Screenshot_')) return true
  return false
}

// ---------- git 只读探测 ----------
function gitOut(src, gitArgs) {
  const r = spawnSync('git', ['-C', src, ...gitArgs], { encoding: 'utf8' })
  if (r.status !== 0) return { ok: false, out: '', err: (r.stderr || '').trim() }
  return { ok: true, out: (r.stdout || '').trim(), err: '' }
}

function sourceInfo(src, mode) {
  const head = gitOut(src, ['rev-parse', 'HEAD'])
  const remote = gitOut(src, ['remote', 'get-url', 'origin'])
  let repo = remote.ok ? remote.out : ''
  if (!repo) {
    try {
      const pkgJson = JSON.parse(readFileSync(path.join(src, 'package.json'), 'utf8'))
      repo = pkgJson.repository?.url || pkgJson.homepage || '（未知）'
    } catch { repo = '（未知）' }
  }
  const status = gitOut(src, ['status', '--porcelain'])
  const dirty = mode === 'worktree' ? status.ok && status.out.length > 0 : null
  return {
    repo,
    head: head.ok ? head.out : '（未知）',
    dirty, // worktree: boolean；archive: null（archive 只取 HEAD，dirty 不适用）
  }
}

// ---------- 文件清单 ----------
/** worktree 模式：ls-files -co --exclude-standard，再剔除已删除路径 */
async function listWorktree(src) {
  const r = spawnSync('git', ['-C', src, 'ls-files', '-co', '--exclude-standard', '-z'], {
    encoding: 'buffer', maxBuffer: 256 * 1024 * 1024,
  })
  if (r.status !== 0) {
    console.error(`git ls-files 失败（${src}）：${(r.stderr || '').toString().trim()}`)
    process.exit(2)
  }
  const names = r.stdout.toString('utf8').split('\0').filter(Boolean)
  const out = []
  for (const rel of names) {
    if (isExcluded(rel)) continue
    const abs = path.join(src, rel)
    // 索引中存在但工作区已删除（git status 显示 D）的路径跳过
    if (!existsSync(abs)) continue
    const st = statSync(abs)
    if (!st.isFile()) continue
    out.push(rel)
  }
  return out.sort()
}

/** archive 模式：git archive HEAD 解包到临时目录，然后枚举 */
async function extractArchive(src) {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aws-import-'))
  await new Promise((resolve, reject) => {
    const gitProc = spawn('git', ['-C', src, 'archive', 'HEAD'])
    const tarProc = spawn('tar', ['-x', '-C', tmp])
    let gitErr = ''
    gitProc.stderr.on('data', d => { gitErr += d.toString() })
    tarProc.stderr.on('data', d => { gitErr += d.toString() })
    gitProc.stdout.pipe(tarProc.stdin)
    gitProc.on('error', reject)
    tarProc.on('error', reject)
    gitProc.on('close', code => { if (code !== 0) reject(new Error(`git archive 退出码 ${code}：${gitErr.trim()}`)) })
    tarProc.on('close', code => {
      if (code !== 0) reject(new Error(`tar 解包退出码 ${code}：${gitErr.trim()}`))
      else resolve()
    })
  })
  return tmp
}

async function listTree(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await listTree(full, base, out)
    else if (entry.isFile()) out.push(path.relative(base, full))
  }
  return out.sort()
}

// ---------- PROVENANCE ----------
const PROV_HEADER = `<!-- 本文件由 scripts/import-plugins.mjs 自动生成与更新；请勿手改，重跑导入即可刷新。 -->

# PROVENANCE — 各包来源与导入记录

发布时的溯源性依据：合并项目里 packages/<包> 的内容 = 下表对应来源仓库在「来源 HEAD」提交时的内容
（worktree 模式还包含该时点工作区里未被 gitignore 的未跟踪文件；archive 模式只含已提交内容）。
「来源工作区」= 导入时来源仓库 git status --porcelain 是否非空（dirty 即含未提交改动）。

| 包目录 | 包名 | 版本 | 来源仓库 | 导入模式 | 来源 HEAD | 来源工作区 | 导入时间（UTC） |
| --- | --- | --- | --- | --- | --- | --- | --- |
`

/** 读取现有 PROVENANCE.md 里的记录行（键 = 包目录），保证多次导入累积不丢行 */
function loadProvRows() {
  const file = path.join(root, 'docs', 'PROVENANCE.md')
  const rows = new Map() // key: packages/<name> → cells 数组
  if (!existsSync(file)) return rows
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\| (packages\/[^\s|]+) \|/)
    if (!m || line.includes('---')) continue
    rows.set(m[1], line)
  }
  return rows
}

function provRow(name, pkg, info, when) {
  const cells = [
    `packages/${name}`,
    pkg.name,
    pkg.version,
    info.repo,
    archiveMode ? 'archive（git archive HEAD）' : 'worktree',
    info.head,
    info.dirty === null ? 'n/a（archive 只取 HEAD）' : (info.dirty ? 'dirty（含未提交改动）' : 'clean'),
    when,
  ]
  return `| ${cells.join(' | ')} |`
}

function writeProv(rows) {
  mkdirSync(path.join(root, 'docs'), { recursive: true })
  const body = [...rows.values()].join('\n')
  const footer = body ? '\n' : ''
  rmSync(path.join(root, 'docs', 'PROVENANCE.md'), { force: true })
  writeFileSync(path.join(root, 'docs', 'PROVENANCE.md'), PROV_HEADER + body + footer)
}

// ---------- 主流程 ----------
const provRows = loadProvRows()
let failed = 0

for (const { name, src } of sources) {
  const target = path.join(packagesDir, name)
  const mode = archiveMode ? 'archive' : 'worktree'
  console.log(`\n== 导入 ${name} ← ${src}（模式 ${mode}${dryRun ? '，dry-run' : ''}）==`)
  if (!gitOut(src, ['rev-parse', 'HEAD']).ok) {
    console.error(`  ✗ 来源不是 git 仓库或无 HEAD 提交：${src}`)
    failed++
    continue
  }

  let staging = null
  let files
  try {
    if (mode === 'worktree') {
      files = await listWorktree(src)
    } else {
      staging = await extractArchive(src)
      files = (await listTree(staging)).filter(rel => !isExcluded(rel))
    }
  } catch (e) {
    console.error(`  ✗ 枚举来源文件失败：${e.message}`)
    failed++
    continue
  }

  const pkg = JSON.parse(readFileSync(path.join(src, 'package.json'), 'utf8'))
  const info = sourceInfo(src, mode)
  console.log(`  来源 ${pkg.name}@${pkg.version}，HEAD ${info.head.slice(0, 12)}，${files.length} 个文件（排除规则已剔除杂物）`)

  if (dryRun) {
    for (const rel of files) console.log(`    + ${rel}`)
    if (staging) await rm(staging, { recursive: true, force: true })
    continue
  }

  // 清空目标目录再逐文件拷贝（幂等：目标里不会有上一轮残留）
  await rm(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  for (const rel of files) {
    const from = path.join(mode === 'worktree' ? src : staging, rel)
    const to = path.join(target, rel)
    mkdirSync(path.dirname(to), { recursive: true })
    copyFileSync(from, to)
  }
  if (staging) await rm(staging, { recursive: true, force: true })

  // 校验：导入的文件数与来源清单一致
  const imported = (await listTree(target)).filter(rel => !isExcluded(rel))
  if (imported.length !== files.length) {
    console.error(`  ✗ 导入数量不一致：期望 ${files.length}，实际 ${imported.length}`)
    failed++
    continue
  }
  console.log(`  ✓ 已导入 ${imported.length} 个文件到 packages/${name}`)

  provRows.set(`packages/${name}`, provRow(name, pkg, info, new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')))
}

if (!dryRun) writeProv(provRows)

if (failed) {
  console.error(`\n${failed} 个包导入失败，PROVENANCE 未更新失败包的行。`)
  process.exit(1)
}
console.log(dryRun ? '\n（dry-run：未写入任何文件）' : '\n全部导入完成；docs/PROVENANCE.md 已更新。')
