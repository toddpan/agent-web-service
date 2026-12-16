// import-plugins.test.mjs — 在临时 git 仓库上验证 import-plugins.mjs 的两种模式：
// worktree（跟踪+未跟踪未忽略）、--archive（只含 HEAD 已提交内容）、排除规则、PROVENANCE 生成。
// 测试自清理：目标包目录用一次性名字，结束后删除；docs/PROVENANCE.md 恢复原字节。
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCRIPT = path.join(ROOT, 'scripts', 'import-plugins.mjs')
const TARGET_NAME = 'selftest-fake-plugin'
const TARGET_DIR = path.join(ROOT, 'packages', TARGET_NAME)
const PROVENANCE = path.join(ROOT, 'docs', 'PROVENANCE.md')

// 全局资源（两个用例共用一个临时 git 仓库；结束后统一清理）
let repoDir = null
const provenanceBackup = existsSync(PROVENANCE) ? readFileSync(PROVENANCE) : null

async function makeRepo() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aws-import-test-'))
  const git = (...args) => {
    const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' })
    assert.equal(r.status, 0, `git ${args.join(' ')} 应成功：${r.stderr}`)
    return r.stdout
  }
  const write = (rel, content) => {
    const abs = path.join(tmp, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  git('init', '-q')
  git('config', 'user.email', 'selftest@example.invalid')
  git('config', 'user.name', 'selftest')
  git('config', 'commit.gpgsign', 'false')

  write('package.json', JSON.stringify({ name: 'fake-plugin', version: '9.9.9' }, null, 2) + '\n')
  write('a.mjs', 'export const v1 = true\n') // HEAD v1；稍后改脏成 v2
  write('sub/keep.mjs', 'export const keep = true\n')
  write('untracked.mjs', 'export const fresh = true\n') // 未跟踪、未忽略 → worktree 模式应导入
  write('.gitignore', 'ignored.txt\n')
  write('ignored.txt', 'should not import\n') // 被 .gitignore 忽略 → 两种模式都不导入
  // 排除规则命中物（无论是否跟踪）
  write('node_modules/junk/index.js', 'junk\n')
  write('.DS_Store', 'junk\n')
  write('bundle.tgz', 'junk\n')
  write('run.log', 'junk\n')
  write('backlog/idea.md', 'junk\n')
  write('Screenshot_2026-01-01.png', 'junk\n')
  write('committed-junk.tgz', 'junk\n') // 会被提交 → 专测 archive 模式也要排除
  git('add', '-A')
  git('commit', '-q', '-m', 'v1')
  // 提交后再制造一个「未跟踪未忽略」文件，保证 worktree/archive 差异可见
  write('late-untracked.mjs', 'export const late = true\n')
  return tmp
}

function runImport(args) {
  return spawnSync(process.execPath, [SCRIPT, `${TARGET_NAME}=${repoDir}`, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
  })
}

const exists = (rel) => existsSync(path.join(TARGET_DIR, rel))
const content = (rel) => readFileSync(path.join(TARGET_DIR, rel), 'utf8')

test('准备：临时 git 仓库就绪', async () => {
  repoDir = await makeRepo()
  assert.ok(existsSync(path.join(repoDir, '.git')))
})

test('dry-run：只列清单不写盘，排除规则生效', () => {
  const r = runImport(['--dry-run'])
  assert.equal(r.status, 0, `dry-run 应成功：${r.stderr}`)
  assert.ok(r.stdout.includes('未写入任何文件'), '应声明 dry-run')
  assert.ok(r.stdout.includes('a.mjs'), '清单应含已跟踪文件')
  assert.ok(r.stdout.includes('late-untracked.mjs'), '清单应含未跟踪未忽略文件')
  for (const junk of ['node_modules', '.DS_Store', '.tgz', 'backlog', 'Screenshot_', 'run.log', 'ignored.txt']) {
    const listed = r.stdout.split('\n').filter(l => /^\s+\+\s/.test(l)).some(l => l.includes(junk))
    assert.ok(!listed, `清单不应包含 ${junk}`)
  }
  assert.ok(!existsSync(TARGET_DIR), 'dry-run 不应创建目标目录')
})

test('worktree 模式：跟踪+未跟踪未忽略文件全部导入，PROVENANCE 记录 dirty', () => {
  const r = runImport([])
  assert.equal(r.status, 0, `导入应成功：${r.stderr}`)
  assert.ok(exists('package.json') && exists('a.mjs') && exists('sub/keep.mjs'))
  assert.ok(exists('untracked.mjs') && exists('late-untracked.mjs'), '未跟踪未忽略文件应导入')
  assert.equal(content('a.mjs'), 'export const v1 = true\n')
  for (const junk of ['node_modules', '.DS_Store', 'bundle.tgz', 'run.log', 'backlog', 'Screenshot_2026-01-01.png', 'ignored.txt']) {
    assert.ok(!exists(junk), `不应导入 ${junk}`)
  }
  const prov = readFileSync(PROVENANCE, 'utf8')
  assert.ok(prov.includes(`packages/${TARGET_NAME}`), 'PROVENANCE 应有本次导入行')
  const row = prov.split('\n').find(l => l.includes(`packages/${TARGET_NAME}`))
  assert.ok(row.includes('worktree'), '记录导入模式 worktree')
  assert.ok(row.includes('dirty'), '来源仓库有未提交改动 → dirty')
  assert.ok(row.includes('9.9.9'), '记录包版本')
  assert.ok(prov.includes('packages/zcode-web-service'), 'PROVENANCE 保留既有记录行（累积合并）')
})

test('archive 模式：只含 HEAD 已提交内容（未跟踪文件不带）', async () => {
  // 先把 a.mjs 改脏（未提交）→ worktree 会拿到 v2，archive 只拿 v1
  writeFileSync(path.join(repoDir, 'a.mjs'), 'export const v2 = true\n')
  const r = runImport(['--archive'])
  assert.equal(r.status, 0, `archive 导入应成功：${r.stderr}`)
  assert.equal(content('a.mjs'), 'export const v1 = true\n', 'archive 只取 HEAD 的 v1')
  assert.ok(!exists('late-untracked.mjs'), '未跟踪文件不应进入 archive 导入')
  assert.ok(!exists('committed-junk.tgz'), '提交过的 .tgz 也应被排除')
  const prov = readFileSync(PROVENANCE, 'utf8')
  const row = prov.split('\n').find(l => l.includes(`packages/${TARGET_NAME}`))
  assert.ok(row.includes('archive'), 'PROVENANCE 更新为 archive 模式')
  assert.ok(row.includes('n/a'), 'archive 模式来源工作区记为 n/a')
})

test('保护：拒绝覆盖合并项目自有包', () => {
  const r = spawnSync(process.execPath, [SCRIPT, `web-service-contract=${repoDir}`], { encoding: 'utf8', cwd: ROOT })
  assert.notEqual(r.status, 0)
  assert.ok((r.stderr || '').includes('拒绝导入'))
})

after(async () => {
  rmSync(TARGET_DIR, { recursive: true, force: true })
  if (repoDir) await rm(repoDir, { recursive: true, force: true })
  // 恢复真实 PROVENANCE（测试期间的写入全部回滚）
  if (provenanceBackup) writeFileSync(PROVENANCE, provenanceBackup)
  else rmSync(PROVENANCE, { force: true })
})
