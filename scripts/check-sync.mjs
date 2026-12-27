#!/usr/bin/env node
// check-sync.mjs — 漂移校验（CI 与 `npm run check` 用）：全部一致退出码 0，任何漂移退出码 1 并逐项列出
//
// 校验内容：
//   ① 共享模块字节一致：对三个 CLI 型插件跑 scripts/sync-shared.mjs --target <插件> --check
//      （packages/web-service-shared/src → <插件>/server/shared/；
//        packages/onenat-relay/src    → <插件>/server/onenat-relay/）
//   ② 契约快照一致：对每个插件，把 packages/web-service-contract 用 scripts/sync-contract.mjs
//      快照到临时目录，与插件内 test/contract/ 逐文件比对（文件集合或任何字节不同即漂移）。
//   ③ （不做）共享包版本与文档声明一致性——由人工评审与发布流程覆盖。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PACKAGES = ['zcode-web-service', 'claude-code-web-service', 'codex-web-service', 'pi-web-service', 'opencode-cli-web-service', 'antigravity-web-service']

const drifts = [] // { pkg, detail }

function pkgDir(name) {
  return path.join(root, 'packages', name)
}

/**
 * 是否为「真正的 CLI 型插件」：有 server/service.mjs（契约 4.1 进程入口）。
 * codex-web-service 尚未导入时只有一个占位 package.json → 跳过校验（不算漂移）。
 */
function isPluginShaped(dir) {
  return existsSync(path.join(dir, 'server', 'service.mjs'))
}

function runScript(script, argv, opts = {}) {
  return spawnSync(process.execPath, [path.join(root, 'scripts', script), ...argv], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  })
}

// ---------- ① 共享模块漂移 ----------
for (const name of CLI_PACKAGES) {
  const dir = pkgDir(name)
  if (!existsSync(path.join(dir, 'package.json'))) {
    console.log(`· 跳过（尚未导入）：packages/${name}`)
    continue
  }
  if (!isPluginShaped(dir)) {
    console.log(`· 跳过（占位包，无 server/service.mjs，等导入后校验）：packages/${name}`)
    continue
  }
  const r = runScript('sync-shared.mjs', ['--target', dir, '--check'])
  if (r.status !== 0) {
    // sync-shared --check 已经打印了逐文件漂移；这里记录到汇总
    drifts.push({ pkg: name, detail: (r.stdout || '').trim() || '共享模块字节不一致（详见上方输出）' })
  }
}

// ---------- ② 契约快照漂移 ----------
async function listFiles(dir, base = dir, out = []) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return null // 目录不存在
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await listFiles(full, base, out)
    else out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

function shortHash(buf) {
  return createHash('sha256').update(buf).digest('hex').slice(0, 16)
}

for (const name of CLI_PACKAGES) {
  const dir = pkgDir(name)
  const snapshotDir = path.join(dir, 'test', 'contract')
  if (!existsSync(path.join(dir, 'package.json'))) {
    console.log(`· 跳过（尚未导入）：packages/${name}`)
    continue
  }
  if (!isPluginShaped(dir)) {
    console.log(`· 跳过（占位包，无 server/service.mjs，等导入后校验）：packages/${name}`)
    continue
  }
  // 同步到临时目录得到「应然」快照
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aws-check-'))
  try {
    const r = runScript('sync-contract.mjs', [tmp])
    if (r.status !== 0) {
      drifts.push({ pkg: name, detail: `sync-contract.mjs 运行失败（退出码 ${r.status}）` })
      continue
    }
    const expectedDir = path.join(tmp, 'test', 'contract')
    const expected = (await listFiles(expectedDir)) || []
    const actual = (await listFiles(snapshotDir)) || []

    const expectedSet = new Set(expected)
    const actualSet = new Set(actual)
    for (const rel of expected) {
      if (!actualSet.has(rel)) {
        drifts.push({ pkg: name, detail: `契约快照缺少文件：test/contract/${rel}` })
        continue
      }
      const a = await readFile(path.join(expectedDir, rel))
      const b = await readFile(path.join(snapshotDir, rel))
      if (!a.equals(b)) {
        drifts.push({ pkg: name, detail: `契约快照内容漂移：test/contract/${rel}（期望 ${shortHash(a)}，实际 ${shortHash(b)}）` })
      }
    }
    for (const rel of actual) {
      if (!expectedSet.has(rel)) {
        const st = statSync(path.join(snapshotDir, rel))
        drifts.push({ pkg: name, detail: `契约快照多出文件：test/contract/${rel}（${st.size} 字节，快照之外的内容）` })
      }
    }
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => {})
  }
}

// ---------- 汇总 ----------
if (drifts.length) {
  console.error(`\n检出 ${drifts.length} 处漂移：`)
  for (const d of drifts) {
    console.error(`✗ packages/${d.pkg}`)
    for (const line of d.detail.split('\n')) console.error(`    ${line}`)
  }
  console.error('\n修复方式：运行 npm run sync（= scripts/sync-all.mjs），或重新导入插件；不要手改 vendored 拷贝。')
  process.exit(1)
}
console.log('\n校验通过：共享模块与契约快照全部一致。')
