// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/fs-v2.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/fs-v2.check.mjs — 文件操作 v2 契约扩展（dsh-web-service 0.11.0 参照实现）
//
// class=fs-v2 路由族（见 contract/routes.json meta）：兄弟插件允许尚未对接——
// 未实现时端点返回 404 「Endpoint not found」，本套件按能力探测（capability probe）跳过该检查项；
// 一旦实现（响应不是 Endpoint not found），形状必须与契约逐项一致。
// 错误码基准：BAD_REQUEST / NOT_FOUND / ALREADY_EXISTS / FORBIDDEN / NOT_TEXT_FILE /
// PARSE_FAILED / PATCH_CONTEXT_MISMATCH / PRECONDITION_FAILED / RANGE_NOT_SATISFIABLE。
import { writeFile, mkdir } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

/** 能力探测：端点未实现（Endpoint not found）→ 返回 false，调用方跳过检查项 */
function implemented(res) {
  return !(res.status === 404 && String(res.json?.error || '').startsWith('Endpoint not found'))
}

function isJson(res) {
  return res.json && typeof res.json === 'object'
}

export const checks = [
  {
    name: 'POST /fs/move + /fs/rename → 最终路径 / 409 / dryRun（fs-v2）',
    run: async (h, t) => {
      await writeFile(path.join(h.dataDir, 'v2-move.txt'), 'move-me')
      await mkdir(path.join(h.dataDir, 'v2-dst'), { recursive: true })
      const dry = await h.call('POST', '/fs/move', { body: { from: path.join(h.dataDir, 'v2-move.txt'), to: path.join(h.dataDir, 'v2-dst'), dryRun: true } })
      if (!implemented(dry)) return false
      t.eq(dry.status, 200, 'move 应 200')
      t.ok(isJson(dry) && dry.json.data?.dryRun === true, 'dryRun 应回显')
      const res = await h.call('POST', '/fs/move', { body: { from: path.join(h.dataDir, 'v2-move.txt'), to: path.join(h.dataDir, 'v2-dst') } })
      t.eq(res.status, 200, 'move 应 200')
      t.eq(res.json?.data?.path, path.join(h.dataDir, 'v2-dst', 'v2-move.txt'), '目录目标应追加 basename 并回显最终路径')
      const again = await h.call('POST', '/fs/rename', { body: { path: path.join(h.dataDir, 'v2-dst', 'v2-move.txt'), name: 'v2-renamed.txt' } })
      t.eq(again.status, 200, 'rename 应 200')
      t.eq(again.json?.data?.path, path.join(h.dataDir, 'v2-dst', 'v2-renamed.txt'), 'rename 应回显最终路径')
      return true
    },
  },
  {
    name: 'POST /fs/copy → 递归拷贝（fs-v2）',
    run: async (h, t) => {
      const res = await h.call('POST', '/fs/copy', { body: { from: path.join(h.dataDir, 'v2-dst'), to: path.join(h.dataDir, 'v2-copy') } })
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'copy 应 200')
      const read = await h.call('GET', `/fs/download?path=${encodeURIComponent(path.join(h.dataDir, 'v2-copy', 'v2-renamed.txt'))}`)
      t.eq(read.text, 'move-me', '递归拷贝后内容应一致')
      return true
    },
  },
  {
    name: 'GET /fs/stat → size/mtime/type/sha256/etag（fs-v2）',
    run: async (h, t) => {
      const content = 'stat-contract-bytes'
      await writeFile(path.join(h.dataDir, 'v2-stat.txt'), content)
      const res = await h.call('GET', `/fs/stat?path=${encodeURIComponent(path.join(h.dataDir, 'v2-stat.txt'))}`)
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'stat 应 200')
      const d = res.json?.data
      t.eq(d?.type, 'file', 'type 应为 file')
      t.eq(d?.size, content.length, 'size 应为字节数')
      t.ok(typeof d?.mtime === 'number' && typeof d?.ctime === 'number', 'mtime/ctime 应为数字')
      t.eq(d?.sha256, createHash('sha256').update(content).digest('hex'), 'sha256 应与内容一致')
      t.match(String(d?.etag || ''), /^"[0-9a-f]{64}"$/, 'etag 应为 "hex" 形式')
      return true
    },
  },
  {
    name: 'GET /fs/tree → 过滤 + 分页（fs-v2）',
    run: async (h, t) => {
      const res = await h.call('GET', `/fs/tree?path=${encodeURIComponent(h.dataDir)}&limit=2`)
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'tree 应 200')
      const d = res.json?.data
      t.type(d?.entries, 'array', 'entries 应为数组')
      t.type(d?.total, 'number', 'total 应为数字')
      t.ok(d?.truncated === true && typeof d?.nextCursor === 'string', 'limit 截断应给 nextCursor')
      const page2 = await h.call('GET', `/fs/tree?path=${encodeURIComponent(h.dataDir)}&limit=10000&cursor=${encodeURIComponent(d.nextCursor)}`)
      t.eq(page2.status, 200, 'cursor 续拉应 200')
      t.eq(page2.json?.data?.total, d.total, '续拉 total 应一致')
      return true
    },
  },
  {
    name: 'POST /fs/edit → search+replace / 0次 409 / 二进制 415（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-edit.txt')
      await writeFile(f, 'alpha beta')
      const res = await h.call('POST', '/fs/edit', { body: { path: f, search: 'beta', replace: 'gamma' } })
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'edit 应 200')
      t.eq(res.json?.data?.replacements, 1, 'replacements 应为 1')
      const after = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`)
      t.eq(after.text, 'alpha gamma', '替换后内容应一致')
      const miss = await h.call('POST', '/fs/edit', { body: { path: f, search: 'zzz', replace: 'x' } })
      t.eq(miss.status, 409, '0 次出现应 409')
      t.eq(miss.json?.code, 'SEARCH_NOT_FOUND', '错误码应为 SEARCH_NOT_FOUND')
      return true
    },
  },
  {
    name: 'POST /fs/patch → unified diff / 上下文不匹配 422（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-patch.txt')
      await writeFile(f, 'line1\nline2\n')
      const diff = '@@ -1,2 +1,3 @@\n line1\n+inserted\n line2\n'
      const res = await h.call('POST', '/fs/patch', { body: { path: f, diff } })
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'patch 应 200')
      t.eq(res.json?.data?.hunks, 1, 'hunks 应为 1')
      const after = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`)
      t.eq(after.text, 'line1\ninserted\nline2\n', 'patch 后内容应一致')
      const bad = await h.call('POST', '/fs/patch', { body: { path: f, diff: '@@ -9,1 +9,1 @@\n 完全不匹配\n' } })
      t.eq(bad.status, 422, '上下文不匹配应 422')
      t.eq(bad.json?.code, 'PATCH_CONTEXT_MISMATCH', '错误码应为 PATCH_CONTEXT_MISMATCH')
      return true
    },
  },
  {
    name: 'POST /fs/append → 追加写（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-append.log')
      const r1 = await h.call('POST', '/fs/append', { body: { path: f, content: 'one' } })
      if (!implemented(r1)) return false
      t.eq(r1.status, 200, 'append 应 200')
      await h.call('POST', '/fs/append', { body: { path: f, content: 'two' } })
      const read = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`)
      t.eq(read.text, 'onetwo', '追加后内容应一致')
      return true
    },
  },
  {
    name: 'POST /fs/write → If-Match 条件写 / 412（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-write.txt')
      await writeFile(f, 'v1')
      const st = await h.call('GET', `/fs/stat?path=${encodeURIComponent(f)}`)
      if (!implemented(st)) return false
      const stale = await h.call('POST', '/fs/write', { body: { path: f, content: 'v9', ifMatch: '"0000"' } })
      t.eq(stale.status, 412, 'ETag 不匹配应 412')
      t.eq(stale.json?.code, 'PRECONDITION_FAILED', '错误码应为 PRECONDITION_FAILED')
      const ok = await h.call('POST', '/fs/write', { body: { path: f, content: 'v2', ifMatch: st.json?.data?.etag } })
      t.eq(ok.status, 200, 'ETag 匹配应 200')
      t.match(String(ok.json?.data?.etag || ''), /^"[0-9a-f]{64}"$/, '应返回新 etag')
      const read = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`)
      t.eq(read.text, 'v2', '条件写后内容应一致')
      return true
    },
  },
  {
    name: 'POST /fs/batch → 逐文件结构化结果（fs-v2）',
    run: async (h, t) => {
      await writeFile(path.join(h.dataDir, 'v2-b1.txt'), 'B1')
      const res = await h.call('POST', '/fs/batch', { body: { operations: [
        { op: 'copy', from: path.join(h.dataDir, 'v2-b1.txt'), to: path.join(h.dataDir, 'v2-b2.txt') },
        { op: 'delete', path: path.join(h.dataDir, 'v2-no-such.txt') },
      ] } })
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'batch 应 200')
      const d = res.json?.data
      t.eq(d?.total, 2, 'total 应为 2')
      t.eq(d?.succeeded, 1, 'succeeded 应为 1')
      t.eq(d?.failed, 1, 'failed 应为 1')
      t.eq(d?.results?.[0]?.ok, true, 'results[0].ok 应为 true')
      t.eq(d?.results?.[1]?.ok, false, 'results[1].ok 应为 false')
      t.eq(d?.results?.[1]?.code, 'NOT_FOUND', '失败条目应带 code')
      return true
    },
  },
  {
    name: 'POST /fs/batch → upload 操作（文本/base64、overwrite、createDirs、dryRun、体积上限）（fs-v2）',
    run: async (h, t) => {
      const probe = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(h.dataDir, 'v2-probe.txt'), content: 'x' }] } })
      if (!implemented(probe)) return false
      const up = path.join(h.dataDir, 'v2-up.txt')
      const res = await h.call('POST', '/fs/batch', { body: { operations: [
        { op: 'upload', path: up, content: 'hello upload' },
        { op: 'upload', path: path.join(h.dataDir, 'v2-up-dir', 'v2-up.bin'), contentBase64: Buffer.from([0, 1, 2, 255]).toString('base64'), createDirs: true },
      ] } })
      t.eq(res.status, 200, 'batch upload 应 200')
      t.eq(res.json?.data?.succeeded, 2, '文本+base64 两条应成功')
      t.eq(res.json?.data?.results?.[0]?.sha256, createHash('sha256').update('hello upload').digest('hex'), '文本条目应回 sha256')
      t.eq(res.json?.data?.results?.[1]?.size, 4, 'base64 条目 size 应为解码字节数')
      const read = await h.call('GET', `/fs/download?path=${encodeURIComponent(up)}`)
      t.eq(read.text, 'hello upload', '上传内容应一致')
      // overwrite=false 已存在 → ALREADY_EXISTS；true → 覆盖
      const dup = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'x' }] } })
      t.eq(dup.json?.data?.results?.[0]?.ok, false, '缺省 overwrite 不得覆盖')
      t.eq(dup.json?.data?.results?.[0]?.code, 'ALREADY_EXISTS', '错误码应为 ALREADY_EXISTS')
      const ov = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: up, content: 'y', overwrite: true }] } })
      t.eq(ov.json?.data?.results?.[0]?.ok, true, 'overwrite:true 应覆盖成功')
      // 父目录缺失：缺省 BAD_REQUEST / createDirs:true 成功
      const np = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(h.dataDir, 'a/b/c.txt'), content: 'z' }] } })
      t.eq(np.json?.data?.results?.[0]?.code, 'BAD_REQUEST', '父目录缺失应 BAD_REQUEST')
      const cd = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(h.dataDir, 'a/b/c.txt'), content: 'z', createDirs: true }] } })
      t.eq(cd.json?.data?.results?.[0]?.ok, true, 'createDirs:true 应递归建父目录')
      // dryRun：只校验不落盘
      const dr = await h.call('POST', '/fs/batch', { body: { operations: [{ op: 'upload', path: path.join(h.dataDir, 'v2-dry.txt'), content: 'dry', dryRun: true }] } })
      t.eq(dr.json?.data?.results?.[0]?.ok, true, 'dryRun 应校验通过')
      t.eq(dr.json?.data?.results?.[0]?.dryRun, true, 'dryRun 应回显 dryRun:true')
      t.eq(dr.json?.data?.results?.[0]?.size, 3, 'dryRun 应回显 size')
      const noFile = await h.call('GET', `/fs/download?path=${encodeURIComponent(path.join(h.dataDir, 'v2-dry.txt'))}`)
      t.eq(noFile.status, 404, 'dryRun 不得落盘')
      // 参数校验：缺失/双给 content、非法 base64、目标是目录、相对路径 → BAD_REQUEST
      const bad = await h.call('POST', '/fs/batch', { body: { operations: [
        { op: 'upload', path: path.join(h.dataDir, 'n1.txt') },
        { op: 'upload', path: path.join(h.dataDir, 'n2.txt'), content: 'a', contentBase64: 'YQ==' },
        { op: 'upload', path: path.join(h.dataDir, 'n3.txt'), contentBase64: '!!!' },
        { op: 'upload', path: h.dataDir, content: 'a' },
        { op: 'upload', path: 'relative.txt', content: 'a' },
      ] } })
      for (let k = 0; k < 5; k++) {
        t.eq(bad.json?.data?.results?.[k]?.ok, false, `参数校验条目 ${k} 应失败`)
        t.eq(bad.json?.data?.results?.[k]?.code, 'BAD_REQUEST', `参数校验条目 ${k} 错误码应为 BAD_REQUEST`)
      }
      // 体积保护：单条 >1MiB → PAYLOAD_TOO_LARGE；单批总和 >10MiB → PAYLOAD_TOO_LARGE
      const big1 = await h.call('POST', '/fs/batch', { body: { operations: [
        { op: 'upload', path: path.join(h.dataDir, 'v2-big1.bin'), contentBase64: Buffer.alloc(1024 * 1024 + 1).toString('base64') },
      ] } })
      t.eq(big1.json?.data?.results?.[0]?.code, 'PAYLOAD_TOO_LARGE', '单条超 1MiB 应 PAYLOAD_TOO_LARGE')
      const big2 = await h.call('POST', '/fs/batch', { body: { operations: [
        { op: 'upload', path: path.join(h.dataDir, 'v2-big2a.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
        { op: 'upload', path: path.join(h.dataDir, 'v2-big2b.bin'), contentBase64: Buffer.alloc(6 * 1024 * 1024).toString('base64') },
      ] } })
      t.eq(big2.json?.data?.results?.[1]?.code, 'PAYLOAD_TOO_LARGE', '单批总和超 10MiB 应 PAYLOAD_TOO_LARGE')
      return true
    },
  },
  {
    name: 'POST /fs/archive → zip/tar.gz 归档 + 下载句柄（fs-v2）',
    run: async (h, t) => {
      await mkdir(path.join(h.dataDir, 'v2-arc'), { recursive: true })
      await writeFile(path.join(h.dataDir, 'v2-arc', 'a.txt'), 'archived')
      const res = await h.call('POST', '/fs/archive', { body: { path: path.join(h.dataDir, 'v2-arc'), format: 'zip' } })
      if (!implemented(res)) return false
      t.eq(res.status, 200, 'archive 应 200')
      const d = res.json?.data
      t.ok(typeof d?.path === 'string' && d.size > 0, '应返回归档绝对路径与大小')
      const dl = await h.call('GET', `/fs/download?path=${encodeURIComponent(d.path)}`)
      t.eq(dl.status, 200, '归档应可通过 /fs/download 获取')
      return true
    },
  },
  {
    name: 'GET /fs/head / /fs/tail + /fs/download 区间读（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-range.bin')
      await writeFile(f, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]))
      const head = await h.call('GET', `/fs/head?path=${encodeURIComponent(f)}&bytes=3`)
      if (!implemented(head)) return false
      t.eq(head.status, 200, 'head 应 200')
      t.eq(head.text?.length, 3, 'head 应返回 3 字节')
      const tail = await h.call('GET', `/fs/tail?path=${encodeURIComponent(f)}&bytes=3`)
      t.eq(tail.status, 200, 'tail 应 200')
      const mid = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=2&length=3`)
      t.eq(mid.status, 200, 'offset/length 区间读应 200')
      const rng = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`, { headers: { range: 'bytes=1-3' } })
      t.eq(rng.status, 206, 'Range 头应 206')
      t.match(String(rng.headers['content-range'] || ''), /^bytes 1-3\//, '应返回 Content-Range')
      const over = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}&offset=999`)
      t.eq(over.status, 416, '区间越界应 416')
      t.eq(over.json?.code, 'RANGE_NOT_SATISFIABLE', '错误码应为 RANGE_NOT_SATISFIABLE')
      return true
    },
  },
  {
    name: 'Idempotency-Key 幂等重试（fs-v2）',
    run: async (h, t) => {
      const f = path.join(h.dataDir, 'v2-idem.log')
      const headers = { 'content-type': 'application/json', 'idempotency-key': `contract-${Date.now()}` }
      const r1 = await h.call('POST', '/fs/append', { body: { path: f, content: 'x' }, headers })
      if (!implemented(r1)) return false
      const r2 = await h.call('POST', '/fs/append', { body: { path: f, content: 'x' }, headers })
      t.eq(String(r2.headers['idempotent-replayed'] || ''), 'true', '重试应带 Idempotent-Replayed 头')
      const read = await h.call('GET', `/fs/download?path=${encodeURIComponent(f)}`)
      t.eq(read.text, 'x', '重试不应二次追加')
      return true
    },
  },
]
