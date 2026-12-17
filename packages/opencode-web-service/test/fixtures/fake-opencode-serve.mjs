#!/usr/bin/env -S node
// fixtures/fake-opencode-serve.mjs — 假 `opencode serve`（HTTP + SSE），离线单测用。
//
// 被 node --test 当作测试文件发现执行时立即退出（Node 会把 test/ 下所有 .mjs 都当测试文件）。
// 区分方式不用 NODE_TEST_CONTEXT（环境变量会被测试进程 spawn 的子进程继承，引擎拉起本夹具时也在），
// 而看 argv：引擎 spawn 时固定带 'serve' 参数；测试运行器直接执行本文件时没有任何参数。
if (!process.argv.includes('serve')) process.exit(0)
//
// 对齐 opencode 1.19.6 的真实线协议（见 server/engine.mjs 头注释）：
//   - 口令：OPENCODE_SERVER_PASSWORD，全部端点要求 Basic "opencode:<口令>"（401 {"_tag":"UnauthorizedError"}）
//   - 响应包一层 {data: …}；错误体 {"_tag":"NotFoundError","message":"Session not found: ses_…"}
//   - 事件：GET /api/event SSE，帧 `data: {id,type,data}\n\n`（无 event: 名）
//
// 实现端点（引擎用到的最小面）：
//   GET /api/health、/global/health、/api/event
//   POST /api/session、GET /api/session、GET /api/session/{id}、PATCH /session/{id}、DELETE /session/{id}
//   POST /api/session/{id}/prompt、POST /session/{id}/message（旧面）、interrupt、agent、model、compact
//   GET /session/status、/session/{id}/todo
//   GET /api/model、/api/provider、/config
//   GET/POST question 与 permission 挂起端点
//
// 行为脚本（环境变量控制）：
//   FAKE_OPENCODE_SCRIPT=stall    —— prompt 受理后不发任何事件（验证停滞看门狗）
//   FAKE_OPENCODE_SCRIPT=crash    —— 监听后 ~80ms 退出 code=1（验证引擎崩溃记录与重启）
//   FAKE_OPENCODE_SCRIPT=slowinit —— /api/health 前 200ms 不就绪（验证启动轮询）
//   FAKE_OPENCODE_SCRIPT=hang     —— GET /api/model 永不应答（验证请求超时）
//   默认(full)                    —— prompt 播完整一轮 session.next.* 事件流；
//                                    回合中段发 question.v2.asked，等 REST 答复后继续
//   （旧面 message 端点固定播 message.* 事件族并回最终 assistant 消息，不走脚本开关）
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

const SCRIPT = process.env.FAKE_OPENCODE_SCRIPT || ''
const PASSWORD = process.env.OPENCODE_SERVER_PASSWORD || ''
const AUTH = 'Basic ' + Buffer.from(`opencode:${PASSWORD}`).toString('base64')

// ---------- 状态 ----------
let nextMsgId = 100
const sessions = new Map() // sesId -> {id, title, agent, model, time:{created,updated,archived}, todos, playing}
const pendingQuestions = new Map() // rid -> {sessionID, resolve}
const pendingPermissions = new Map() // rid -> {sessionID, resolve}
const subscribers = new Set() // SSE res 集合
let evId = 0

const sleep = ms => new Promise(r => setTimeout(r, ms))

/** 向全局事件流广播一帧（与真实 opencode 帧格式一致） */
function emit(type, data) {
  const frame = `data: ${JSON.stringify({ id: String(++evId), type, data, timestamp: Date.now() })}\n\n`
  for (const res of subscribers) {
    try { res.write(frame) } catch { /* 断开的订阅者 */ }
  }
}

function sessionInfo(s) {
  return {
    id: s.id,
    projectID: 'proj_fake',
    title: s.title,
    agent: s.agent,
    ...(s.model ? { model: s.model } : {}),
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { ...s.time },
    location: { directory: s.directory },
  }
}

// ---------- 回合播放 ----------

/** 新面回合：session.next.* 事件族（默认脚本；permission 脚本把提问窗口换成审批窗口） */
async function playTurn(s, text) {
  s.playing = true
  emit('session.status', { sessionID: s.id, status: { type: 'busy' } })
  emit('session.next.prompt.admitted', { sessionID: s.id, messageID: `msg_u_${++nextMsgId}`, prompt: { text }, delivery: 'steer' })
  if (SCRIPT === 'stall') return // 受理后挂死：看门狗/中断负责收口
  emit('session.next.step.started', { sessionID: s.id, assistantMessageID: 'asst_1', agent: s.agent || 'build', model: { providerID: 'fake-gateway', id: 'fake-gpt' } })
  for (const chunk of ['Hello', ' from', ' fake', ' opencode']) {
    emit('session.next.text.delta', { sessionID: s.id, textID: 't1', delta: chunk })
    await sleep(4)
  }
  emit('session.next.tool.called', { sessionID: s.id, callID: 'call_1', tool: 'bash', input: { command: 'echo hi' } })
  await sleep(4)
  if (SCRIPT === 'permission') {
    // 审批窗口：等 REST 审批答复（accept/decline）后继续（上限 3s 兜底）
    emit('permission.v2.asked', { id: 'per_1', sessionID: s.id, action: 'bash', resources: ['echo hi'], metadata: { description: '执行 echo hi' }, source: 'bash' })
    await new Promise(resolve => {
      pendingPermissions.set('per_1', { sessionID: s.id, resolve })
      setTimeout(resolve, 3000).unref?.()
    })
  } else {
    // 提问窗口：等 REST 答复 / 拒绝 / 引擎侧超时自动拒绝（上限 3s 兜底）
    emit('question.v2.asked', { id: 'que_1', sessionID: s.id, questions: [{ question: '继续吗？', header: 'Confirm', options: [{ label: 'Yes', description: 'go' }, { label: 'No', description: 'stop' }], multiple: false, custom: false }], tool: { callID: 'call_1' } })
    await new Promise(resolve => {
      pendingQuestions.set('que_1', { sessionID: s.id, resolve })
      setTimeout(resolve, 3000).unref?.()
    })
  }
  emit('session.next.tool.success', { sessionID: s.id, callID: 'call_1', content: [{ type: 'text', text: 'hi\n' }], structured: { exitCode: 0 } })
  emit('session.next.step.ended', { sessionID: s.id, assistantMessageID: 'asst_1', finish: 'stop', cost: 0.01, tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40, write: 0 } } })
  s.playing = false
  s.time.updated = Date.now()
  emit('session.status', { sessionID: s.id, status: { type: 'idle' } })
  emit('session.idle', { sessionID: s.id })
}

/** 旧面回合：message.* 事件族 + 响应体为最终 assistant 消息 */
async function playLegacy(s, text) {
  s.playing = true
  emit('message.updated', { sessionID: s.id, info: { id: `msg_u_${++nextMsgId}`, role: 'user', time: { created: Date.now() } } })
  emit('message.updated', { sessionID: s.id, info: { id: 'msg_a_1', role: 'assistant', time: { created: Date.now() } } })
  emit('message.part.updated', { sessionID: s.id, part: { id: 'p_tool', messageID: 'msg_a_1', type: 'tool', callID: 'call_l1', tool: 'bash', state: { status: 'running', input: { command: 'echo hi' } } }, time: Date.now() })
  await sleep(4)
  emit('message.part.updated', { sessionID: s.id, part: { id: 'p_tool', messageID: 'msg_a_1', type: 'tool', callID: 'call_l1', tool: 'bash', state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi\n' } }, time: Date.now() })
  emit('message.part.updated', { sessionID: s.id, part: { id: 'p_text', messageID: 'msg_a_1', type: 'text', text: '', state: { status: 'pending' } }, time: Date.now() })
  for (const chunk of ['Hello', ' from fake opencode']) {
    emit('message.part.delta', { sessionID: s.id, messageID: 'msg_a_1', partID: 'p_text', field: 'text', delta: chunk })
    await sleep(4)
  }
  const full = 'Hello from fake opencode'
  emit('message.part.updated', { sessionID: s.id, part: { id: 'p_text', messageID: 'msg_a_1', type: 'text', text: full, state: { status: 'completed' } }, time: Date.now() })
  s.playing = false
  s.time.updated = Date.now()
  emit('session.idle', { sessionID: s.id })
  return {
    info: { id: 'msg_a_1', role: 'assistant', tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 40, write: 0 } }, cost: 0.01, time: { created: Date.now(), completed: Date.now() } },
    parts: [{ id: 'p_text', messageID: 'msg_a_1', type: 'text', text: full }],
  }
}

// ---------- HTTP 服务 ----------

function readBody(req) {
  return new Promise(resolve => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve(undefined)
      try { resolve(JSON.parse(raw)) } catch { resolve(undefined) }
    })
    req.on('error', () => resolve(undefined))
  })
}

const server = createServer(async (req, res) => {
  // 口令校验：全部端点（真实 opencode 连 /doc 都要求）
  if (req.headers.authorization !== AUTH) {
    res.statusCode = 401
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ _tag: 'UnauthorizedError', message: 'Invalid credentials' }))
    return
  }
  const url = new URL(req.url, 'http://127.0.0.1')
  const p = url.pathname
  const body = ['POST', 'PATCH', 'PUT'].includes(req.method) ? await readBody(req) : undefined
  const json = (code, data) => {
    res.statusCode = code
    res.setHeader('Content-Type', 'application/json')
    res.end(data === undefined ? '' : JSON.stringify(data))
  }
  const notFound = what => json(404, { _tag: 'NotFoundError', message: `Session not found: ${what}` })
  const sesOf = () => sessions.get(p.match(/ses_[\w-]+/)?.[0] || '')

  // ----- 健康与版本 -----
  if (req.method === 'GET' && p === '/api/health') {
    if (SCRIPT === 'slowinit') await sleep(200)
    return json(200, { healthy: true })
  }
  if (req.method === 'GET' && p === '/global/health') return json(200, { healthy: true, version: '1.19.6-fake' })

  // ----- 全局事件流（SSE）-----
  if (req.method === 'GET' && p === '/api/event') {
    res.statusCode = 200
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.write(': connected\n\n')
    subscribers.add(res)
    req.on('close', () => subscribers.delete(res))
    return
  }

  // ----- 会话 CRUD -----
  if (req.method === 'POST' && p === '/api/session') {
    const id = `ses_${randomUUID().slice(0, 12)}`
    const s = {
      id,
      title: '',
      agent: body?.agent,
      model: body?.model ? { providerID: body.model.providerID, id: body.model.id, ...(body.model.variant ? { variant: body.model.variant } : {}) } : undefined,
      directory: body?.location?.directory,
      time: { created: Date.now(), updated: Date.now() },
      todos: [],
      playing: false,
    }
    sessions.set(id, s)
    emit('session.created', { sessionID: id, info: sessionInfo(s) })
    return json(200, { data: sessionInfo(s) })
  }
  if (req.method === 'GET' && p === '/api/session') {
    const list = [...sessions.values()].sort((a, b) => b.time.updated - a.time.updated)
    return json(200, { data: list.map(sessionInfo), cursor: null })
  }
  if (req.method === 'GET' && /^\/api\/session\/ses_/.test(p)) {
    const s = sesOf()
    return s ? json(200, { data: sessionInfo(s) }) : notFound(p.split('/').pop())
  }
  if (req.method === 'PATCH' && /^\/session\/ses_/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/').pop())
    if (typeof body?.title === 'string') { s.title = body.title; emit('session.updated', { sessionID: s.id, info: sessionInfo(s) }) }
    if (body?.time && 'archived' in body.time) { s.time.archived = body.time.archived; emit('session.updated', { sessionID: s.id, info: sessionInfo(s) }) }
    return json(200, { data: sessionInfo(s) })
  }
  if (req.method === 'DELETE' && /^\/session\/ses_/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/').pop())
    sessions.delete(s.id)
    emit('session.deleted', { sessionID: s.id, info: sessionInfo(s) })
    return json(200, true)
  }

  // ----- 回合 -----
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/prompt$/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/')[3])
    playTurn(s, body?.prompt?.text || '').catch(() => {})
    return json(200, { data: { id: `msg_admit_${++nextMsgId}`, sessionID: s.id, prompt: { text: body?.prompt?.text || '' }, delivery: 'steer', admittedSeq: ++nextMsgId } })
  }
  if (req.method === 'POST' && /^\/session\/ses_[\w-]+\/message$/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/').pop())
    const result = await playLegacy(s, (body?.parts || []).map(x => x?.text).filter(Boolean).join(''))
    return json(200, result)
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/interrupt$/.test(p)) {
    const s = sesOf()
    if (s?.playing) {
      s.playing = false
      emit('session.status', { sessionID: s.id, status: { type: 'idle' } })
      emit('session.idle', { sessionID: s.id })
    }
    return json(204)
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/agent$/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/')[3])
    s.agent = body?.agent || s.agent
    emit('session.next.agent.switched', { sessionID: s.id, agent: s.agent })
    return json(204)
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/model$/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/')[3])
    s.model = { providerID: body?.model?.providerID, id: body?.model?.id, ...(body?.model?.variant && body.model.variant !== 'default' ? { variant: body.model.variant } : {}) }
    emit('session.next.model.switched', { sessionID: s.id, model: s.model })
    return json(204)
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/compact$/.test(p)) {
    const s = sesOf()
    if (!s) return notFound(p.split('/')[3])
    setTimeout(() => emit('session.compacted', { sessionID: s.id }), 30)
    return json(204)
  }

  // ----- 状态 / todo -----
  if (req.method === 'GET' && p === '/session/status') {
    const out = {}
    for (const s of sessions.values()) out[s.id] = s.playing ? { busy: true } : {}
    return json(200, out)
  }
  if (req.method === 'GET' && /^\/session\/ses_[\w-]+\/todo$/.test(p)) {
    const s = sesOf()
    return json(200, s?.todos || [])
  }

  // ----- 模型 / 提供方 / 配置 -----
  if (req.method === 'GET' && p === '/api/model') {
    if (SCRIPT === 'hang') return // 永不应答：请求超时用例
    return json(200, {
      data: [
        { id: 'fake-gpt', providerID: 'fake-gateway', name: 'Fake GPT', enabled: true, variants: [{ id: 'medium' }, { id: 'high' }], limit: { context: 128000 } },
        { id: 'fake-mini', providerID: 'fake-gateway', name: 'Fake Mini', enabled: true, variants: [], limit: { context: 32000 } },
      ],
    })
  }
  if (req.method === 'GET' && p === '/api/provider') {
    return json(200, { data: [{ id: 'fake-gateway', name: 'Fake Gateway' }] })
  }
  if (req.method === 'GET' && p === '/config') {
    return json(200, { plugin: ['file:///tmp/fake-plugins/fake-local.js', 'fake-npm-pkg@1.0.0'], model: 'fake-gateway/fake-gpt', mcp: {} })
  }

  // ----- 提问 / 审批挂起端点 -----
  if (req.method === 'GET' && /^\/api\/session\/ses_[\w-]+\/question$/.test(p)) {
    const sid = p.split('/')[3]
    const data = [...pendingQuestions.entries()].filter(([, q]) => q.sessionID === sid).map(([id]) => ({ id, sessionID: sid }))
    return json(200, { data })
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/question\/que_[\w-]+\/(reply|reject)$/.test(p)) {
    const rid = p.split('/')[5]
    const q = pendingQuestions.get(rid)
    if (!q) return json(404, { _tag: 'NotFoundError', message: 'question not found' })
    pendingQuestions.delete(rid)
    emit(p.endsWith('/reject') ? 'question.v2.rejected' : 'question.v2.replied', { sessionID: q.sessionID, requestID: rid })
    q.resolve()
    return json(204)
  }
  if (req.method === 'GET' && /^\/api\/session\/ses_[\w-]+\/permission$/.test(p)) {
    const sid = p.split('/')[3]
    const data = [...pendingPermissions.entries()].filter(([, q]) => q.sessionID === sid).map(([id]) => ({ id, sessionID: sid }))
    return json(200, { data })
  }
  if (req.method === 'POST' && /^\/api\/session\/ses_[\w-]+\/permission\/per_[\w-]+\/reply$/.test(p)) {
    const rid = p.split('/')[5]
    const q = pendingPermissions.get(rid)
    if (!q) return json(404, { _tag: 'NotFoundError', message: 'permission not found' })
    pendingPermissions.delete(rid)
    emit('permission.v2.replied', { sessionID: q.sessionID, requestID: rid, reply: body?.reply })
    q.resolve()
    return json(204)
  }

  res.statusCode = 404
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify({ _tag: 'NotFoundError', message: `no route: ${req.method} ${p}` }))
})

// ----- 监听：与真实 opencode 一致，打印监听地址（引擎以打印的端口为准） -----
const portArg = process.argv[process.argv.indexOf('--port') + 1] || '0'
const hostArg = process.argv[process.argv.indexOf('--hostname') + 1] || '127.0.0.1'
server.listen(Number(portArg), hostArg, () => {
  const { port } = server.address()
  process.stdout.write(`opencode server listening on http://${hostArg}:${port}\n`)
  if (SCRIPT === 'crash') setTimeout(() => process.exit(1), 80)
})
