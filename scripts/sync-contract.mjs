// sync-contract.mjs — 把 web-service-contract 契约包快照到目标插件的 test/contract/
//
// 用法：
//   node packages/web-service-contract/../../scripts/sync-contract.mjs <目标插件目录>
//   （即 agent-web-service/scripts/sync-contract.mjs）
//
// 行为：先清空 <target>/test/contract/，再原样拷贝 suites/、contract/、checks.index.mjs、
// run.mjs、vendor/run.test.mjs，并为每个 .mjs 文件头部追加「来源 + 版本」注释（幂等，
// 重复执行结果一致）。夹具（test/harness.mjs、fake-engine.mjs、fake-onenat.mjs）不属于
// 本快照，由各插件自己维护。
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'web-service-contract')
const pkg = JSON.parse(readFileSync(path.join(pkgRoot, 'package.json'), 'utf8'))

const target = path.resolve(process.argv[2] || '')
if (!target || !existsSync(target)) {
  console.error('用法: node scripts/sync-contract.mjs <目标插件目录>')
  process.exit(2)
}

const dest = path.join(target, 'test', 'contract')
const banner = (srcRel) =>
  `// @web-service-contract v${pkg.version} — 自 agent-web-service/packages/web-service-contract 快照（来源: ${srcRel}）。\n` +
  `// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。\n`

rmSync(dest, { recursive: true, force: true })
mkdirSync(dest, { recursive: true })

// 1) 目录整体拷贝
for (const dir of ['suites', 'contract']) {
  cpSync(path.join(pkgRoot, dir), path.join(dest, dir), { recursive: true })
}

// 2) 单文件拷贝（带来源头注释的仅限 .mjs）
const files = ['checks.index.mjs', 'run.mjs', 'vendor/run.test.mjs']
let count = 0
function copyWithBanner(srcRel) {
  const src = path.join(pkgRoot, srcRel)
  const dst = path.join(dest, srcRel)
  mkdirSync(path.dirname(dst), { recursive: true })
  const code = readFileSync(src, 'utf8')
  writeFileSync(dst, code.startsWith('// @web-service-contract') ? code : banner(srcRel) + code)
  count++
}
function copyTree(dirRel) {
  const abs = path.join(pkgRoot, dirRel)
  for (const name of readdirSync(abs)) {
    const rel = path.join(dirRel, name)
    if (statSync(path.join(abs, name)).isDirectory()) copyTree(rel)
    else if (name.endsWith('.mjs')) copyWithBanner(rel)
    else cpSync(path.join(abs, name), path.join(dest, rel))
    count++
  }
}
for (const f of files) copyWithBanner(f)
copyTree('suites')
copyTree('contract')

console.log(`已把 web-service-contract v${pkg.version} 快照到 ${dest}（${count} 个文件）`)
console.log(`运行方式：在 ${target} 下执行 node test/contract/run.mjs --target . 或 npm run test:contract`)
