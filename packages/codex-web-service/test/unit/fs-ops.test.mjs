// unit/fs-ops.test.mjs — 文件操作 v2（fs-ops 契约扩展 0.11.0）单测：
//  1. 纯函数：globToRegex / parseUnifiedDiff / applyHunks / crc32 / buildZip / buildTarGz；
//  2. 端到端：真实 HTTP 服务器 + 真实文件系统，覆盖 move/copy/rename/stat/tree/edit/patch/
//     append/write(If-Match)/batch/archive/head/tail、dryRun、Idempotency-Key 幂等重试、
//     /fs/download 字节区间读（offset/length + Range 头）与错误码（404/409/412/415/416/422）。
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'

/** 最小 zip 读取器（本实现 stored 不压缩：跳过 local header 直接取字面量数据） */
function parseZipEntries(buf) {
  const files = {}
  let off = 0
  while (off + 4 <= buf.length && buf.readUInt32LE(off) === 0x04034b50) {
    const nameLen = buf.readUInt16LE(off + 26)
    const extraLen = buf.readUInt16LE(off + 28)
    const size = buf.readUInt32LE(off + 18)
    const name = buf.slice(off + 30, off + 30 + nameLen).toString('utf8')
    if (!name.endsWith('/')) files[name] = buf.slice(off + 30 + nameLen + extraLen, off + 30 + nameLen + extraLen + size)
    off += 30 + nameLen + extraLen + size
  }
  return files
}
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { HttpRouter } from '../../server/http.mjs'
import { registerFsRoutes } from '../../server/routes/fs.mjs'
import { registerFsOpsRoutes, globToRegex, parseUnifiedDiff, applyHunks, crc32, buildZip, buildTarGz } from '../../server/routes/fs-ops.mjs'
import { buildOpenApiSpec } from '../../server/routes/openapi-spec.mjs'

const PREFIX = '/api/v1'
const config = { pathPrefix: PREFIX, maxUploadBytes: 1024 * 1024 }

function buildApp() {
  const router = new HttpRouter(config)
  registerFsRoutes(router, config)
  registerFsOpsRoutes(router, config)
  const server = createServer(async (req, res) => {
    const handled = await router.dispatch(req, res, PREFIX)
    if (!handled && !res.headersSent) {
      res.statusCode = 404
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: false, error: 'Endpoint not found', code: 'NOT_FOUND' }))
    }
  })
  return { router, server }
}

async function withServer(fn) {
  const { server } = buildApp()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}${PREFIX}`
  try {
    await fn(base)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
}

async function temp(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-fsops-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function call(base, method, urlPath, { body, headers } = {}) {
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* 二进制流 */ }
  return { status: res.status, json, text, headers: Object.fromEntries(res.headers.entries()) }
}

/* ---------------- 纯函数 ---------------- */

test('globToRegex：* ? ** 语义', () => {
  assert.ok(globToRegex('*.txt').test('a.txt'))
  assert.ok(!globToRegex('*.txt').test('dir/a.txt'))
  assert.ok(globToRegex('**/*.ts').test('a/b/c.ts'))
  assert.ok(globToRegex('**/*.ts').test('a.ts')) // '**/' 匹配零层
  assert.ok(globToRegex('file?.log').test('file1.log'))
  assert.ok(!globToRegex('file?.log').test('file12.log'))
})

test('parseUnifiedDiff + applyHunks：正常/上下文不匹配', () => {
  const parsed = parseUnifiedDiff('@@ -1,2 +1,3 @@\n line1\n+inserted\n line2\n')
  assert.equal(parsed.hunks.length, 1)
  // 真实文件 'line1\nline2\n' split('\n') 后含末尾空串（上下文行），与路由实现一致
  const out = applyHunks(['line1', 'line2', ''], parsed.hunks)
  assert.deepEqual(out, ['line1', 'inserted', 'line2', ''])
  const bad = parseUnifiedDiff('@@ -9,1 +9,1 @@\n 完全不匹配\n')
  assert.equal(applyHunks(['line1', 'line2'], bad.hunks), null)
  assert.equal(parseUnifiedDiff('没有 hunk 头'), null)
})

test('crc32：标准校验值（"123456789" → 0xCBF43926）', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
})

test('buildZip/buildTarGz：产出可被标准解包器读取', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pi-fsops-archive-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(path.join(dir, 'sub'), { recursive: true })
  await writeFile(path.join(dir, 'a.txt'), 'archived-hello')
  const zip = buildZip([
    { rel: '', abs: dir, isDir: true },
    { rel: 'a.txt', abs: path.join(dir, 'a.txt'), isDir: false },
    { rel: 'sub/', abs: path.join(dir, 'sub'), isDir: true },
  ])
  const files = parseZipEntries(zip)
  assert.equal(files['a.txt'].toString(), 'archived-hello')
  const tar = buildTarGz([
    { rel: '', abs: dir, isDir: true },
    { rel: 'a.txt', abs: path.join(dir, 'a.txt'), isDir: false },
  ])
  assert.equal(tar[0], 0x1f)
  assert.equal(tar[1], 0x8b) // gzip magic
})

/* ---------------- 端到端 ---------------- */

test('fs-ops 端到端：move/copy/rename/stat/tree', async (t) => {
  const dir = await temp(t)
  await withServer(async (base) => {
    await writeFile(path.join(dir, 'm.txt'), 'move-me')
    await mkdir(path.join(dir, 'dst'), { recursive: true })
    // dryRun
    const dry = await call(base, 'POST', '/fs/move', { body: { from: path.join(dir, 'm.txt'), to: path.join(dir, 'dst'), dryRun: true } })
    assert.equal(dry.status, 200)
    assert.equal(dry.json.data.dryRun, true)
    assert.ok(!await readFile(path.join(dir, 'm.txt')).then(() => false).catch(() => true), 'dryRun 不应落盘')
    // move（目录目标追加 basename）
    const mv = await call(base, 'POST', '/fs/move', { body: { from: path.join(dir, 'm.txt'), to: path.join(dir, 'dst') } })
    assert.equal(mv.status, 200)
    assert.equal(mv.json.data.path, path.join(dir, 'dst', 'm.txt'))
    assert.ok(!await readFile(path.join(dir, 'm.txt')).then(() => true).catch(() => false), '源应已移走')
    // rename
    const rn = await call(base, 'POST', '/fs/rename', { body: { path: path.join(dir, 'dst', 'm.txt'), name: 'renamed.txt' } })
    assert.equal(rn.status, 200)
    assert.equal(rn.json.data.path, path.join(dir, 'dst', 'renamed.txt'))
    // copy（递归目录）
    const cp = await call(base, 'POST', '/fs/copy', { body: { from: path.join(dir, 'dst'), to: path.join(dir, 'copy') } })
    assert.equal(cp.status, 200)
    assert.equal(await readFile(path.join(dir, 'copy', 'renamed.txt'), 'utf8'), 'move-me')
    // stat
    const st = await call(base, 'GET', `/fs/stat?path=${encodeURIComponent(path.join(dir, 'copy', 'renamed.txt'))}`)
    assert.equal(st.status, 200)
    assert.equal(st.json.data.type, 'file')
    assert.equal(st.json.data.size, 'move-me'.length)
    assert.equal(st.json.data.sha256, createHash('sha256').update('move-me').digest('hex'))
    assert.match(st.json.data.etag, /^"[0-9a-f]{64}"$/)
    // tree（分页）
    const tr = await call(base, 'GET', `/fs/tree?path=${encodeURIComponent(dir)}&limit=2`)
    assert.equal(tr.status, 200)
    assert.equal(tr.json.data.truncated, true)
    assert.ok(typeof tr.json.data.nextCursor === 'string')
    const p2 = await call(base, 'GET', `/fs/tree?path=${encodeURIComponent(dir)}&limit=10000&cursor=${encodeURIComponent(tr.json.data.nextCursor)}`)
    assert.equal(p2.json.data.total, tr.json.data.total)
  })
})

test('fs-ops 端到端：edit/patch/append/write(If-Match) + 错误码', async (t) => {
  const dir = await temp(t)
  await withServer(async (base) => {
    const f = path.join(dir, 'e.txt')
    await writeFile(f, 'alpha beta')
    const ed = await call(base, 'POST', '/fs/edit', { body: { path: f, search: 'beta', replace: 'gamma' } })
    assert.equal(ed.status, 200)
    assert.equal(ed.json.data.replacements, 1)
    assert.equal(await readFile(f, 'utf8'), 'alpha gamma')
    const miss = await call(base, 'POST', '/fs/edit', { body: { path: f, search: 'zzz', replace: 'x' } })
    assert.equal(miss.status, 409)
    assert.equal(miss.json.code, 'SEARCH_NOT_FOUND')

    const pf = path.join(dir, 'p.txt')
    await writeFile(pf, 'line1\nline2\n')
    const pa = await call(base, 'POST', '/fs/patch', { body: { path: pf, diff: '@@ -1,2 +1,3 @@\n line1\n+inserted\n line2\n' } })
    assert.equal(pa.status, 200)
    assert.equal(pa.json.data.hunks, 1)
    const bad = await call(base, 'POST', '/fs/patch', { body: { path: pf, diff: '@@ -9,1 +9,1 @@\n 完全不匹配\n' } })
    assert.equal(bad.status, 422)
    assert.equal(bad.json.code, 'PATCH_CONTEXT_MISMATCH')

    const lf = path.join(dir, 'a.log')
    assert.equal((await call(base, 'POST', '/fs/append', { body: { path: lf, content: 'one' } })).status, 200)
    await call(base, 'POST', '/fs/append', { body: { path: lf, content: 'two' } })
    assert.equal(await readFile(lf, 'utf8'), 'onetwo')

    const wf = path.join(dir, 'w.txt')
    await writeFile(wf, 'v1')
    const stale = await call(base, 'POST', '/fs/write', { body: { path: wf, content: 'v9', ifMatch: '"0000"' } })
    assert.equal(stale.status, 412)
    assert.equal(stale.json.code, 'PRECONDITION_FAILED')
    const st = await call(base, 'GET', `/fs/stat?path=${encodeURIComponent(wf)}`)
    const ok = await call(base, 'POST', '/fs/write', { body: { path: wf, content: 'v2', ifMatch: st.json.data.etag } })
    assert.equal(ok.status, 200)
    assert.match(ok.json.data.etag, /^"[0-9a-f]{64}"$/)
    assert.equal(await readFile(wf, 'utf8'), 'v2')
  })
})

test('fs-ops 端到端：batch/archive/head/tail/download 区间读/幂等重试', async (t) => {
  const dir = await temp(t)
  await withServer(async (base) => {
    await writeFile(path.join(dir, 'b1.txt'), 'B1')
    const bt = await call(base, 'POST', '/fs/batch', { body: { operations: [
      { op: 'copy', from: path.join(dir, 'b1.txt'), to: path.join(dir, 'b2.txt') },
      { op: 'delete', path: path.join(dir, 'no-such.txt') },
    ] } })
    assert.equal(bt.status, 200)
    assert.deepEqual([bt.json.data.total, bt.json.data.succeeded, bt.json.data.failed], [2, 1, 1])
    assert.equal(bt.json.data.results[0].ok, true)
    assert.equal(bt.json.data.results[1].ok, false)
    assert.equal(bt.json.data.results[1].code, 'NOT_FOUND')

    await mkdir(path.join(dir, 'arc'), { recursive: true })
    await writeFile(path.join(dir, 'arc', 'a.txt'), 'archived')
    const ar = await call(base, 'POST', '/fs/archive', { body: { path: path.join(dir, 'arc'), format: 'zip' } })
    assert.equal(ar.status, 200)
    assert.ok(ar.json.data.size > 0)
    const unzip = parseZipEntries(await readFile(ar.json.data.path))
    assert.equal(unzip['a.txt'].toString(), 'archived')

    const bin = path.join(dir, 'range.bin')
    await writeFile(bin, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
    const head = await call(base, 'GET', `/fs/head?path=${encodeURIComponent(bin)}&bytes=3`)
    assert.equal(head.status, 200)
    assert.equal(head.text.length, 3)
    const tail = await call(base, 'GET', `/fs/tail?path=${encodeURIComponent(bin)}&bytes=3`)
    assert.equal(tail.status, 200)
    const mid = await call(base, 'GET', `/fs/download?path=${encodeURIComponent(bin)}&offset=2&length=3`)
    assert.equal(mid.status, 200)
    assert.equal(Buffer.from(mid.text, 'binary').length, 3)
    const rng = await call(base, 'GET', `/fs/download?path=${encodeURIComponent(bin)}`, { headers: { range: 'bytes=1-3' } })
    assert.equal(rng.status, 206)
    assert.match(rng.headers['content-range'], /^bytes 1-3\//)
    const over = await call(base, 'GET', `/fs/download?path=${encodeURIComponent(bin)}&offset=999`)
    assert.equal(over.status, 416)
    assert.equal(over.json.code, 'RANGE_NOT_SATISFIABLE')

    const idem = path.join(dir, 'idem.log')
    const headers = { 'idempotency-key': `unit-${Date.now()}` }
    const r1 = await call(base, 'POST', '/fs/append', { body: { path: idem, content: 'x' }, headers })
    assert.equal(r1.status, 200)
    const r2 = await call(base, 'POST', '/fs/append', { body: { path: idem, content: 'x' }, headers })
    assert.equal(r2.headers['idempotent-replayed'], 'true')
    assert.equal(await readFile(idem, 'utf8'), 'x')
  })
})

test('openapi.json 声明包含全部 fs v2 端点', () => {
  const spec = buildOpenApiSpec({ port: 0, pathPrefix: PREFIX }, '0.0.0-test')
  const want = [
    'POST /fs/move', 'POST /fs/copy', 'POST /fs/rename', 'GET /fs/stat', 'GET /fs/tree',
    'POST /fs/edit', 'POST /fs/patch', 'POST /fs/append', 'POST /fs/write', 'POST /fs/batch',
    'POST /fs/archive', 'GET /fs/head', 'GET /fs/tail',
  ]
  const have = []
  for (const [p, methods] of Object.entries(spec.paths)) {
    for (const m of Object.keys(methods)) have.push(`${m.toUpperCase()} ${p}`)
  }
  const missing = want.filter((w) => !have.includes(w))
  assert.deepEqual(missing, [])
  // /fs/download 补区间读参数
  const dlParams = spec.paths['/fs/download'].get.parameters.map((x) => `${x.in}:${x.name}`)
  assert.ok(dlParams.includes('query:offset') && dlParams.includes('query:length'))
})

test('fs-ops 端到端：batch upload：文本/base64/overwrite/createDirs/dryRun/体积与参数校验', async (t) => {
  const dir = await temp(t)
  await withServer(async (base) => {
    // 正例：文本 + base64（createDirs 递归建父目录）
    const up = path.join(dir, 'up.txt')
    const res = await call(base, 'POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: up, content: 'hello upload' },
      { op: 'upload', path: path.join(dir, 'nested', 'up.bin'), contentBase64: Buffer.from([0, 1, 2, 255]).toString('base64'), createDirs: true },
    ] } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.succeeded, 2)
    assert.equal(res.json.data.results[0].sha256, '2d119f1cd272958a492a144af600b9dc36531f73027b34073967345b027021b1')
    assert.equal(res.json.data.results[1].size, 4)
    assert.equal(await readFile(up, 'utf8'), 'hello upload')

    // overwrite：缺省 false → ALREADY_EXISTS；true → 覆盖
    const dup = await call(base, 'POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'x' }] } })
    assert.equal(dup.json.data.results[0].ok, false)
    assert.equal(dup.json.data.results[0].code, 'ALREADY_EXISTS')
    const ov = await call(base, 'POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'y', overwrite: true }] } })
    assert.equal(ov.json.data.results[0].ok, true)
    assert.equal(await readFile(up, 'utf8'), 'y')

    // 父目录缺失：缺省 BAD_REQUEST / createDirs:true 成功
    const np = await call(base, 'POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(dir, 'a/b/c.txt'), content: 'z' }] } })
    assert.equal(np.json.data.results[0].code, 'BAD_REQUEST')
    const cd = await call(base, 'POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(dir, 'a/b/c.txt'), content: 'z', createDirs: true }] } })
    assert.equal(cd.json.data.results[0].ok, true)

    // dryRun：只校验不落盘
    const dryPath = path.join(dir, 'dry.txt')
    const dr = await call(base, 'POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: dryPath, content: 'dry', dryRun: true }] } })
    assert.equal(dr.json.data.results[0].ok, true)
    assert.equal(dr.json.data.results[0].dryRun, true)
    assert.equal(dr.json.data.results[0].size, 3)
    assert.equal(await readFile(dryPath).then(() => true, () => false), false, 'dryRun 不得落盘')

    // 参数校验：缺失/双给 content、非法 base64、目标是目录、相对路径 → BAD_REQUEST
    const bad = await call(base, 'POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: path.join(dir, 'n1.txt') },
      { op: 'upload', path: path.join(dir, 'n2.txt'), content: 'a', contentBase64: 'YQ==' },
      { op: 'upload', path: path.join(dir, 'n3.txt'), contentBase64: '!!!' },
      { op: 'upload', path: dir, content: 'a' },
      { op: 'upload', path: 'relative.txt', content: 'a' },
    ] } })
    for (let k = 0; k < 5; k++) {
      assert.equal(bad.json.data.results[k].ok, false, `条目 ${k} 应失败`)
      assert.equal(bad.json.data.results[k].code, 'BAD_REQUEST', `条目 ${k} 错误码应为 BAD_REQUEST`)
    }

    // 体积保护：单条 >1MiB / 单批总和 >10MiB → PAYLOAD_TOO_LARGE
    const big1 = await call(base, 'POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: path.join(dir, 'big1.bin'), contentBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') },
    ] } })
    assert.equal(big1.json.data.results[0].code, 'PAYLOAD_TOO_LARGE')
    const big2 = await call(base, 'POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: path.join(dir, 'big2a.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
      { op: 'upload', path: path.join(dir, 'big2b.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
    ] } })
    assert.equal(big2.json.data.results[1].code, 'PAYLOAD_TOO_LARGE')
  })
})
