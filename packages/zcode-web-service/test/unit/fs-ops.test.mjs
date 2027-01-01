// test/unit/fs-ops.test.mjs — 文件操作 v2 端点单测（对齐 dsh fs-ops.ts 参照实现）
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

async function withHarness(run) {
  const h = await startHarness()
  const dir = await mkdtemp(path.join(tmpdir(), 'zcode-fsops-'))
  try {
    return await run(h, dir)
  } finally {
    await h.close()
    await rm(dir, { recursive: true, force: true })
  }
}

test('fs/move：目录目标追加 basename、dryRun 预览、409', async () => {
  await withHarness(async (h, dir) => {
    await writeFile(path.join(dir, 'a.txt'), 'move-me')
    await mkdir(path.join(dir, 'dst'), { recursive: true })
    const dry = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'a.txt'), to: path.join(dir, 'dst'), dryRun: true } })
    assert.equal(dry.status, 200)
    assert.equal(dry.json.data.dryRun, true)
    const res = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'a.txt'), to: path.join(dir, 'dst') } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.path, path.join(dir, 'dst', 'a.txt'))
    assert.equal(res.json.data.moved, true)
    // 源已不在
    assert.equal((await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'a.txt'), to: dir } })).status, 404)
    await writeFile(path.join(dir, 'b.txt'), 'b')
    const dup = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'b.txt'), to: path.join(dir, 'dst', 'a.txt') } })
    assert.equal(dup.status, 409)
    assert.equal(dup.json.code, 'ALREADY_EXISTS')
    const ov = await h.call('POST', '/fs/move', { body: { from: path.join(dir, 'b.txt'), to: path.join(dir, 'dst', 'a.txt'), overwrite: true } })
    assert.equal(ov.status, 200)
  })
})

test('fs/copy：递归拷贝目录', async () => {
  await withHarness(async (h, dir) => {
    await mkdir(path.join(dir, 'src', 'sub'), { recursive: true })
    await writeFile(path.join(dir, 'src', 'sub', 'f.txt'), 'deep')
    const res = await h.call('POST', '/fs/copy', { body: { from: path.join(dir, 'src'), to: path.join(dir, 'copy') } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.path, path.join(dir, 'copy'))
    assert.equal(await readFile(path.join(dir, 'copy', 'sub', 'f.txt'), 'utf8'), 'deep')
    // 源文件未动
    assert.equal(await readFile(path.join(dir, 'src', 'sub', 'f.txt'), 'utf8'), 'deep')
  })
})

test('fs/rename：同目录重命名 / 非法 name 400', async () => {
  await withHarness(async (h, dir) => {
    await writeFile(path.join(dir, 'old.txt'), 'x')
    const res = await h.call('POST', '/fs/rename', { body: { path: path.join(dir, 'old.txt'), name: 'new.txt' } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.path, path.join(dir, 'new.txt'))
    assert.equal(await readFile(path.join(dir, 'new.txt'), 'utf8'), 'x')
    const bad = await h.call('POST', '/fs/rename', { body: { path: path.join(dir, 'new.txt'), name: 'a/b' } })
    assert.equal(bad.status, 400)
  })
})

test('fs/stat：sha256/etag/type', async () => {
  await withHarness(async (h, dir) => {
    const content = 'stat-bytes'
    await writeFile(path.join(dir, 's.txt'), content)
    const res = await h.call('GET', `/fs/stat?path=${encodeURIComponent(path.join(dir, 's.txt'))}`)
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.type, 'file')
    assert.equal(d.size, content.length)
    assert.equal(d.sha256, createHash('sha256').update(content).digest('hex'))
    assert.match(d.etag, /^"[0-9a-f]{64}"$/)
    assert.equal(d.isSymlink, false)
  })
})

test('fs/tree：过滤 + 游标分页', async () => {
  await withHarness(async (h, dir) => {
    await writeFile(path.join(dir, 'a.log'), '1')
    await writeFile(path.join(dir, 'b.txt'), '2')
    await mkdir(path.join(dir, 'sub'), { recursive: true })
    await writeFile(path.join(dir, 'sub', 'c.log'), '3')
    const res = await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&glob=*.log&type=file&limit=1`)
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.total, 2)
    assert.equal(d.entries.length, 1)
    assert.equal(d.truncated, true)
    assert.ok(d.nextCursor)
    const page2 = await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&glob=*.log&type=file&limit=100&cursor=${encodeURIComponent(d.nextCursor)}`)
    assert.equal(page2.json.data.total, 2)
    assert.equal(page2.json.data.truncated, false)
    // dsh 语义：glob 只过滤文件，目录恒收录（保证下钻）
    const globDirs = await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&glob=*.log`)
    assert.ok(globDirs.json.data.entries.some((e) => e.name === 'sub'))
    const typed = await h.call('GET', `/fs/tree?path=${encodeURIComponent(dir)}&type=dir&depth=1`)
    assert.deepEqual(typed.json.data.entries.map((e) => e.name), ['sub'])
  })
})

test('fs/edit：替换 / 0 次 409 / 二进制 415 / all:false 多次 409', async () => {
  await withHarness(async (h, dir) => {
    const f = path.join(dir, 'e.txt')
    await writeFile(f, 'alpha beta beta')
    const res = await h.call('POST', '/fs/edit', { body: { path: f, search: 'beta', replace: 'gamma' } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.replacements, 2)
    assert.equal(await readFile(f, 'utf8'), 'alpha gamma gamma')
    const miss = await h.call('POST', '/fs/edit', { body: { path: f, search: 'zzz', replace: 'x' } })
    assert.equal(miss.status, 409)
    assert.equal(miss.json.code, 'SEARCH_NOT_FOUND')
    await writeFile(f, 'x y x')
    const amb = await h.call('POST', '/fs/edit', { body: { path: f, search: 'x', replace: 'z', all: false } })
    assert.equal(amb.status, 409)
    assert.equal(amb.json.code, 'AMBIGUOUS_MATCH')
    const bin = path.join(dir, 'b.bin')
    await writeFile(bin, Buffer.from([0, 159, 146, 150]))
    const notText = await h.call('POST', '/fs/edit', { body: { path: bin, search: 'a', replace: 'b' } })
    assert.equal(notText.status, 415)
    assert.equal(notText.json.code, 'NOT_TEXT_FILE')
  })
})

test('fs/patch：unified diff 应用 / 上下文不匹配 422', async () => {
  await withHarness(async (h, dir) => {
    const f = path.join(dir, 'p.txt')
    await writeFile(f, 'line1\nline2\n')
    const diff = '@@ -1,2 +1,3 @@\n line1\n+inserted\n line2\n'
    const res = await h.call('POST', '/fs/patch', { body: { path: f, diff } })
    assert.equal(res.status, 200)
    assert.equal(res.json.data.hunks, 1)
    assert.equal(await readFile(f, 'utf8'), 'line1\ninserted\nline2\n')
    const bad = await h.call('POST', '/fs/patch', { body: { path: f, diff: '@@ -9,1 +9,1 @@\n 完全不匹配\n' } })
    assert.equal(bad.status, 422)
    assert.equal(bad.json.code, 'PATCH_CONTEXT_MISMATCH')
    const parse = await h.call('POST', '/fs/patch', { body: { path: f, diff: '没有 hunk 头' } })
    assert.equal(parse.status, 400)
    assert.equal(parse.json.code, 'PARSE_FAILED')
  })
})

test('fs/append 与 fs/write（If-Match ETag 412）', async () => {
  await withHarness(async (h, dir) => {
    const f = path.join(dir, 'w.txt')
    await writeFile(f, 'base')
    const ap = await h.call('POST', '/fs/append', { body: { path: f, content: '-log' } })
    assert.equal(ap.status, 200)
    assert.equal(ap.json.data.size, 8)
    assert.equal(await readFile(f, 'utf8'), 'base-log')
    const stat = await h.call('GET', `/fs/stat?path=${encodeURIComponent(f)}`)
    const etag = stat.json.data.etag
    const conflict = await h.call('POST', '/fs/write', { body: { path: f, content: 'new', ifMatch: '"deadbeef"' } })
    assert.equal(conflict.status, 412)
    assert.equal(conflict.json.code, 'PRECONDITION_FAILED')
    const ok = await h.call('POST', '/fs/write', { body: { path: f, content: 'new', ifMatch: etag } })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.data.sha256, createHash('sha256').update('new').digest('hex'))
    assert.equal(await readFile(f, 'utf8'), 'new')
    // 幂等重试回放
    const replay = await h.call('POST', '/fs/write', { headers: { 'Idempotency-Key': 'k1' }, body: { path: path.join(dir, 'idem.txt'), content: 'v1' } })
    assert.equal(replay.status, 200)
    const replay2 = await h.call('POST', '/fs/write', { headers: { 'Idempotency-Key': 'k1' }, body: { path: path.join(dir, 'idem.txt'), content: 'v1' } })
    assert.equal(replay2.status, 200)
    assert.equal(replay2.headers['idempotent-replayed'], 'true')
  })
})

test('fs/batch：逐条结构化结果（成功 + 失败混合）', async () => {
  await withHarness(async (h, dir) => {
    await writeFile(path.join(dir, 'm1.txt'), '1')
    await writeFile(path.join(dir, 'd1.txt'), '2')
    const res = await h.call('POST', '/fs/batch', { body: { operations: [
      { op: 'move', from: path.join(dir, 'm1.txt'), to: path.join(dir, 'm2.txt') },
      { op: 'copy', from: path.join(dir, 'd1.txt'), to: path.join(dir, 'd2.txt') },
      { op: 'delete', path: path.join(dir, 'd1.txt') },
      { op: 'delete', path: path.join(dir, 'missing.txt') },
    ] } })
    assert.equal(res.status, 200)
    const d = res.json.data
    assert.equal(d.total, 4)
    assert.equal(d.succeeded, 3)
    assert.equal(d.failed, 1)
    assert.equal(d.results[3].ok, false)
    assert.equal(d.results[3].code, 'NOT_FOUND')
    assert.equal(await readFile(path.join(dir, 'm2.txt'), 'utf8'), '1')
    assert.equal(await readFile(path.join(dir, 'd2.txt'), 'utf8'), '2')
  })
})

test('fs/archive：zip 与 tar.gz 打包后可下载', async () => {
  await withHarness(async (h, dir) => {
    await writeFile(path.join(dir, 'arc.txt'), 'payload')
    const zip = await h.call('POST', '/fs/archive', { body: { path: dir, format: 'zip', name: `arc-${path.basename(dir)}.zip` } })
    assert.equal(zip.status, 200)
    assert.equal(zip.json.data.format, 'zip')
    assert.ok(zip.json.data.size > 0)
    const tgz = await h.call('POST', '/fs/archive', { body: { path: dir, format: 'tar.gz', name: `arc-${path.basename(dir)}.tgz` } })
    assert.equal(tgz.status, 200)
    assert.equal(tgz.json.data.format, 'tar.gz')
    const dup = await h.call('POST', '/fs/archive', { body: { path: dir, format: 'zip', name: `arc-${path.basename(dir)}.zip` } })
    assert.equal(dup.status, 409)
    const dl = await h.call('GET', `/fs/download?path=${encodeURIComponent(zip.json.data.path)}`)
    assert.equal(dl.status, 200)
  })
})

test('fs/head 与 fs/tail：二进制安全区间读', async () => {
  await withHarness(async (h, dir) => {
    const buf = Buffer.from('0123456789')
    await writeFile(path.join(dir, 'bin.dat'), buf)
    const head = await h.call('GET', `/fs/head?path=${encodeURIComponent(path.join(dir, 'bin.dat'))}&bytes=4`)
    assert.equal(head.status, 200)
    assert.equal(head.headers['x-range-start'], '0')
    assert.equal(head.headers['x-total-size'], '10')
    const tail = await h.call('GET', `/fs/tail?path=${encodeURIComponent(path.join(dir, 'bin.dat'))}&bytes=4`)
    assert.equal(tail.headers['x-range-end'], '9')
  })
})

test('fs/download：offset/length 与 Range 头字节区间（206/416）', async () => {
  await withHarness(async (h, dir) => {
    const f = path.join(dir, 'r.txt')
    await writeFile(f, '0123456789')
    const part = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=2&length=3`)
    assert.equal(part.status, 200)
    assert.equal(part.text, '234')
    const range = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`, { headers: { Range: 'bytes=5-' } })
    assert.equal(range.status, 206)
    assert.match(String(range.headers['content-range'] || ''), /^bytes 5-9\/10$/)
    const suffix = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`, { headers: { Range: 'bytes=-3' } })
    assert.equal(suffix.status, 206)
    assert.equal(suffix.text, '789')
    const oob = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=99`)
    assert.equal(oob.status, 416)
    assert.equal(oob.json.code, 'RANGE_NOT_SATISFIABLE')
  })
})

test('POST /fs/batch batch upload：文本/base64/overwrite/createDirs/dryRun/体积与参数校验', async () => {
  await withHarness(async (h, dir) => {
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
