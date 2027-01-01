// unit/fs.v2.test.mjs — 文件操作 v2（fs-ops 契约扩展 0.11.0）集成测试：
// 经契约夹具（test/harness.mjs）起真实 HTTP 服务，在临时文件系统上端到端验证：
// move/copy/rename/stat/tree/edit/patch/append/write(If-Match)/batch/archive/head/tail、
// dryRun 预览、Idempotency-Key 幂等重试、/fs/download 字节区间读（offset/length + Range 头）、
// 错误码（404/409/412/415/416/422）以及 openapi.json 整族声明。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { startHarness } from '../harness.mjs'

const V2_PATHS = ['/fs/move', '/fs/copy', '/fs/rename', '/fs/stat', '/fs/tree', '/fs/edit', '/fs/patch', '/fs/append', '/fs/write', '/fs/batch', '/fs/archive', '/fs/head', '/fs/tail']

async function withHarness(fn) {
  const h = await startHarness()
  try {
    await fn(h)
  } finally {
    await h.close()
  }
}

async function temp() {
  return mkdtemp(path.join(tmpdir(), 'antigravity-fsops-')) // 临时目录留给系统 tmp 清理
}

test('openapi.json 声明全部 fs v2 端点 + /fs/download 区间读参数', async () => {
  await withHarness(async (h) => {
    const res = await h.call('GET', '/openapi.json')
    assert.equal(res.status, 200)
    for (const p of V2_PATHS) {
      const op = res.json?.paths?.[p]
      assert.ok(op, `openapi 缺少 ${p}`)
      assert.ok(Object.values(op)[0].summary, `${p} 缺 summary`)
    }
    const params = res.json.paths['/fs/download'].get.parameters.map(x => x.name)
    assert.ok(params.includes('offset') && params.includes('length'), '/fs/download 应声明 offset/length')
  })
})

test('move: 目录目标追加 basename + dryRun 不落盘 + 404/409 + overwrite', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    await mkdir(path.join(dir, 'src'), { recursive: true })
    await mkdir(path.join(dir, 'dst'), { recursive: true })
    const f = path.join(dir, 'src', 'x.txt')
    await writeFile(f, 'hello')

    const dry = await h.call('POST', '/fs/move', { body: { from: f, to: path.join(dir, 'dst'), dryRun: true } })
    assert.equal(dry.status, 200)
    assert.equal(dry.json.data.dryRun, true)
    assert.equal(dry.json.data.to, path.join(dir, 'dst', 'x.txt'))
    assert.equal(await readFile(f, 'utf8'), 'hello', 'dryRun 后源文件应仍在')

    const moved = await h.call('POST', '/fs/move', { body: { from: f, to: path.join(dir, 'dst') } })
    assert.equal(moved.status, 200)
    assert.equal(moved.json.data.path, path.join(dir, 'dst', 'x.txt'))
    assert.equal(await readFile(moved.json.data.path, 'utf8'), 'hello')

    const miss = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'nope'), to: path.join(dir, 'dst') } })
    assert.equal(miss.status, 404)
    assert.equal(miss.json.code, 'NOT_FOUND')

    await writeFile(path.join(dir, 'src', 'y.txt'), 'y')
    const conflict = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'src', 'y.txt'), to: path.join(dir, 'dst', 'x.txt') } })
    assert.equal(conflict.status, 409)
    assert.equal(conflict.json.code, 'ALREADY_EXISTS')
    const over = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'src', 'y.txt'), to: path.join(dir, 'dst', 'x.txt'), overwrite: true } })
    assert.equal(over.status, 200)
  })
})

test('copy: 递归目录 + rename 同目录改名 + rename 非法 name 400', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const src = path.join(dir, 'proj')
    await mkdir(path.join(src, 'sub'), { recursive: true })
    await writeFile(path.join(src, 'a.txt'), 'AAA')
    await writeFile(path.join(src, 'sub', 'b.txt'), 'BBB')

    const copy = await h.call('POST', '/fs/copy', { body: { from: src, to: path.join(dir, 'proj2') } })
    assert.equal(copy.status, 200)
    assert.equal(await readFile(path.join(dir, 'proj2', 'sub', 'b.txt'), 'utf8'), 'BBB', '目录应递归拷贝')

    const f = path.join(dir, 'proj2', 'a.txt')
    const ren = await h.call('POST', '/fs/rename', { body: { path: f, name: 'renamed.txt' } })
    assert.equal(ren.status, 200)
    assert.equal(ren.json.data.path, path.join(dir, 'proj2', 'renamed.txt'))
    assert.equal(await readFile(ren.json.data.path, 'utf8'), 'AAA')

    const bad = await h.call('POST', '/fs/rename', { body: { path: f, name: 'sub/evil' } })
    assert.equal(bad.status, 400)
  })
})

test('stat: size/mtime/ctime/type/sha256/etag + dir 无 sha256 + 404', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 's.txt')
    const content = 'stat-me'
    await writeFile(f, content)
    const d = (await h.call('GET', `/fs/stat?path=${encodeURIComponent(f)}`)).json.data
    assert.equal(d.type, 'file')
    assert.equal(d.size, Buffer.byteLength(content))
    assert.equal(d.sha256, createHash('sha256').update(content).digest('hex'))
    assert.match(d.etag, /^"[0-9a-f]{64}"$/)
    assert.ok(d.mtime > 0 && d.ctime > 0)

    const dirData = (await h.call('GET', `/fs/stat?path=${encodeURIComponent(dir)}`)).json.data
    assert.equal(dirData.type, 'dir')
    assert.equal(dirData.sha256, null)

    const miss = await h.call('GET', `/fs/stat?path=${encodeURIComponent(path.join(dir, 'nope'))}`)
    assert.equal(miss.status, 404)
  })
})

test('tree: depth/glob/type/since 过滤 + 游标分页', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    await mkdir(path.join(dir, 'n1', 'n2'), { recursive: true })
    await writeFile(path.join(dir, 'n1', 'f.log'), '1')
    await writeFile(path.join(dir, 'n1', 'n2', 'g.log'), '2')
    await writeFile(path.join(dir, 'keep.txt'), '3')

    const all = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}`)).json.data
    assert.ok(all.total >= 5, '应包含全部层级')
    assert.ok(all.entries.every((e, i) => i === 0 || all.entries[i - 1].path <= e.path), '按字典序排序')

    const depth1 = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&depth=1&type=file`)).json.data
    assert.ok(depth1.entries.every(e => e.depth <= 1 && e.type === 'file'))

    const globbed = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&glob=*.log&type=file`)).json.data
    assert.equal(globbed.total, 2)

    const future = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&since=${Date.now() + 86400000}&type=file`)).json.data
    assert.equal(future.total, 0)

    const page1 = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&limit=2`)).json.data
    assert.equal(page1.entries.length, 2)
    assert.equal(page1.truncated, true)
    assert.ok(page1.nextCursor)
    const page2 = (await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&limit=100&cursor=${page1.nextCursor}`)).json.data
    assert.equal(page1.total, page2.total)
    assert.equal(page1.entries.length + page2.entries.length, page2.total)
  })
})

test('edit: 替换 / 0次 409 / all:false 歧义 409 / 二进制 415', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'code.js')
    await writeFile(f, 'const a = 1;\nconst b = a + 1;\n')

    const edit = await h.call('POST', '/fs/edit', { body: { path: f, search: 'a + 1', replace: 'b - 1' } })
    assert.equal(edit.status, 200)
    assert.equal(edit.json.data.replacements, 1)
    assert.equal(await readFile(f, 'utf8'), 'const a = 1;\nconst b = b - 1;\n')

    const miss = await h.call('POST', '/fs/edit', { body: { path: f, search: 'zzz', replace: 'x' } })
    assert.equal(miss.status, 409)
    assert.equal(miss.json.code, 'SEARCH_NOT_FOUND')

    await writeFile(f, 'dup dup')
    const ambiguous = await h.call('POST', '/fs/edit', { body: { path: f, search: 'dup', replace: 'x', all: false } })
    assert.equal(ambiguous.status, 409)
    assert.equal(ambiguous.json.code, 'AMBIGUOUS_MATCH')

    const bin = path.join(dir, 'bin.dat')
    await writeFile(bin, Buffer.from([0xff, 0xfe, 0x00, 0x01]))
    const notText = await h.call('POST', '/fs/edit', { body: { path: bin, search: 'a', replace: 'b' } })
    assert.equal(notText.status, 415)
    assert.equal(notText.json.code, 'NOT_TEXT_FILE')
  })
})

test('patch: unified diff 应用 / 上下文不匹配 422 / 坏 diff 400', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'doc.txt')
    await writeFile(f, 'line1\nline2\nline3\n')

    const diff = '@@ -1,3 +1,4 @@\n line1\n+inserted\n line2\n line3\n'
    const patch = await h.call('POST', '/fs/patch', { body: { path: f, diff } })
    assert.equal(patch.status, 200)
    assert.equal(patch.json.data.hunks, 1)
    assert.equal(await readFile(f, 'utf8'), 'line1\ninserted\nline2\nline3\n')

    const bad = await h.call('POST', '/fs/patch', { body: { path: f, diff: '@@ -9,1 +9,1 @@\n 不匹配\n' } })
    assert.equal(bad.status, 422)
    assert.equal(bad.json.code, 'PATCH_CONTEXT_MISMATCH')

    const unparseable = await h.call('POST', '/fs/patch', { body: { path: f, diff: 'not a diff' } })
    assert.equal(unparseable.status, 400)
    assert.equal(unparseable.json.code, 'PARSE_FAILED')
  })
})

test('append: 追加写 + createDirs + 403 根目录', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'app.log')
    await h.call('POST', '/fs/append', { body: { path: f, content: 'one' } })
    await h.call('POST', '/fs/append', { body: { path: f, content: 'two' } })
    assert.equal(await readFile(f, 'utf8'), 'onetwo')

    const nested = path.join(dir, 'a', 'b', 'c.log')
    const withDirs = await h.call('POST', '/fs/append', { body: { path: nested, content: 'x', createDirs: true } })
    assert.equal(withDirs.status, 200)
    assert.equal(await readFile(nested, 'utf8'), 'x')

    const forbidden = await h.call('POST', '/fs/append', { body: { path: '/', content: 'x' } })
    assert.equal(forbidden.status, 403)
  })
})

test('write: If-Match 条件写 / 412 PRECONDITION_FAILED', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'w.txt')
    await writeFile(f, 'v1')
    const st = await h.call('GET', `/fs/stat?path=${encodeURIComponent(f)}`)

    const stale = await h.call('POST', '/fs/write', { body: { path: f, content: 'v9', ifMatch: '"0000"' } })
    assert.equal(stale.status, 412)
    assert.equal(stale.json.code, 'PRECONDITION_FAILED')

    const ok = await h.call('POST', '/fs/write', { body: { path: f, content: 'v2', ifMatch: st.json.data.etag } })
    assert.equal(ok.status, 200)
    assert.match(ok.json.data.etag, /^"[0-9a-f]{64}"$/)
    assert.equal(await readFile(f, 'utf8'), 'v2')
  })
})

test('batch: 逐文件结构化结果（成功/失败互不影响）', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    await writeFile(path.join(dir, 'b1.txt'), 'B1')
    const res = await h.call('POST', '/fs/batch', { body: { operations: [
      { op: 'copy', from: path.join(dir, 'b1.txt'), to: path.join(dir, 'b2.txt') },
      { op: 'delete', path: path.join(dir, 'no-such.txt') },
    ] } })
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.total, 2)
    assert.equal(d.succeeded, 1)
    assert.equal(d.failed, 1)
    assert.equal(d.results[0].ok, true)
    assert.equal(d.results[1].ok, false)
    assert.equal(d.results[1].code, 'NOT_FOUND')
  })
})

test('archive: zip 打包 + 可经 /fs/download 取回', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    await mkdir(path.join(dir, 'arc'), { recursive: true })
    await writeFile(path.join(dir, 'arc', 'a.txt'), 'archived')
    const res = await h.call('POST', '/fs/archive', { body: { path: path.join(dir, 'arc'), format: 'zip' } })
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.format, 'zip')
    assert.ok(typeof d.path === 'string' && d.size > 0)
    const dl = await h.call('GET', `/fs/download?path=${encodeURIComponent(d.path)}`)
    assert.equal(dl.status, 200)
    // zip 本地文件头 PK\x03\x04
    assert.ok(dl.buffer.subarray(0, 4).toString('latin1') === 'PK\x03\x04', '应为合法 zip 字节流')
  })
})

test('head/tail + /fs/download 区间读（offset/length + Range 头 206/416）', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'range.bin')
    await writeFile(f, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))

    const head = await h.call('GET', `/fs/head?path=${encodeURIComponent(f)}&bytes=3`)
    assert.equal(head.status, 200)
    assert.deepEqual([...head.buffer], [0, 1, 2])
    assert.equal(head.headers['x-total-size'], '10')

    const tail = await h.call('GET', `/fs/tail?path=${encodeURIComponent(f)}&bytes=3`)
    assert.equal(tail.status, 200)
    assert.deepEqual([...tail.buffer], [7, 8, 9])

    const mid = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=2&length=3`)
    assert.equal(mid.status, 200)
    assert.deepEqual([...mid.buffer], [2, 3, 4])

    const rng = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`, { headers: { range: 'bytes=1-3' } })
    assert.equal(rng.status, 206)
    assert.match(String(rng.headers['content-range'] || ''), /^bytes 1-3\//)
    assert.deepEqual([...rng.buffer], [1, 2, 3])

    const over = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=999`)
    assert.equal(over.status, 416)
    assert.equal(over.json.code, 'RANGE_NOT_SATISFIABLE')
  })
})

test('Idempotency-Key 幂等重试：重放响应 + 不二次追加', async () => {
  await withHarness(async (h) => {
    const dir = await temp()
    const f = path.join(dir, 'idem.log')
    const headers = { 'idempotency-key': `unit-${Date.now()}` }
    const r1 = await h.call('POST', '/fs/append', { body: { path: f, content: 'x' }, headers })
    assert.equal(r1.status, 200)
    const r2 = await h.call('POST', '/fs/append', { body: { path: f, content: 'x' }, headers })
    assert.equal(String(r2.headers['idempotent-replayed'] || ''), 'true')
    assert.equal(await readFile(f, 'utf8'), 'x', '重试不应二次追加')
  })
})

test('POST /fs/batch batch upload：文本/base64/overwrite/createDirs/dryRun/体积与参数校验', async () => {
  await withHarness(async (h) => {
    const dir = h.dataDir
    // 正例：文本 + base64（createDirs 递归建父目录）
    const up = path.join(dir, 'up.txt')
    const res = await h.call('POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: up, content: 'hello upload' },
      { op: 'upload', path: path.join(dir, 'nested', 'up.bin'), contentBase64: Buffer.from([0, 1, 2, 255]).toString('base64'), createDirs: true },
    ] } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.succeeded, 2)
    assert.equal(res.json.data.results[0].sha256, '2d119f1cd272958a492a144af600b9dc36531f73027b34073967345b027021b1')
    assert.equal(res.json.data.results[1].size, 4)
    assert.equal(await readFile(up, 'utf8'), 'hello upload')

    // overwrite：缺省 false → ALREADY_EXISTS；true → 覆盖
    const dup = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'x' }] } })
    assert.equal(dup.json.data.results[0].ok, false)
    assert.equal(dup.json.data.results[0].code, 'ALREADY_EXISTS')
    const ov = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'y', overwrite: true }] } })
    assert.equal(ov.json.data.results[0].ok, true)
    assert.equal(await readFile(up, 'utf8'), 'y')

    // 父目录缺失：缺省 BAD_REQUEST / createDirs:true 成功
    const np = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(dir, 'a/b/c.txt'), content: 'z' }] } })
    assert.equal(np.json.data.results[0].code, 'BAD_REQUEST')
    const cd = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(dir, 'a/b/c.txt'), content: 'z', createDirs: true }] } })
    assert.equal(cd.json.data.results[0].ok, true)

    // dryRun：只校验不落盘
    const dryPath = path.join(dir, 'dry.txt')
    const dr = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: dryPath, content: 'dry', dryRun: true }] } })
    assert.equal(dr.json.data.results[0].ok, true)
    assert.equal(dr.json.data.results[0].dryRun, true)
    assert.equal(dr.json.data.results[0].size, 3)
    assert.equal(await readFile(dryPath).then(() => true, () => false), false, 'dryRun 不得落盘')

    // 参数校验：缺失/双给 content、非法 base64、目标是目录、相对路径 → BAD_REQUEST
    const bad = await h.call('POST', '/fs/batch', { body: { operations: [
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
    const big1 = await h.call('POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: path.join(dir, 'big1.bin'), contentBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') },
    ] } })
    assert.equal(big1.json.data.results[0].code, 'PAYLOAD_TOO_LARGE')
    const big2 = await h.call('POST', '/fs/batch', { body: { operations: [
      { op: 'upload', path: path.join(dir, 'big2a.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
      { op: 'upload', path: path.join(dir, 'big2b.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
    ] } })
    assert.equal(big2.json.data.results[1].code, 'PAYLOAD_TOO_LARGE')
  })
})
