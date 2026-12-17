// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/openapi.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/openapi.check.mjs — OpenAPI 声明集合（契约 3.5）
//
// 兄弟插件 GET /openapi.json 的操作集合必须 ⊇ dsh 0.10.4 的全部操作
// （contract/openapi-dsh-0.10.4.json；dsh 的 paths['/model-node'] 是非标准 description 键，不要求复制），
// 另须声明 POST /api-keys/{id}/reveal（契约 2 节 keys 注记）与 /onenat-relay/* 全部 11 条。
// /fs/* 五端点的参数声明必须与 dsh 逐项一致（参照 dsh scripts/test-openapi-fs.mjs 的断言）。
// 家族路由声明的响应码集合必须与 contract/openapi-responses.json 逐条相等（宿主专属差异除外）。
import { readFileSync } from 'node:fs'

const dshSpec = JSON.parse(readFileSync(new URL('../contract/openapi-dsh-0.10.4.json', import.meta.url), 'utf8'))
const responsesTable = JSON.parse(readFileSync(new URL('../contract/openapi-responses.json', import.meta.url), 'utf8'))

/** 路径参数归一：/sessions/{id} 与 /sessions/:id → /sessions/{} */
const normPath = (p) => p.replace(/\{[^}]+\}/g, '{}').replace(/\/:[^/]+/g, '/{}')

function opsOf(spec) {
  const ops = []
  for (const [p, methods] of Object.entries(spec?.paths || {})) {
    for (const m of Object.keys(methods || {})) {
      if (['get', 'post', 'put', 'patch', 'delete'].includes(m)) ops.push(`${m.toUpperCase()} ${p}`)
    }
  }
  return ops
}

/** 参数声明归一：'in:name' 或 'in:name!'（required）排序后拼接 */
function paramsOf(spec, p, m) {
  return (spec?.paths?.[p]?.[m]?.parameters || [])
    .map((x) => `${x.in}:${x.name}${x.required ? '!' : ''}`)
    .sort()
}

async function loadSpec(h, t) {
  const res = await h.call('GET', '/openapi.json')
  t.eq(res.status, 200, 'GET /openapi.json 应 200')
  return res.json
}

export const checks = [
  {
    name: 'openapi.json 200 且 openapi 版本 3.0.x',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      t.match(String(spec?.openapi || ''), /^3\.0\./, 'openapi 字段应为 3.0.x')
    },
  },
  {
    name: '声明集合 ⊇ dsh 0.10.4 全部操作（逐条列出缺口）',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      const have = new Set(opsOf(spec))
      const want = opsOf(dshSpec)
      const missing = want.filter((o) => !have.has(o))
      t.ok(missing.length === 0, `OpenAPI 缺失 ${missing.length} 条 dsh 已声明操作：\n  ${missing.sort().join('\n  ')}`)
    },
  },
  {
    name: '声明 POST /api-keys/{id}/reveal（契约 keys 注记）',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      const declared = Object.keys(spec?.paths || {}).some(
        (p) => p === '/api-keys/{id}/reveal' || p === '/api-keys/:id/reveal',
      ) && !!spec.paths['/api-keys/{id}/reveal']?.post
      t.ok(declared, "OpenAPI 应声明 POST /api-keys/{id}/reveal（reveal 是管理面核心能力，/docs 消费方需要它）")
    },
  },
  {
    name: '声明 /onenat-relay/* 全部 11 条操作',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      const have = new Set(opsOf(spec))
      const want = [
        'GET /onenat-relay',
        'POST /onenat-relay/device/start',
        'POST /onenat-relay/device/cancel',
        'POST /onenat-relay/start',
        'POST /onenat-relay/stop',
        'POST /onenat-relay/unbind',
        'GET /onenat-relay/client/update',
        'POST /onenat-relay/client/install',
        'POST /onenat-relay/client/upgrade',
        'GET /onenat-relay/client/logs',
        'GET /onenat-relay/local-token',
      ]
      const missing = want.filter((o) => !have.has(o))
      t.ok(missing.length === 0, `OpenAPI 缺失 ${missing.length} 条 /onenat-relay 操作：\n  ${missing.join('\n  ')}`)
    },
  },
  {
    name: 'fs 五端点参数声明与 dsh 逐项一致（list/download/mkdir/remove/upload）',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      const problems = []
      const cmpParams = (p, m) => {
        const want = paramsOf(dshSpec, p, m)
        const got = paramsOf(spec, p, m)
        if (JSON.stringify(want) !== JSON.stringify(got)) problems.push(`${m.toUpperCase()} ${p} 参数：dsh=${JSON.stringify(want)} 实际=${JSON.stringify(got)}`)
      }
      cmpParams('/fs/list', 'get')
      cmpParams('/fs/download', 'get')
      cmpParams('/fs/remove', 'delete')
      cmpParams('/fs/upload', 'post')
      // /fs/mkdir：JSON body 必填 {path, name}
      const mk = spec?.paths?.['/fs/mkdir']?.post?.requestBody?.content?.['application/json']?.schema
      const mkDsh = dshSpec.paths['/fs/mkdir'].post.requestBody.content['application/json'].schema
      if (!mk) problems.push('/fs/mkdir post 缺 application/json requestBody')
      else if (JSON.stringify([...(mk.required || [])].sort()) !== JSON.stringify([...(mkDsh.required || [])].sort())) {
        problems.push(`/fs/mkdir body required：dsh=${JSON.stringify(mkDsh.required)} 实际=${JSON.stringify(mk.required)}`)
      }
      // /fs/upload：multipart + 原始流两种 body 都要声明
      const up = spec?.paths?.['/fs/upload']?.post?.requestBody?.content || {}
      if (!up['multipart/form-data']) problems.push('/fs/upload 未声明 multipart/form-data body')
      if (!up['application/octet-stream']) problems.push('/fs/upload 未声明 application/octet-stream（原始流）body')
      // 不允许声明未实现的方法
      const allowed = { '/fs/list': ['get'], '/fs/download': ['get'], '/fs/upload': ['post'], '/fs/mkdir': ['post'], '/fs/remove': ['delete'] }
      for (const [p, ops] of Object.entries(spec?.paths || {})) {
        if (!p.startsWith('/fs/')) continue
        for (const m of Object.keys(ops || {})) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue
          if (!allowed[p]?.includes(m)) problems.push(`${p} 声明了未实现的 ${m.toUpperCase()}（dsh 无此操作）`)
        }
      }
      t.ok(problems.length === 0, `fs 声明与 dsh 不一致 ${problems.length} 处：\n  ${problems.join('\n  ')}`)
    },
  },
  {
    name: '家族路由声明的响应码集合与契约表逐条相等（宿主专属操作除外）',
    run: async (h, t) => {
      const spec = await loadSpec(h, t)
      const problems = []
      const seen = new Set()
      for (const [p, methods] of Object.entries(spec?.paths || {})) {
        for (const [m, op] of Object.entries(methods || {})) {
          if (!['get', 'post', 'put', 'patch', 'delete'].includes(m)) continue
          const key = `${m.toUpperCase()} ${normPath(p)}`
          if (key in responsesTable.meta.hostSpecific) continue // 确属宿主能力差异，各自如实声明
          const want = responsesTable.operations[key]
          if (!want) continue // 宿主私有扩展（不在家族表内），不约束
          seen.add(key)
          const got = Object.keys(op?.responses || {}).sort()
          if (JSON.stringify(got) !== JSON.stringify(want)) problems.push(`${key}：契约=${JSON.stringify(want)} 实际=${JSON.stringify(got)}`)
        }
      }
      const missing = Object.keys(responsesTable.operations).filter((k) => !seen.has(k))
      if (missing.length) problems.push(`未声明的家族操作 ${missing.length} 条：${missing.sort().join(', ')}`)
      t.ok(problems.length === 0, `OpenAPI 声明响应码与契约表不一致 ${problems.length} 处：\n  ${problems.join('\n  ')}`)
    },
  },
]
