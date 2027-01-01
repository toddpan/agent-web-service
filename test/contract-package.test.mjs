// contract-package.test.mjs — 契约包（packages/web-service-contract）数据形状断言：
// routes.json / openapi-responses.json 的条数、loadChecks() 的 15 suite / 126 检查项、
// sync-contract.mjs 快照能力（每个快照 .mjs 带来源头注释）。
// 本文件放根 test/（不属于契约包自身），全部离线（快照写到临时目录）。
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CONTRACT_PKG = path.join(ROOT, 'packages', 'web-service-contract')

async function readJson(rel) {
  return JSON.parse(await readFile(path.join(CONTRACT_PKG, rel), 'utf8'))
}

async function walkMjs(dir, base = dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) await walkMjs(full, base, out)
    else if (entry.name.endsWith('.mjs')) out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out.sort()
}

test('contract/routes.json：114 条路由（权威基准表，dsh-web-service@0.10.4 + fs-v2 契约扩展 0.11.0）', async () => {
  const routesDoc = await readJson(path.join('contract', 'routes.json'))
  assert.ok(Array.isArray(routesDoc.routes), 'routes.json 应含 routes 数组')
  assert.equal(routesDoc.routes.length, 114)
  assert.equal(routesDoc.meta?.source, 'dsh-web-service@0.10.4', '基准来源声明')
})

test('contract/openapi-responses.json：98 个操作且 hostSpecific 6 条', async () => {
  const resp = await readJson(path.join('contract', 'openapi-responses.json'))
  assert.equal(Object.keys(resp.operations).length, 98)
  assert.equal(Object.keys(resp.meta?.hostSpecific || {}).length, 6)
})

test('loadChecks()：15 个 suite，合计 126 项检查', async () => {
  const { loadChecks } = await import(pathToFileURL(path.join(CONTRACT_PKG, 'checks.index.mjs')))
  const suites = await loadChecks()
  assert.equal(suites.length, 15, 'suite 数量')
  const total = suites.reduce((n, s) => n + s.checks.length, 0)
  assert.equal(total, 126, '检查项总数')
  for (const s of suites) {
    assert.ok(s.name && Array.isArray(s.checks) && s.checks.length > 0, `suite ${s.name} 结构`)
  }
})

test('sync-contract.mjs 快照：每个 .mjs 带来源头注释，数据文件字节一致', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aws-contract-snap-'))
  try {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'sync-contract.mjs'), tmp], {
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, `sync-contract 应成功：${r.stdout}${r.stderr}`)

    const snapDir = path.join(tmp, 'test', 'contract')
    assert.ok(existsSync(snapDir), '快照应写入 <target>/test/contract/')

    // suites/ 与顶层 .mjs（checks.index / run / vendor/run.test）都应带 @web-service-contract 头
    for (const rel of await walkMjs(snapDir)) {
      const head = (await readFile(path.join(snapDir, rel), 'utf8')).slice(0, 200)
      assert.ok(head.includes('// @web-service-contract'), `快照文件应带头注释：${rel}`)
    }

    // 数据文件字节一致（快照不含头注释改动）
    for (const rel of ['contract/routes.json', 'contract/openapi-responses.json', 'contract/openapi-dsh-0.10.4.json']) {
      const a = await readFile(path.join(CONTRACT_PKG, rel))
      const b = await readFile(path.join(snapDir, rel))
      assert.ok(a.equals(b), `快照应字节一致：${rel}`)
    }
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})
