// engines.test.mjs — 引擎表形状与各包 DEFAULT_CONFIG 的一致性（全部离线，不启动任何服务）
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  ENGINES,
  KIND_CLI,
  KIND_DSH_PLUGIN,
  cliEngines,
  engineById,
  engineDataDir,
  installedPackage,
  resolvePackageDir,
  PROJECT_ROOT,
} from '../lib/engines.mjs'

const pkg = (name) => path.join(PROJECT_ROOT, 'packages', name)

test('引擎表共 7 个引擎，id 齐全', () => {
  assert.equal(ENGINES.length, 7)
  assert.deepEqual(ENGINES.map(e => e.id), ['zcode', 'claude-code', 'codex', 'pi', 'opencode', 'antigravity', 'dsh'])
})

test('CLI 型引擎字段齐全（pkg/host/home/defaultPort/onenatCli/detect）', () => {
  const engines = cliEngines()
  assert.equal(engines.length, 6)
  for (const e of engines) {
    assert.equal(e.kind, KIND_CLI, `${e.id}.kind`)
    for (const field of ['id', 'kind', 'pkg', 'host', 'home', 'defaultPort', 'onenatCli', 'detect']) {
      assert.ok(field in e, `${e.id}.${field} 缺失`)
    }
    assert.match(e.onenatCli, /-onenat$/, `${e.id}.onenatCli`)
    assert.ok(e.detect && typeof e.detect.binName === 'string', `${e.id}.detect.binName`)
  }
})

test('dsh 是 DSH 插件形态：不托管、无 CLI 检测、无本机数据目录', () => {
  const dsh = engineById('dsh')
  assert.equal(dsh.kind, KIND_DSH_PLUGIN)
  assert.equal(dsh.detect, null)
  assert.equal(dsh.home, null)
  assert.equal(engineDataDir(dsh), null)
  assert.ok(dsh.notes.includes('插件'))
})

test('zcode 引擎：包、端口、onenat CLI 与数据目录', () => {
  const e = engineById('zcode')
  assert.equal(e.pkg, 'zcode-web-service')
  assert.equal(e.defaultPort, 3081)
  assert.equal(e.onenatCli, 'zcode-onenat')
  assert.equal(engineDataDir(e), path.join(os.homedir(), '.zcode', 'zcode-web-service'))
  assert.ok(e.detect.appPath.includes('ZCode.app'))
  assert.equal(e.detect.binName, 'zcode')
})

test('claude-code 引擎：包、端口、onenat CLI 与数据目录', () => {
  const e = engineById('claude-code')
  assert.equal(e.pkg, 'claude-code-web-service')
  assert.equal(e.defaultPort, 3082)
  assert.equal(e.onenatCli, 'claude-code-onenat')
  assert.equal(engineDataDir(e), path.join(os.homedir(), '.claude', 'claude-code-web-service'))
  assert.equal(e.detect.binName, 'claude')
})

test('codex 引擎：包、端口、onenat CLI 与数据目录（已定稿）', () => {
  const e = engineById('codex')
  assert.equal(e.pkg, 'codex-web-service')
  assert.equal(e.defaultPort, 3083)
  assert.equal(e.onenatCli, 'codex-onenat')
  assert.equal(engineDataDir(e), path.join(os.homedir(), '.codex', 'codex-web-service'))
  assert.equal(e.detect.binName, 'codex')
})

test('pi 引擎：包、端口、onenat CLI 与数据目录', () => {
  const e = engineById('pi')
  assert.equal(e.pkg, 'pi-web-service')
  assert.equal(e.defaultPort, 3091)
  assert.equal(e.onenatCli, 'pi-onenat')
  assert.equal(engineDataDir(e), path.join(os.homedir(), '.pi', 'pi-web-service'))
  assert.equal(e.detect.binName, 'pi')
})

test('已导入包的 DEFAULT_CONFIG 与引擎表一致（codex 包缺失时跳过并注明）', async () => {
  // zcode：默认端口 + service.mjs 里的数据目录
  const zcodeApp = await import(pathToFileURL(path.join(pkg('zcode-web-service'), 'server', 'app.mjs')))
  assert.equal(zcodeApp.DEFAULT_CONFIG.port, engineById('zcode').defaultPort)
  assert.equal(zcodeApp.DEFAULT_CONFIG.pathPrefix, '/api/v1')
  const zcodeService = readFileSync(path.join(pkg('zcode-web-service'), 'server', 'service.mjs'), 'utf8')
  assert.ok(zcodeService.includes("'.zcode', 'zcode-web-service'"), 'zcode service.mjs 数据目录应与引擎表一致')

  // claude-code：默认端口 + service.mjs 里的数据目录
  const claudeApp = await import(pathToFileURL(path.join(pkg('claude-code-web-service'), 'server', 'app.mjs')))
  assert.equal(claudeApp.DEFAULT_CONFIG.port, engineById('claude-code').defaultPort)
  assert.equal(claudeApp.DEFAULT_CONFIG.pathPrefix, '/api/v1')
  const claudeService = readFileSync(path.join(pkg('claude-code-web-service'), 'server', 'service.mjs'), 'utf8')
  assert.ok(claudeService.includes("'.claude', 'claude-code-web-service'"), 'claude service.mjs 数据目录应与引擎表一致')

  // codex：默认端口 + service.mjs 里的数据目录（包已导入）
  const codexApp = await import(pathToFileURL(path.join(pkg('codex-web-service'), 'server', 'app.mjs')))
  assert.equal(codexApp.DEFAULT_CONFIG.port, engineById('codex').defaultPort, 'codex 引擎表端口必须与其 DEFAULT_CONFIG 对齐')
  assert.equal(codexApp.DEFAULT_CONFIG.pathPrefix, '/api/v1')
  const codexService = readFileSync(path.join(pkg('codex-web-service'), 'server', 'service.mjs'), 'utf8')
  assert.ok(codexService.includes("'.codex', 'codex-web-service'"), 'codex service.mjs 数据目录应与引擎表一致')

  // opencode：默认端口 + service.mjs 里的数据目录（包已导入）
  const opencodeApp = await import(pathToFileURL(path.join(pkg('opencode-cli-web-service'), 'server', 'app.mjs')))
  assert.equal(opencodeApp.DEFAULT_CONFIG.port, engineById('opencode').defaultPort, 'opencode 引擎表端口必须与其 DEFAULT_CONFIG 对齐')
  assert.equal(opencodeApp.DEFAULT_CONFIG.pathPrefix, '/api/v1')
  const opencodeService = readFileSync(path.join(pkg('opencode-cli-web-service'), 'server', 'service.mjs'), 'utf8')
  assert.ok(opencodeService.includes("'.opencode', 'opencode-web-service'"), 'opencode service.mjs 数据目录应与引擎表一致')

  // pi：默认端口 + service.mjs 里的数据目录
  const piApp = await import(pathToFileURL(path.join(pkg('pi-web-service'), 'server', 'app.mjs')))
  assert.equal(piApp.DEFAULT_CONFIG.port, engineById('pi').defaultPort, 'pi 引擎表端口必须与其 DEFAULT_CONFIG 对齐')
  assert.equal(piApp.DEFAULT_CONFIG.pathPrefix, '/api/v1')
  const piService = readFileSync(path.join(pkg('pi-web-service'), 'server', 'service.mjs'), 'utf8')
  assert.ok(piService.includes("'.pi', 'pi-web-service'"), 'pi service.mjs 数据目录应与引擎表一致')
})

test('resolvePackageDir：优先 node_modules 软链，回退 packages/ 源码目录', () => {
  const dir = resolvePackageDir('zcode-web-service')
  assert.ok(dir, 'zcode 包应可解析（workspace 软链或 packages/ 源码）')
  assert.ok(readFileSyncIfExists(path.join(dir, 'server', 'service.mjs')) !== null)
  const inst = installedPackage(engineById('zcode'))
  assert.ok(inst && /^\d+\.\d+\.\d+/.test(inst.version), `zcode 已安装版本号可读（got ${inst && inst.version}）`)
  assert.equal(resolvePackageDir('no-such-package-xyz'), null)
})

// ---------- 小工具 ----------
function readFileSyncIfExists(p) {
  try {
    return readFileSync(p, 'utf8')
  } catch {
    return null
  }
}
