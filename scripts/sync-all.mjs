#!/usr/bin/env node
// sync-all.mjs — 把共享模块与契约快照（重新）分发到三个 CLI 型插件包
//
// 依次调用（目录存在才处理；codex-web-service 尚未导入时自动跳过）：
//   scripts/sync-shared.mjs --target packages/<pkg>
//   scripts/sync-contract.mjs packages/<pkg>
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLI_PACKAGES = ['zcode-web-service', 'claude-code-web-service', 'codex-web-service', 'pi-web-service', 'opencode-cli-web-service', 'antigravity-web-service']

let failed = 0
for (const name of CLI_PACKAGES) {
  const dir = path.join(root, 'packages', name)
  if (!existsSync(path.join(dir, 'package.json'))) {
    console.log(`· 跳过（尚未导入）：packages/${name}`)
    continue
  }
  // 占位包（等 codex 导入）没有 server/service.mjs，不分发，避免把共享模块写进占位目录
  if (!existsSync(path.join(dir, 'server', 'service.mjs'))) {
    console.log(`· 跳过（占位包，无 server/service.mjs，等导入后分发）：packages/${name}`)
    continue
  }
  const steps = [
    ['sync-shared.mjs', ['--target', dir]],
    ['sync-contract.mjs', [dir]],
  ]
  for (const [script, argv] of steps) {
    console.log(`\n== node scripts/${script} --target/arg packages/${name} ==`)
    const r = spawnSync(process.execPath, [path.join(root, 'scripts', script), ...argv], {
      stdio: 'inherit',
    })
    if (r.status !== 0) {
      console.error(`✗ ${script} 对 packages/${name} 失败（退出码 ${r.status}）`)
      failed++
    }
  }
}

if (failed) {
  console.error(`\n${failed} 步分发失败：退出码 1`)
  process.exit(1)
}
console.log('\n共享模块与契约快照分发完成。')
