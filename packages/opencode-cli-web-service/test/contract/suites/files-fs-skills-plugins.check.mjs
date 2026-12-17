// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/files-fs-skills-plugins.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/files-fs-skills-plugins.check.mjs — 会话文件 / fs / 技能 / 插件清单
//
// fs 五端点行为与 dsh src/fs.ts 同语义（错误码 DIRECTORY_UNREADABLE / ALREADY_EXISTS /
// FORBIDDEN / NOT_FOUND / BAD_REQUEST）；skills 走 harness 注入的 customSkillDirs（root=custom），
// 绝不触碰用户真实技能目录；plugins 形状 {count, family, plugins[]}。
import { writeFile, mkdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

async function createSession(h, t) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
  t.eq(res.status, 201, '先建一个会话')
  return res.json?.data?.sessionId
}

function multipart(filename, content) {
  const boundary = '----contract-boundary-' + Date.now()
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n`)
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`)
  return { body: Buffer.concat([head, Buffer.from(content), tail]), contentType: `multipart/form-data; boundary=${boundary}` }
}

export const checks = [
  {
    name: 'GET /sessions/:id/files → 目录列表形状',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      await writeFile(path.join(h.dataDir, 'contract-list.txt'), 'list-me')
      const res = await h.call('GET', `/sessions/${sid}/files`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.sessionId, sid, 'data.sessionId 应回显')
      t.type(d?.cwd, 'string', 'data.cwd 应为 string')
      t.ok('path' in (d || {}), 'data.path 字段应出现')
      t.type(d?.count, 'number', 'data.count 应为 number')
      t.type(d?.entries, 'array', 'data.entries 应为 array')
      const entry = d?.entries?.find((x) => x.name === 'contract-list.txt')
      t.ok(entry, '刚写入的文件应出现在 entries')
      t.eq(entry?.type, 'file', 'entry.type 应为 file')
      t.type(entry?.size, 'number', 'entry.size 应为 number')
      t.type(entry?.path, 'string', 'entry.path 应为 string（相对工作区，可回传 ?path=）')
    },
  },
  {
    name: 'GET /sessions/:id/files/download → 字节一致 + attachment',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      await writeFile(path.join(h.dataDir, 'contract-dl.txt'), 'download-me-bytes')
      const res = await h.call('GET', `/sessions/${sid}/files/download?path=contract-dl.txt`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.text, 'download-me-bytes', '下载内容应与写入字节一致')
      t.match(String(res.headers['content-disposition'] || ''), /attachment/, 'Content-Disposition 应为 attachment')
      const inline = await h.call('GET', `/sessions/${sid}/files/download?path=contract-dl.txt&inline=1`)
      t.eq(inline.status, 200, 'inline=1 应 200')
      t.match(String(inline.headers['content-disposition'] || ''), /inline/, 'inline=1 时应为 inline')
    },
  },
  {
    name: 'POST /sessions/:id/files 上传（原始流 + multipart）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const raw = await h.call('POST', `/sessions/${sid}/files?filename=contract-up.txt`, { raw: 'raw-upload-bytes', headers: { 'content-type': 'application/octet-stream' } })
      t.eq(raw.status, 200, '原始流上传应 200')
      const rd = raw.json?.data
      t.eq(rd?.count, 1, 'data.count 应为 1')
      t.eq(rd?.files?.[0]?.name, 'contract-up.txt', 'files[0].name 应回显文件名')
      t.type(rd?.files?.[0]?.path, 'string', 'files[0].path 应为 string')
      t.eq(rd?.files?.[0]?.size, 16, 'files[0].size 应为字节数')
      const mp = multipart('mp-file.txt', 'multipart-bytes')
      const up = await h.call('POST', `/sessions/${sid}/files`, { raw: mp.body, headers: { 'content-type': mp.contentType } })
      t.eq(up.status, 200, 'multipart 上传应 200')
      t.eq(up.json?.data?.count, 1, 'multipart count 应为 1')
      t.eq(up.json?.data?.files?.[0]?.name, 'mp-file.txt', 'multipart 应回显 filename')
    },
  },
  {
    name: 'resumable 分片路由存在（未知 uploadId → 结构化响应，不得 Endpoint not found）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const probes = [
        ['GET', `/sessions/${sid}/files/resumable/no-such-upload`],
        ['PUT', `/sessions/${sid}/files/resumable/no-such-upload?offset=0`, {}],
        ['POST', `/sessions/${sid}/files/resumable/no-such-upload/complete`, {}],
        ['DELETE', `/sessions/${sid}/files/resumable/no-such-upload`, {}],
      ]
      for (const [method, p, body] of probes) {
        const res = await h.call(method, p, body ? { body } : {})
        const isEndpointNotFound = res.status === 404 && String(res.json?.error || '').startsWith('Endpoint not found')
        t.ok(!isEndpointNotFound, `${method} ${p} 返回 Endpoint not found（路由必须存在）`)
      }
    },
  },
  {
    name: 'GET /fs/list → 形状 + all=1 文件条目 + parent/maxEntries',
    run: async (h, t) => {
      await mkdir(path.join(h.dataDir, 'contract-fs-dir'), { recursive: true })
      await writeFile(path.join(h.dataDir, 'contract-fs.txt'), 'fs-list')
      const res = await h.call('GET', `/fs/list?path=${encodeURIComponent(h.dataDir)}&all=1`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.path, h.dataDir, 'data.path 应回显目录')
      t.type(d?.home, 'string', 'data.home 应为 string')
      t.type(d?.parent, 'string', 'data.parent 应为 string')
      t.eq(d?.truncated, false, 'data.truncated 应为 false')
      t.eq(d?.maxEntries, 2000, 'data.maxEntries 应为 2000')
      t.type(d?.entries, 'array', 'data.entries 应为 array')
      const file = d?.entries?.find((x) => x.name === 'contract-fs.txt')
      t.ok(file, 'all=1 应包含文件条目')
      t.eq(file?.type, 'file', '文件条目 type 应为 file')
      t.eq(file?.hidden, false, 'hidden 应为 boolean')
      const dirsOnly = await h.call('GET', `/fs/list?path=${encodeURIComponent(h.dataDir)}`)
      t.ok(!dirsOnly.json?.data?.entries?.some((x) => x.name === 'contract-fs.txt'), '缺省只返回目录（不含文件）')
    },
  },
  {
    name: 'GET /fs/list 非绝对路径 → 400 not a fully qualified path',
    run: async (h, t) => {
      const res = await h.call('GET', '/fs/list?path=relative/path')
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      t.match(String(res.json?.error), /not a fully qualified path/, 'error 文案应与 dsh 一致')
    },
  },
  {
    name: 'GET /fs/download → 字节一致 / inline / 404',
    run: async (h, t) => {
      const file = path.join(h.dataDir, 'contract-fs-dl.txt')
      await writeFile(file, 'fs-download-bytes')
      const res = await h.call('GET', `/fs/download?path=${encodeURIComponent(file)}`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.text, 'fs-download-bytes', '内容应一致')
      const missing = await h.call('GET', `/fs/download?path=${encodeURIComponent(path.join(h.dataDir, 'no-such.txt'))}`)
      t.eq(missing.status, 404, '不存在应 404')
      t.eq(missing.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
    },
  },
  {
    name: 'POST /fs/mkdir → 200 / 重复 409 ALREADY_EXISTS / 非法 name 400',
    run: async (h, t) => {
      const res = await h.call('POST', '/fs/mkdir', { body: { path: h.dataDir, name: 'contract-mkdir' } })
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.path, 'string', 'data.path 应为 string')
      t.eq(res.json?.data?.name, 'contract-mkdir', 'data.name 应回显')
      const dup = await h.call('POST', '/fs/mkdir', { body: { path: h.dataDir, name: 'contract-mkdir' } })
      t.eq(dup.status, 409, '重名应 409')
      t.eq(dup.json?.code, 'ALREADY_EXISTS', 'code 应为 ALREADY_EXISTS')
      const bad = await h.call('POST', '/fs/mkdir', { body: { path: h.dataDir, name: 'a/b' } })
      t.eq(bad.status, 400, '含分隔符 name 应 400')
      t.eq(bad.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
    },
  },
  {
    name: 'POST /fs/upload → 保存 + 同名去重 -1 后缀 + 目录不存在 400',
    run: async (h, t) => {
      const res = await h.call('POST', `/fs/upload?path=${encodeURIComponent(h.dataDir)}&filename=fs-up.txt`, { raw: 'fs-upload-bytes', headers: { 'content-type': 'application/octet-stream' } })
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.count, 1, 'count 应为 1')
      t.eq(d?.files?.[0]?.name, 'fs-up.txt', 'files[0].name 应回显')
      const dup = await h.call('POST', `/fs/upload?path=${encodeURIComponent(h.dataDir)}&filename=fs-up.txt`, { raw: 'second', headers: { 'content-type': 'application/octet-stream' } })
      t.eq(dup.status, 200, '重名上传应 200')
      t.eq(dup.json?.data?.files?.[0]?.name, 'fs-up-1.txt', '重名应去重为 -1 后缀')
      const noDir = await h.call('POST', `/fs/upload?path=${encodeURIComponent(path.join(h.dataDir, 'no-such-dir'))}`, { raw: 'x', headers: { 'content-type': 'application/octet-stream' } })
      t.eq(noDir.status, 400, '目标目录不存在应 400')
      t.eq(noDir.json?.code, 'DIRECTORY_UNREADABLE', 'code 应为 DIRECTORY_UNREADABLE')
    },
  },
  {
    name: 'DELETE /fs/remove → 200 removed / 404 / 根目录 403 FORBIDDEN',
    run: async (h, t) => {
      const file = path.join(h.dataDir, 'contract-remove.txt')
      await writeFile(file, 'bye')
      const res = await h.call('DELETE', `/fs/remove?path=${encodeURIComponent(file)}`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.removed, true, 'data.removed 应为 true')
      const missing = await h.call('DELETE', `/fs/remove?path=${encodeURIComponent(file)}`)
      t.eq(missing.status, 404, '重复删除应 404')
      t.eq(missing.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
      const home = os.homedir()
      const forbidden = await h.call('DELETE', `/fs/remove?path=${encodeURIComponent(home)}`)
      t.eq(forbidden.status, 403, '删除用户主目录根应 403（保护性拒绝，dsh 同语义）')
      t.eq(forbidden.json?.code, 'FORBIDDEN', '403 时 code 应为 FORBIDDEN')
    },
  },
  {
    name: 'skills CRUD（root=custom，harness 注入临时目录）',
    run: async (h, t) => {
      const root = 'root=custom'
      const listed = await h.call('GET', `/skills?${root}`)
      t.eq(listed.status, 200, 'GET /skills 应 200')
      t.type(listed.json?.data?.count, 'number', 'data.count 应为 number')
      t.type(listed.json?.data?.root, 'object', 'data.root 应为 object')
      t.eq(listed.json?.data?.root?.kind, 'custom', 'root.kind 应回显 custom')
      t.type(listed.json?.data?.skills, 'array', 'data.skills 应为 array')
      const created = await h.call('POST', `/skills?${root}`, { raw: JSON.stringify({ name: 'contract-skill', description: '契约测试技能', content: 'hello skill body' }), headers: { 'content-type': 'application/json' } })
      t.eq(created.status, 200, 'POST /skills（JSON）应 200')
      const got = await h.call('GET', `/skills/contract-skill?${root}`)
      t.eq(got.status, 200, 'GET /skills/:name 应 200')
      t.eq(got.json?.data?.name, 'contract-skill', 'name 应回显')
      t.eq(got.json?.data?.description, '契约测试技能', 'description 应回显')
      t.match(String(got.json?.data?.content ?? ''), /hello skill body/, 'data.content 应含正文')
      const body = await h.call('GET', `/skills/contract-skill/body?${root}`)
      t.eq(body.status, 200, 'GET body 应 200')
      t.match(String(body.text || ''), /hello skill body/, 'body 应返回 SKILL.md 原文（text/markdown）')
      t.match(String(body.headers['content-disposition'] || ''), /attachment/, 'body 应带 attachment 头')
      const put = await h.call('PUT', `/skills/contract-skill?${root}`, { body: { description: '契约测试技能-改' } })
      t.eq(put.status, 200, 'PUT 应 200')
      const after = await h.call('GET', `/skills/contract-skill?${root}`)
      t.eq(after.json?.data?.description, '契约测试技能-改', 'PUT 后 description 应更新')
      const del = await h.call('DELETE', `/skills/contract-skill?${root}`)
      t.eq(del.status, 200, 'DELETE 应 200')
      const gone = await h.call('GET', `/skills/contract-skill?${root}`)
      t.eq(gone.status, 404, '删除后应 404 NOT_FOUND')
    },
  },
  {
    name: 'GET /plugins → {count, family, plugins[]}',
    run: async (h, t) => {
      const res = await h.call('GET', '/plugins')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.count, 'number', 'data.count 应为 number')
      t.type(d?.family, 'string', 'data.family 应为 string')
      t.type(d?.plugins, 'array', 'data.plugins 应为 array')
      if (Array.isArray(d?.plugins) && d.plugins.length) {
        const p = d.plugins[0]
        t.type(p?.name, 'string', 'plugins[].name 应为 string')
      }
    },
  },
]
