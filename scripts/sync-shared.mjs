#!/usr/bin/env node
// sync-shared.mjs — 把合并项目里的宿主无关共享模块字节相同地分发到各 CLI 型插件
//   packages/web-service-shared/src  →  <插件>/server/shared/
//   packages/onenat-relay/src        →  <插件>/server/onenat-relay/
// 用法：
//   node scripts/sync-shared.mjs                       # 分发到默认三个插件（存在才处理）
//   node scripts/sync-shared.mjs --target <插件目录>   # 指定目标（可重复；用于独立仓库）
//   node scripts/sync-shared.mjs --check [--target …]  # 只校验字节一致（CI/测试用，漂移则退出码 1）
import { cp, mkdir, readFile, readdir, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const check = args.includes('--check')
const targets = []
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--target') targets.push(path.resolve(args[++i]))
}
const defaults = ['zcode-web-service', 'claude-code-web-service', 'codex-web-service', 'pi-web-service', 'opencode-cli-web-service', 'antigravity-web-service']
  .map(name => path.join(root, 'packages', name))
const pluginDirs = targets.length ? targets : defaults

const groups = [
  { source: path.join(root, 'packages', 'web-service-shared', 'src'), dest: 'server/shared' },
  { source: path.join(root, 'packages', 'onenat-relay', 'src'), dest: 'server/onenat-relay' },
]

async function listFiles(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await listFiles(full, base, out)
    else out.push(path.relative(base, full))
  }
  return out.sort()
}

async function readIfExists(file) {
  try { return await readFile(file) } catch { return null }
}

let drift = 0
let copied = 0
for (const plugin of pluginDirs) {
  if (!(await readIfExists(path.join(plugin, 'package.json')))) {
    console.log(`· 跳过（不存在或不是插件）: ${plugin}`)
    continue
  }
  for (const group of groups) {
    if (!(await stat(group.source).catch(() => null))) {
      if (check) { console.log(`· 源不存在，跳过: ${group.source}`) }
      continue
    }
    const destDir = path.join(plugin, group.dest)
    const files = await listFiles(group.source)
    if (check) {
      const existing = (await stat(destDir).catch(() => null)) ? await listFiles(destDir) : []
      const before = drift
      if (files.join('\n') !== existing.join('\n')) {
        drift++
        console.log(`✗ 文件清单不一致: ${destDir}`)
        continue
      }
      for (const rel of files) {
        const a = await readFile(path.join(group.source, rel))
        const b = (await readIfExists(path.join(destDir, rel))) ?? Buffer.alloc(0)
        if (!a.equals(b)) {
          drift++
          console.log(`✗ 内容漂移: ${path.join(destDir, rel)}`)
        }
      }
      console.log(drift === before ? `✓ ${destDir}（${files.length} 个文件字节一致）` : `✗ ${destDir} 有 ${drift - before} 处漂移`)
      continue
    }
    await rm(destDir, { recursive: true, force: true })
    await mkdir(destDir, { recursive: true })
    for (const rel of files) {
      const to = path.join(destDir, rel)
      await mkdir(path.dirname(to), { recursive: true })
      await cp(path.join(group.source, rel), to)
      copied++
    }
    console.log(`→ ${destDir}（${files.length} 个文件）`)
  }
}

if (check) {
  if (drift) {
    console.error(`\n共享模块漂移 ${drift} 处：请只改 packages/*/src 并重新运行本脚本，不要直接改插件内的 vendored 拷贝。`)
    process.exit(1)
  }
  console.log('\n共享模块全部字节一致。')
} else {
  console.log(`\n已分发 ${copied} 个文件。`)
}
