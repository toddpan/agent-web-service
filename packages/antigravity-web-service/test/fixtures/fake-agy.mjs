#!/usr/bin/env node
// fixtures/fake-agy.mjs — 离线假 agy（单测驱动真实 AntigravityEngine；契约同 engine.mjs 文件头）：
//   - `fake-agy.mjs models`                    → tab 分隔模型清单（两行）
//   - `fake-agy.mjs plugin list --json`        → JSON 数组（一个假插件对象）
//   - `fake-agy.mjs --input-format stream-json …`
//     → init / step_update / result NDJSON；stdin 每行一个 user 事件，逐轮应答
//
// 场景脚本（env FAKE_AGY_SCRIPT，缺省 normal）：
//   normal   文本流（两段 delta）+ usage + result SUCCESS
//   tool     agent_response → read_file 工具 ACTIVE/DONE → 再文本流 → result SUCCESS
//   error    result ERROR（error 消息 fake failure）
//   stall    user_input DONE 后无任何输出（停滞看门狗用例）
//   crash    init 后立即 exit 1（stderr fake crash）（进程崩溃复活用例）
//   slowinit init 延迟 300ms（启动时序用例）
//
// 观测通道（测试断言 spawn 旗标用）：env FAKE_AGY_ARGS_FILE 存在则把 argv JSON 写入该文件；
// env FAKE_AGY_CONV_FILE 存在则把本次 conversation id 写入。
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'

const argv = process.argv.slice(2)
const sleep = ms => new Promise(r => setTimeout(r, ms))

// ---- 子命令：models / plugin list --json ------------------------------------
// node --test 会把 test/** 下的 .mjs 都当测试文件拉起（不带子命令）：立即退出防挂住
if (argv[0] !== 'models' && !(argv[0] === 'plugin' && argv[1] === 'list') && !argv.includes('--input-format')) {
  process.exit(0)
}
if (argv[0] === 'models') {
  console.log('Fetching available models...')
  console.log('fake-model-low\tFake Model (Low)')
  console.log('fake-model-high\tFake Model (High)')
  process.exit(0)
}
if (argv[0] === 'plugin' && argv[1] === 'list') {
  console.log(JSON.stringify([{ name: 'fake-plugin', version: '0.1.0', path: '/tmp/fake-plugin' }]))
  process.exit(0)
}

// ---- stream-json 主模式 -------------------------------------------------------
const script = process.env.FAKE_AGY_SCRIPT || 'normal'
const flagOf = name => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}
const resumeId = flagOf('--conversation')
const convId = resumeId || randomUUID()

if (process.env.FAKE_AGY_ARGS_FILE) {
  try { writeFileSync(process.env.FAKE_AGY_ARGS_FILE, JSON.stringify(argv), 'utf-8') } catch { /* 测试目录不可写则跳过 */ }
}
if (process.env.FAKE_AGY_CONV_FILE) {
  try { writeFileSync(process.env.FAKE_AGY_CONV_FILE, convId, 'utf-8') } catch { /* 同上 */ }
}

let stepIndex = 0
const emit = obj => process.stdout.write(JSON.stringify(obj) + '\n')
const convField = () => ({ conversation_id: convId })

const say = async text => {
  emit({ event: 'step_update', step_update: { ...convField(), step_index: ++stepIndex, state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(0, 5) } })
  await sleep(20)
  emit({ event: 'step_update', step_update: { ...convField(), step_index: stepIndex, state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(5) } })
  emit({
    event: 'step_update',
    step_update: {
      ...convField(), step_index: stepIndex, state: 'DONE', step_type: 'agent_response', text_delta: '\n',
      duration_seconds: 0.4, usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 2, cache_read_tokens: 0, total_tokens: 110 },
    },
  })
}

const runTurn = async prompt => {
  emit({ event: 'step_update', step_update: { ...convField(), step_index: ++stepIndex, state: 'DONE', step_type: 'user_input' } })
  if (script === 'error') {
    emit({ event: 'result', result: { ...convField(), status: 'ERROR', error: 'fake failure', response: '', duration_seconds: 0.2, num_turns: 1, usage: { input_tokens: 10, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 10 } } })
    return
  }
  if (script === 'tool') {
    emit({ event: 'step_update', step_update: { ...convField(), step_index: ++stepIndex, state: 'DONE', step_type: 'agent_response', duration_seconds: 0.3, usage: { input_tokens: 50, output_tokens: 5, thinking_tokens: 1, cache_read_tokens: 0, total_tokens: 55 } } })
    emit({ event: 'step_update', step_update: { ...convField(), step_index: ++stepIndex, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/tmp/x' } } } })
    await sleep(20)
    emit({ event: 'step_update', step_update: { ...convField(), step_index: stepIndex, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.1, tool_info: { name: 'read_file', parameters: { Path: '/tmp/x' }, output: '1 lines, 2 bytes' } } })
    await say(`saw ${prompt}`.slice(0, 40))
    emit({ event: 'result', result: { ...convField(), status: 'SUCCESS', response: `saw ${prompt}`, duration_seconds: 1.0, num_turns: 1, usage: { input_tokens: 150, output_tokens: 15, thinking_tokens: 3, cache_read_tokens: 0, total_tokens: 165 } } })
    return
  }
  if (script === 'stall') return // 只收 user_input，之后静默（停滞看门狗收口）
  // normal（缺省）
  await say(`Hello from fake agy ${prompt}`.slice(0, 60))
  emit({ event: 'result', result: { ...convField(), status: 'SUCCESS', response: `Hello from fake agy ${prompt}`.slice(0, 60), duration_seconds: 0.6, num_turns: 1, usage: { input_tokens: 100, output_tokens: 10, thinking_tokens: 2, cache_read_tokens: 0, total_tokens: 110 } } })
}

const boot = async () => {
  if (script === 'slowinit') await sleep(300)
  emit({
    event: 'init',
    conversation_id: convId,
    init: { cwd: process.cwd(), tools: ['read_file', 'write_to_file', 'run_command'], permission_mode: process.argv.includes('--dangerously-skip-permissions') ? 'always-proceed' : 'request-review' },
  })
  if (script === 'crash') {
    console.error('fake crash')
    process.exit(1)
  }
}

const rl = createInterface({ input: process.stdin, terminal: false })
rl.on('line', line => {
  const t = line.trim()
  if (!t) return
  let obj
  try { obj = JSON.parse(t) } catch { return }
  if (obj?.event === 'user') {
    const content = typeof obj.message?.content === 'string' ? obj.message.content : 'x'
    runTurn(content).catch(() => {})
  }
})
rl.on('close', () => process.exit(0)) // stdin 收口 = 正常结束（契约：exit 0）

process.on('SIGINT', () => {
  // 契约：SIGINT → result INTERRUPTED + 退出（等 stdout 刷盘后再退，防 process.exit 截断）
  emit({ event: 'result', result: { ...convField(), status: 'INTERRUPTED', response: '', duration_seconds: 0.1, num_turns: 1 } })
  setTimeout(() => process.exit(0), 50)
})
process.on('SIGTERM', () => process.exit(0))

boot().catch(() => process.exit(1))
