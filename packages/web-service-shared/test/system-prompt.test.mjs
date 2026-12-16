// 会话级 systemPrompt：存储、输入规范化与 REST 面（对齐 dsh-web-service@0.10.4）
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { RouterStub, sendJson } from './router-stub.mjs'
import {
  DEFAULT_MAX_SYSTEM_PROMPT_LENGTH,
  SessionSystemPromptStore,
  normalizeSystemPromptInput,
  resolveSessionSystemPromptInput,
} from '../src/system-prompt-store.mjs'
import { createSystemPromptService } from '../src/routes/system-prompt.mjs'

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wss-sysprompt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

// ---------- 输入规范化 ----------
test('normalizeSystemPromptInput: 未提供 / 非字符串 / 换行统一 / 空串清空 / 超长', () => {
  assert.deepEqual(normalizeSystemPromptInput(undefined), { ok: false, text: '', error: 'systemPrompt is required (string; empty string clears the appended prompt)', code: 'SYSTEM_PROMPT_REQUIRED' })
  assert.equal(normalizeSystemPromptInput(null).code, 'SYSTEM_PROMPT_REQUIRED')
  assert.equal(normalizeSystemPromptInput(123).code, 'SYSTEM_PROMPT_INVALID')
  assert.deepEqual(normalizeSystemPromptInput('  a\r\nb\rc  '), { ok: true, text: 'a\nb\nc' })
  assert.deepEqual(normalizeSystemPromptInput('   '), { ok: true, text: '' })
  const long = 'x'.repeat(DEFAULT_MAX_SYSTEM_PROMPT_LENGTH + 1)
  const r = normalizeSystemPromptInput(long)
  assert.equal(r.ok, false)
  assert.equal(r.code, 'SYSTEM_PROMPT_TOO_LONG')
  assert.equal(r.length, long.length)
  assert.equal(normalizeSystemPromptInput('x'.repeat(DEFAULT_MAX_SYSTEM_PROMPT_LENGTH)).ok, true)
})

test('resolveSessionSystemPromptInput: 别名等价、冲突拒绝、都未提供', () => {
  assert.deepEqual(resolveSessionSystemPromptInput({}), { provided: false, text: '' })
  assert.deepEqual(resolveSessionSystemPromptInput({ systemPrompt: ' hi ' }), { provided: true, text: 'hi' })
  assert.deepEqual(resolveSessionSystemPromptInput({ appendSystemPrompt: ' hi ' }), { provided: true, text: 'hi' })
  assert.deepEqual(resolveSessionSystemPromptInput({ systemPrompt: 'a', appendSystemPrompt: 'a' }), { provided: true, text: 'a' })
  assert.deepEqual(resolveSessionSystemPromptInput({ systemPrompt: 'a', appendSystemPrompt: 'b' }), {
    error: 'systemPrompt and appendSystemPrompt must match when both are provided', code: 'SYSTEM_PROMPT_CONFLICT',
  })
  assert.equal(resolveSessionSystemPromptInput({ systemPrompt: 7 }).code, 'SYSTEM_PROMPT_INVALID')
  assert.equal(resolveSessionSystemPromptInput({ systemPrompt: 'x'.repeat(11) }, 10).code, 'SYSTEM_PROMPT_TOO_LONG')
})

// ---------- 存储 ----------
test('SessionSystemPromptStore: set/get/status/readback/delete 落盘且原子', async (t) => {
  const dir = await tempDir(t)
  const store = new SessionSystemPromptStore({ dir })
  await store.ensureReady()
  assert.deepEqual(await store.status('s1'), { supported: false, hasSystemPrompt: false, systemPromptLength: 0 })
  assert.equal(await store.get('s1'), null)

  assert.equal(await store.set('s1', 'hello'), true)
  assert.equal(await store.get('s1'), 'hello')
  assert.equal(store.peek('s1'), 'hello')
  const st = await store.status('s1')
  assert.equal(st.hasSystemPrompt, true)
  assert.equal(st.systemPromptLength, 5)
  assert.equal(typeof st.updatedAt, 'number')
  assert.deepEqual(await store.readback('s1'), { ...st, systemPrompt: 'hello' })

  const onDisk = JSON.parse(await readFile(path.join(dir, 'session-system-prompts.json'), 'utf8'))
  assert.equal(onDisk.version, 1)
  assert.equal(onDisk.prompts.s1.text, 'hello')
  // 原子写不留临时文件
  assert.deepEqual((await readdir(dir)).filter(f => f.includes('.tmp-')), [])

  // 空串 = 清空
  assert.equal(await store.set('s1', ''), true)
  assert.equal(await store.get('s1'), null)
  assert.equal((await store.status('s1')).hasSystemPrompt, false)

  await store.set('s2', 'keep')
  await store.delete('s2')
  await store.delete('s2') // 幂等
  assert.equal(await store.get('s2'), null)

  store.markSupported(true)
  assert.equal(store.isSupported, true)
  assert.equal((await store.status('s2')).supported, true)
  assert.equal(store.maxLength, DEFAULT_MAX_SYSTEM_PROMPT_LENGTH)
})

test('SessionSystemPromptStore: 损坏文件隔离保留现场并按空表继续；非法条目被丢弃', async (t) => {
  const dir = await tempDir(t)
  const file = path.join(dir, 'session-system-prompts.json')
  await writeFile(file, '{ not json')
  const store = new SessionSystemPromptStore({ dir })
  await store.ensureReady()
  assert.equal(await store.get('x'), null)
  const quarantined = (await readdir(dir)).find(f => f.startsWith('session-system-prompts.json.corrupt-'))
  assert.ok(quarantined, 'corrupt file should be quarantined')

  await writeFile(file, JSON.stringify({ version: 1, prompts: { ok: { text: 'a', updatedAt: 5 }, bad: { text: '' }, worse: 'nope' } }))
  const store2 = new SessionSystemPromptStore({ dir })
  assert.equal(await store2.get('ok'), 'a')
  assert.equal(await store2.get('bad'), null)
  assert.equal(await store2.get('worse'), null)
})

test('SessionSystemPromptStore: 并发 set 串行化不丢更新；maxChars 可配', async (t) => {
  const dir = await tempDir(t)
  const store = new SessionSystemPromptStore({ dir, maxChars: 8 })
  assert.equal(store.maxLength, 8)
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.set(`s${i}`, `v${i}`)))
  const onDisk = JSON.parse(await readFile(path.join(dir, 'session-system-prompts.json'), 'utf8'))
  assert.equal(Object.keys(onDisk.prompts).length, 20)
})

// ---------- REST 面 ----------
function setup(dir, hooks = {}) {
  const applied = []
  const service = createSystemPromptService({
    dataDir: dir,
    sendJson,
    onApply: async (id, text) => { applied.push([id, text]); if (hooks.applyFails) throw new Error('restart failed') },
    ...hooks,
  })
  const router = new RouterStub()
  service.registerRoutes(router)
  return { service, router, applied }
}

test('routes: GET /sessions/:id/system-prompt 读回全文（未设置为 null）', async (t) => {
  const { service, router } = setup(await tempDir(t))
  await service.store.set('s1', 'native text')
  const r = await router.request('GET', '/sessions/s1/system-prompt')
  assert.equal(r.status, 200)
  assert.equal(r.payload.ok, true)
  assert.equal(r.payload.data.systemPrompt, 'native text')
  assert.equal(r.payload.data.hasSystemPrompt, true)
  assert.equal(r.payload.data.systemPromptLength, 11)
  assert.equal(typeof r.payload.timestamp, 'number')
  const empty = await router.request('GET', '/sessions/none/system-prompt')
  assert.equal(empty.payload.data.systemPrompt, null)
})

test('routes: PUT 更新/清空 + 全部 400 错误码 + PERSIST_FAILED', async (t) => {
  const { service, router, applied } = setup(await tempDir(t))
  service.store.markSupported(true)
  let r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { systemPrompt: ' v1 ' } })
  assert.equal(r.status, 200)
  assert.deepEqual(r.payload.data, { supported: true, hasSystemPrompt: true, systemPromptLength: 2, updatedAt: r.payload.data.updatedAt, applied: true, cleared: false })
  assert.deepEqual(applied, [['s1', 'v1']])

  // '' = 清空
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { appendSystemPrompt: '' } })
  assert.equal(r.status, 200)
  assert.equal(r.payload.data.cleared, true)
  assert.equal(r.payload.data.hasSystemPrompt, false)
  assert.equal(await service.store.get('s1'), null)

  // 未提供 → SYSTEM_PROMPT_REQUIRED
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: {} })
  assert.equal(r.status, 400)
  assert.equal(r.payload.code, 'SYSTEM_PROMPT_REQUIRED')
  // 别名冲突
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { systemPrompt: 'a', appendSystemPrompt: 'b' } })
  assert.equal(r.payload.code, 'SYSTEM_PROMPT_CONFLICT')
  // 非字符串
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { systemPrompt: ['x'] } })
  assert.equal(r.payload.code, 'SYSTEM_PROMPT_INVALID')
  // 超长
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { systemPrompt: 'x'.repeat(DEFAULT_MAX_SYSTEM_PROMPT_LENGTH + 1) } })
  assert.equal(r.payload.code, 'SYSTEM_PROMPT_TOO_LONG')
  // 落盘失败 → 500 PERSIST_FAILED
  service.store.persist = async () => false
  r = await router.request('PUT', '/sessions/s1/system-prompt', { body: { systemPrompt: 'will fail' } })
  assert.equal(r.status, 500)
  assert.equal(r.payload.code, 'PERSIST_FAILED')
})

test('routes: applyOnCreate 与宿主能力位（supported=false 仍落盘、applied=false + reason）', async (t) => {
  const dir = await tempDir(t)
  // 不支持原生注入的宿主
  const a = setup(dir)
  const parsed = a.service.parseCreateInput({ systemPrompt: ' stored ' })
  assert.deepEqual(parsed, { provided: true, text: 'stored' })
  const out = await a.service.applyOnCreate('s1', parsed)
  assert.equal(out.systemPromptApplied, false)
  assert.deepEqual(out.systemPrompt, {
    supported: false, applied: false, hasSystemPrompt: true, systemPromptLength: 6, // "stored" = 6 chars
    reason: 'host systemPrompt registry unavailable; prompt stored and will apply when the node supports it',
  })
  assert.equal(await a.service.store.get('s1'), 'stored')
  assert.deepEqual(a.applied, [])

  // 未提供：不设置
  const none = await a.service.applyOnCreate('s2', a.service.parseCreateInput({}))
  assert.equal(none.systemPromptApplied, false)
  assert.equal(none.systemPrompt.hasSystemPrompt, false)
  assert.equal('reason' in none.systemPrompt, true)

  // 入参非法：交由调用方回 400
  assert.equal('error' in a.service.parseCreateInput({ systemPrompt: 1 }), true)

  // 支持原生注入的宿主：onApply 被调，applied=true；apply 抛错 → applied=false + reason
  const b = setup(await tempDir(t))
  b.service.store.markSupported(true)
  const ok = await b.service.applyOnCreate('s9', b.service.parseCreateInput({ systemPrompt: 'x' }))
  assert.equal(ok.systemPromptApplied, true)
  assert.equal(ok.systemPrompt.supported, true)
  assert.deepEqual(b.applied, [['s9', 'x']])

  const c = setup(await tempDir(t), { applyFails: true })
  c.service.store.markSupported(true)
  const failed = await c.service.applyOnCreate('s9', c.service.parseCreateInput({ systemPrompt: 'x' }))
  assert.equal(failed.systemPromptApplied, false)
  assert.equal(failed.systemPrompt.applied, false)
  assert.equal(failed.systemPrompt.reason, 'restart failed')
})

test('routes: purge 幂等清理并触发 onDelete；status 只回元数据', async (t) => {
  const deleted = []
  const { service } = setup(await tempDir(t), { onDelete: async id => { deleted.push(id) } })
  await service.store.set('s1', 'x')
  const st = await service.status('s1')
  assert.equal(st.hasSystemPrompt, true)
  assert.equal('text' in st, false)
  await service.purge('s1')
  await service.purge('s1') // 幂等：每次都触发宿主钩子（宿主自行保证幂等）
  assert.equal(await service.store.get('s1'), null)
  assert.deepEqual(deleted, ['s1', 's1'])
})
