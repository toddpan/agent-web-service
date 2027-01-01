// test/unit/fs-ops.test.mjs — 文件操作 v2 端点（fs-ops 契约扩展 0.11.0）单测：
//   走完整 HTTP 栈（harness + FakeEngine），覆盖契约套件之外的分支：
//   dryRun 预览不落盘、overwrite/409、copy/move 目录递归、tree 过滤、edit 415/AMBIGUOUS_MATCH、
//   patch PARSE_FAILED、write createDirs、batch 超限、archive tar.gz、head/tail 边界。
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import path from 'node:path'

import { startHarness } from '../harness.mjs'

let h
afterEach(async () => { if (h) { await h.close(); h = null } })

const j = (res) => res.json?.data

test('POST /fs/move：dryRun 只预览不落盘；overwrite 覆盖已存在目标；缺参/相对路径 400', async () => {
  h = await startHarness()
  await writeFile(path.join(h.dataDir, 'm.txt'), 'x')
  const dry = await h.call('POST', '/fs/move', { body: { from: path.join(h.dataDir, 'm.txt'), to: path.join(h.dataDir, 'm2.txt'), dryRun: true } })
  assert.equal(dry.status, 200)
  assert.equal(j(dry).dryRun, true)
  assert.ok(!existsSync(path.join(h.dataDir, 'm2.txt')), 'dryRun 不得落盘')
  assert.ok(existsSync(path.join(h.dataDir, 'm.txt')), 'dryRun 不得移动源')

  // 覆盖已有目标
  await writeFile(path.join(h.dataDir, 'm2.txt'), 'old')
  const blocked = await h.call('POST', '/fs/move', { body: { from: path.join(h.dataDir, 'm.txt'), to: path.join(h.dataDir, 'm2.txt') } })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.json?.code, 'ALREADY_EXISTS')
  const ok = await h.call('POST', '/fs/move', { body: { from: path.join(h.dataDir, 'm.txt'), to: path.join(h.dataDir, 'm2.txt'), overwrite: true } })
  assert.equal(ok.status, 200)
  assert.equal((await readFile(path.join(h.dataDir, 'm2.txt'), 'utf8')), 'x')

  const rel = await h.call('POST', '/fs/move', { body: { from: 'relative.txt', to: path.join(h.dataDir, 'a') } })
  assert.equal(rel.status, 400)
  assert.equal(rel.json?.code, 'BAD_REQUEST')
})

test('POST /fs/copy：目录递归拷贝；404 源不存在', async () => {
  h = await startHarness()
  await mkdir(path.join(h.dataDir, 'src/nested'), { recursive: true })
  await writeFile(path.join(h.dataDir, 'src/nested/a.txt'), 'AAA')
  const res = await h.call('POST', '/fs/copy', { body: { from: path.join(h.dataDir, 'src'), to: path.join(h.dataDir, 'dst') } })
  assert.equal(res.status, 200)
  assert.equal(await readFile(path.join(h.dataDir, 'dst/nested/a.txt'), 'utf8'), 'AAA')
  const missing = await h.call('POST', '/fs/copy', { body: { from: path.join(h.dataDir, 'nope'), to: path.join(h.dataDir, 'd2') } })
  assert.equal(missing.status, 404)
})

test('GET /fs/tree：depth/glob/type 过滤 + cursor 分页', async () => {
  h = await startHarness()
  await mkdir(path.join(h.dataDir, 't/sub'), { recursive: true })
  await writeFile(path.join(h.dataDir, 't/a.log'), '1')
  await writeFile(path.join(h.dataDir, 't/b.txt'), '2')
  await writeFile(path.join(h.dataDir, 't/sub/c.log'), '3')

  const glob = await h.call('GET', `/fs/tree?path=${encodeURIComponent(path.join(h.dataDir, 't'))}&glob=*.log`)
  assert.equal(glob.status, 200)
  assert.equal(j(glob).entries.filter(e => e.type === 'file').length, 2, 'glob=*.log 应匹配 2 个文件')

  const depth0 = await h.call('GET', `/fs/tree?path=${encodeURIComponent(path.join(h.dataDir, 't'))}&depth=0&type=file`)
  assert.ok(!j(depth0).entries.some(e => e.name === 'c.log'), 'depth=0 不应含子目录文件')

  const p1 = await h.call('GET', `/fs/tree?path=${encodeURIComponent(path.join(h.dataDir, 't'))}&limit=2`)
  assert.equal(j(p1).truncated, true)
  const p2 = await h.call('GET', `/fs/tree?path=${encodeURIComponent(path.join(h.dataDir, 't'))}&limit=10000&cursor=${j(p1).nextCursor}`)
  assert.equal(j(p2).total, j(p1).total)
  assert.equal(j(p2).truncated, false)
})

test('POST /fs/edit：all:false 多次出现 409 AMBIGUOUS_MATCH；二进制 415 NOT_TEXT_FILE', async () => {
  h = await startHarness()
  const f = path.join(h.dataDir, 'e.txt')
  await writeFile(f, 'go go go')
  const amb = await h.call('POST', '/fs/edit', { body: { path: f, search: 'go', replace: 'stop', all: false } })
  assert.equal(amb.status, 409)
  assert.equal(amb.json?.code, 'AMBIGUOUS_MATCH')

  const bin = path.join(h.dataDir, 'b.bin')
  await writeFile(bin, Buffer.from([0xff, 0xfe, 0x00, 0x01]))
  const res = await h.call('POST', '/fs/edit', { body: { path: bin, search: 'a', replace: 'b' } })
  assert.equal(res.status, 415)
  assert.equal(res.json?.code, 'NOT_TEXT_FILE')
})

test('POST /fs/patch：无 hunk 头 400 PARSE_FAILED；dryRun 不落盘', async () => {
  h = await startHarness()
  const f = path.join(h.dataDir, 'p.txt')
  await writeFile(f, 'hello\n')
  const bad = await h.call('POST', '/fs/patch', { body: { path: f, diff: 'not a diff' } })
  assert.equal(bad.status, 400)
  assert.equal(bad.json?.code, 'PARSE_FAILED')
  const dry = await h.call('POST', '/fs/patch', { body: { path: f, diff: '@@ -1,1 +1,2 @@\n hello\n+world\n', dryRun: true } })
  assert.equal(dry.status, 200)
  assert.equal(j(dry).dryRun, true)
  assert.equal(await readFile(f, 'utf8'), 'hello\n', 'dryRun 不得改写文件')
})

test('POST /fs/write：createDirs 自动建父目录；空 content 允许清空文件', async () => {
  h = await startHarness()
  const f = path.join(h.dataDir, 'deep/dir/w.txt')
  const res = await h.call('POST', '/fs/write', { body: { path: f, content: 'fresh', createDirs: true } })
  assert.equal(res.status, 200)
  assert.equal(await readFile(f, 'utf8'), 'fresh')
  assert.ok(j(res).etag.match(/^"[0-9a-f]{64}"$/))
  const empty = await h.call('POST', '/fs/write', { body: { path: f, content: '', ifMatch: j(res).etag } })
  assert.equal(empty.status, 200)
  assert.equal(await readFile(f, 'utf8'), '')
})

test('POST /fs/batch：operations 超 100 条 400；body 级 dryRun 生效', async () => {
  h = await startHarness()
  const many = Array.from({ length: 101 }, (_, i) => ({ op: 'delete', path: path.join(h.dataDir, `x${i}`) }))
  const over = await h.call('POST', '/fs/batch', { body: { operations: many } })
  assert.equal(over.status, 400)

  await writeFile(path.join(h.dataDir, 'keep.txt'), 'k')
  const dry = await h.call('POST', '/fs/batch', { body: { dryRun: true, operations: [{ op: 'delete', path: path.join(h.dataDir, 'keep.txt') }] } })
  assert.equal(dry.status, 200)
  assert.equal(j(dry).results[0].dryRun, true)
  assert.ok(existsSync(path.join(h.dataDir, 'keep.txt')), 'dryRun 不得删除')
})

test('POST /fs/archive：tar.gz 格式归档可下载；format 非法 400', async () => {
  h = await startHarness()
  await mkdir(path.join(h.dataDir, 'arc'), { recursive: true })
  await writeFile(path.join(h.dataDir, 'arc/z.bin'), 'ZZZ')
  const res = await h.call('POST', '/fs/archive', { body: { path: path.join(h.dataDir, 'arc'), format: 'tar.gz', name: 'arc.tgz' } })
  assert.equal(res.status, 200)
  assert.equal(j(res).format, 'tar.gz')
  const dl = await h.call('GET', `/fs/download?path=${encodeURIComponent(j(res).path)}`)
  assert.equal(dl.status, 200)
  const bad = await h.call('POST', '/fs/archive', { body: { path: path.join(h.dataDir, 'arc'), format: 'rar' } })
  assert.equal(bad.status, 400)
})

test('GET /fs/head、/fs/tail：bytes 上限 8MiB 截断；目录 400；Idempotency-Key 重放不二次追加', async () => {
  h = await startHarness()
  const big = path.join(h.dataDir, 'big.bin')
  await writeFile(big, Buffer.alloc(100, 7))
  const head = await h.call('GET', `/fs/head?path=${encodeURIComponent(big)}&bytes=99999999`)
  assert.equal(head.text?.length, 100, 'bytes 超限应按 8MiB 上限截断到文件大小')
  const dirRes = await h.call('GET', `/fs/head?path=${encodeURIComponent(h.dataDir)}`)
  assert.equal(dirRes.status, 400)

  const log = path.join(h.dataDir, 'idem.log')
  const headers = { 'content-type': 'application/json', 'idempotency-key': `unit-${Date.now()}` }
  const r1 = await h.call('POST', '/fs/append', { body: { path: log, content: 'x' }, headers })
  assert.equal(r1.status, 200)
  const r2 = await h.call('POST', '/fs/append', { body: { path: log, content: 'x' }, headers })
  assert.equal(String(r2.headers['idempotent-replayed'] || ''), 'true')
  assert.equal(await readFile(log, 'utf8'), 'x', '重放不得二次追加')
})

test('POST /fs/batch batch upload：文本/base64/overwrite/createDirs/dryRun/体积与参数校验', async () => {
  h = await startHarness()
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
