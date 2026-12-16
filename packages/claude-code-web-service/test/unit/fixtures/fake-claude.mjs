// fake-claude.mjs — 单元测试用假 claude CLI（stream-json 协议的最小实现）。
// 只能经 sh 包装脚本（FAKE_CLAUDE_ACTIVE=1）启动；node --test 会把 test/ 下所有 .mjs
// 当测试文件执行（Node 26），未带标记加载时静默退出（与 test/contract/run.mjs 同一约定）。
import { writeFileSync } from 'node:fs'

if (!process.env.FAKE_CLAUDE_ACTIVE) process.exit(0)

const argv = process.argv.slice(2)
if (process.env.FAKE_CLAUDE_SPY) {
  try { writeFileSync(process.env.FAKE_CLAUDE_SPY, JSON.stringify(argv), 'utf-8') } catch { /* 尽力而为 */ }
}

const resumeIdx = argv.indexOf('--resume')
const resumeId = resumeIdx >= 0 ? argv[resumeIdx + 1] : null
const claudeId = resumeId || `fake-claude-${Math.random().toString(36).slice(2, 10)}`

const send = (obj) => { try { process.stdout.write(JSON.stringify(obj) + '\n') } catch { /* gone */ } }

send({ type: 'system', subtype: 'init', session_id: claudeId, model: 'fake-model', permissionMode: argv.includes('--permission-mode') ? argv[argv.indexOf('--permission-mode') + 1] : 'default' })

let buf = ''
process.stdin.setEncoding('utf-8')
process.stdin.on('data', d => {
  buf += d
  let idx
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    let v
    try { v = JSON.parse(line) } catch { continue }
    if (v.type === 'user' && v.message) {
      const text = typeof v.message.content === 'string' ? v.message.content : '(parts)'
      send({ type: 'assistant', message: { content: [{ type: 'text', text: `echo:${text}` }] } })
      send({ type: 'result', subtype: 'success', result: `echo:${text}`, usage: { input_tokens: 1, output_tokens: 1 }, duration_ms: 1, num_turns: 1 })
    } else if (v.type === 'control_request' && v.request_id) {
      // set_model / set_permission_mode / interrupt 等一律应答成功
      send({ type: 'control_response', response: { subtype: 'success', request_id: v.request_id, response: {} } })
    }
  }
})
process.stdin.on('end', () => process.exit(0))
process.on('SIGTERM', () => process.exit(0))
