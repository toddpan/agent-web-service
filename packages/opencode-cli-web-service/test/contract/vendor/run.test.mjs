// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: vendor/run.test.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// vendor/run.test.mjs — node --test 入口（快照到插件 test/contract/vendor/ 后使用）
//
// 对每个 suite 注册一个 test()：test 内新建独立夹具，按序跑完该 suite 全部检查项后关闭。
// （与 run.mjs 语义一致：「每个 suite 使用独立夹具」——同一 suite 的检查项共享夹具状态，
//   跨检查项存在状态依赖的 suite，如 fs-v2，才能在 node --test 下与 run.mjs 得出相同结果。）
// 断言失败即 test 失败；`node --test` 会自动发现本文件（*.test.mjs）。
// 夹具定位（按序探测）：test/contract/harness.mjs → test/harness.mjs（契约 4.3 约定路径）。
import { existsSync } from 'node:fs'
import test from 'node:test'
import { createT, loadChecks } from '../checks.index.mjs'

function harnessModuleUrl() {
  for (const rel of ['../harness.mjs', '../../harness.mjs', '../../../harness.mjs']) {
    const url = new URL(rel, import.meta.url)
    if (existsSync(url)) return url
  }
  throw new Error('未找到夹具 harness.mjs（期望位于插件的 test/harness.mjs，契约 4.3）')
}

const { startHarness } = await import(harnessModuleUrl().href)
if (typeof startHarness !== 'function') throw new Error('夹具未导出 startHarness()')

const suites = await loadChecks()

for (const suite of suites) {
  test(`${suite.name}（${suite.checks.length} 项）`, { concurrency: false }, async t => {
    const h = await startHarness()
    try {
      for (const check of suite.checks) {
        await t.test(check.name, async () => {
          await check.run(h, createT(`${suite.name}/${check.name}`))
        })
      }
    } finally {
      try { await h.close() } catch { /* 关闭失败不掩盖检查结果 */ }
    }
  })
}
