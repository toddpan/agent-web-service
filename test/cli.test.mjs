// cli.test.mjs — 启动器 CLI 行为：help/version/engines 输出、未知引擎退出码、dsh 提示非零退出
// 全部只读（engines 只做 --version 级探测），不联网、不启动真实 agent CLI、不做模型回合。
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agent-web-service.mjs')

function runCli(args, timeoutMs = 30000) {
  const r = spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  })
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' }
}

test('help：输出命令表（无参 / help / --help 一致）', () => {
  for (const args of [[], ['help'], ['--help']]) {
    const r = runCli(args)
    assert.equal(r.code, 0, `help 退出码（args=${JSON.stringify(args)}）`)
    for (const keyword of ['engines', 'start', 'status', 'onenat', 'contract', 'check', 'sync', 'version']) {
      assert.ok(r.stdout.includes(keyword), `help 应包含 ${keyword}`)
    }
  }
})

test('version：输出 agent-web-service vX.Y.Z', () => {
  for (const args of [['version'], ['--version']]) {
    const r = runCli(args)
    assert.equal(r.code, 0)
    assert.match(r.stdout.trim(), /^agent-web-service v\d+\.\d+\.\d+/)
  }
})

test('engines：列出全部引擎与关键字段', () => {
  const r = runCli(['engines'])
  assert.equal(r.code, 0)
  for (const id of ['zcode', 'claude-code', 'codex', 'pi', 'opencode', 'antigravity', 'dsh']) {
    assert.ok(r.stdout.includes(`■ ${id}`), `engines 应列出 ${id}`)
  }
  assert.ok(r.stdout.includes('3081'), '应展示 zcode 默认端口 3081')
  assert.ok(r.stdout.includes('3082'), '应展示 claude-code 默认端口 3082')
  assert.ok(r.stdout.includes('zcode-onenat'), '应展示 onenat CLI 名')
  assert.ok(r.stdout.includes('DSH'), '应说明 dsh 宿主')
  assert.ok(r.stdout.includes('插件形态'), 'dsh 应标注插件形态')
})

test('start --engine nope：未知引擎 → 退出码 2 + 中文提示', () => {
  const r = runCli(['start', '--engine', 'nope'])
  assert.equal(r.code, 2)
  const text = r.stdout + r.stderr
  assert.ok(/未知引擎|可用引擎/.test(text), '应给出未知引擎/可用引擎提示')
})

test('start --engine dsh：插件形态不能 start → 非零 + 提示安装方式', () => {
  const r = runCli(['start', '--engine', 'dsh'])
  assert.notEqual(r.code, 0)
  assert.notEqual(r.code, 2, 'dsh 是已知引擎，不应报「未知引擎」的退出码 2')
  const text = r.stdout + r.stderr
  assert.ok(/DSH|插件/.test(text), '应提示 DSH 插件形态')
  assert.ok(/INSTALL\.md|dsh plugin/.test(text), '应给出安装指引')
})

test('onenat dsh login：非零退出并给出提示', () => {
  const r = runCli(['onenat', 'dsh', 'login'])
  assert.notEqual(r.code, 0)
  const text = r.stdout + r.stderr
  assert.ok(/DSH|插件|dsh-onenat/.test(text), '应提示 dsh 的 oneNat CLI 归属（插件形态）')
})

test('onenat 缺引擎参数：走节点级登录，不再按「未知引擎」退出码 2 报错', () => {
  // v0.4.0（b413224）起 `onenat` 无参数等价于 `onenat login`（节点级单隧道绑定，进入登录流程），
  // 旧断言「缺引擎参数 → 退出码 2」与该已发布行为冲突：联网时挂在设备码授权等待、离线时非 2 退出，
  // 全量套件在 v0.4.0 后任何环境都红。改为锁定新语义：短超时内退出（或被超时杀掉）但绝不命中
  // 「未知引擎」分支（退出码 2 且报「未知引擎」）。
  const r = runCli(['onenat'], 8000)
  const isUnknownEngine = r.code === 2 && /未知引擎/.test(r.stdout + r.stderr)
  assert.ok(!isUnknownEngine, '无参数不应触发「未知引擎」报错')
})

test('onenat nope status：未知引擎 → 退出码 2', () => {
  const r = runCli(['onenat', 'nope', 'status'])
  assert.equal(r.code, 2)
})

test('status：只读探测 /healthz，正常退出（运行与否都算探测成功）', () => {
  const r = runCli(['status'], 30000)
  assert.equal(r.code, 0)
  assert.ok(r.stdout.includes('zcode'), 'status 应覆盖 zcode')
  assert.ok(r.stdout.includes('claude-code'), 'status 应覆盖 claude-code')
})
