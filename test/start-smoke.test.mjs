// start-smoke.test.mjs — start 冒烟：经启动器拉起导入的 zcode 包服务（随机端口 + 临时数据目录 +
// 指向不存在 CLI 的配置），读到 listening 行后发 SIGTERM，断言优雅退出码 0。
// 全程不联网、不触达真实 ZCode CLI（配置里 zcodeCli 指向不存在的路径，warmup 只会记 warn）。
import { spawn } from 'node:child_process'
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIN = path.join(ROOT, 'bin', 'agent-web-service.mjs')

test('start --engine zcode：listening 后 SIGTERM → 退出码 0', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'aws-start-smoke-'))
  const dataDir = path.join(tmp, 'data')
  await mkdir(dataDir, { recursive: true })
  const configPath = path.join(tmp, 'config.json')
  // 指向不存在的 CLI：保证绝不触达真实 agent CLI
  await writeFile(configPath, JSON.stringify({ zcodeCli: '/nonexistent/zcode.cjs' }), 'utf8')

  const child = spawn(process.execPath, [
    BIN, 'start', '--engine', 'zcode',
    '--port', '0',
    '--data-dir', dataDir,
    '--config', configPath,
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let output = ''
  const exitCode = await new Promise((resolve, reject) => {
    let sawListening = false
    let settled = false
    const done = (fn, arg) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn(arg)
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      done(reject, new Error(`30 秒内未完成启动-停止流程；输出：\n${output}`))
    }, 30000)
    child.on('error', (e) => done(reject, e))
    child.on('exit', (code) => {
      if (!sawListening) done(reject, new Error(`服务在 listening 之前退出（code=${code}）；输出：\n${output}`))
      // sawListening 之后：等待 SIGTERM 转发后的最终退出码（本 handler 只处理提前退出的异常路径）
    })
    const onData = (chunk) => {
      output += chunk.toString('utf8')
      if (sawListening || settled) return
      if (output.includes('listening')) {
        sawListening = true
        // 等 warmup 落定（不存在 CLI 的 warmup 失败只记 warn），避免在启动竞态窗口里发信号
        setTimeout(() => {
          // 收到 listening 后发 SIGTERM（经启动器转发给服务子进程），退出码应跟随子进程的优雅退出 0
          child.kill('SIGTERM')
          child.on('exit', (code) => done(resolve, code))
        }, 1200)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
  })

  assert.equal(exitCode, 0, `SIGTERM 后应优雅退出 0；输出：\n${output}`)
  assert.ok(output.includes('listening'), '启动器应透传服务的 listening 日志')
  assert.ok(output.includes('engine warmup failed'), '不存在 CLI 的 warmup 失败只应记 warn')
  assert.ok(output.includes('zcode-web-service'), '日志应来自 zcode-web-service')
  assert.ok(output.includes(dataDir), '日志应包含透传的 --data-dir')
})
