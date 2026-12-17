// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/routes.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/routes.check.mjs — 路由齐全性（契约第 1、2 节）
//
// 从夹具的 h.app.router.routes（{method, pattern: RegExp, paramNames}）重建路径模板，
// 与 contract/routes.json 权威基准逐条比对：core 必须全部存在，degraded 也必须存在。
// 参数名不敏感（:id 与 :sessionId 视为同形）。再对 docs/openapi/healthz 做行为探测。
import { readFileSync } from 'node:fs'

const table = JSON.parse(readFileSync(new URL('../contract/routes.json', import.meta.url), 'utf8'))

/** 把路由表条目归一成 'METHOD /a/:param/b'（参数名 → :param） */
function norm(entry) {
  return `${entry.method} ${entry.path.replace(/:[a-zA-Z0-9_]+/g, ':param')}`
}

/** 从 router.routes（{method, pattern, paramNames}）重建模板并归一（参数名不敏感） */
function templatesOf(router) {
  const out = []
  for (const r of router.routes || []) {
    const names = r.paramNames || []
    let i = 0
    // HttpRouter 把 :name 编译成捕获组 ([^\/]+)：整组替换回 :name
    const tpl = r.pattern.source
      .replace(/^\^/, '')
      .replace(/\$$/, '')
      .replace(/\\\//g, '/')
      .replace(/\(\[\^\/\]\+\)/g, () => `:${names[i++] || 'param'}`)
    out.push(`${r.method} ${tpl.replace(/:[a-zA-Z0-9_]+/g, ':param')}`)
  }
  return out
}

export const checks = [
  {
    name: 'core 路由逐条存在（表级比对）',
    run: async (h, t) => {
      const have = new Set(templatesOf(h.app.router))
      const missing = table.routes.filter((r) => r.class === 'core' && !have.has(norm(r)))
      t.ok(missing.length === 0, `缺失 ${missing.length} 条 core 路由：\n  ${missing.map((r) => `${r.method} ${r.path}`).join('\n  ')}`)
    },
  },
  {
    name: 'degraded 路由逐条存在（表级比对）',
    run: async (h, t) => {
      const have = new Set(templatesOf(h.app.router))
      const missing = table.routes.filter((r) => r.class === 'degraded' && !have.has(norm(r)))
      t.ok(missing.length === 0, `缺失 ${missing.length} 条 degraded 路由（宿主不支持也必须存在并回文档化不支持形状）：\n  ${missing.map((r) => `${r.method} ${r.path}`).join('\n  ')}`)
    },
  },
  {
    name: 'docs 入口页 / Swagger reference / 静态资源可访问',
    run: async (h, t) => {
      const docs = await h.call('GET', '/docs')
      t.eq(docs.status, 200, 'GET /docs 应 200')
      const ref = await h.call('GET', '/docs/reference')
      t.eq(ref.status, 200, 'GET /docs/reference 应 200')
      const css = await h.call('GET', '/docs/assets/swagger-ui.css')
      t.eq(css.status, 200, 'GET /docs/assets/swagger-ui.css 应 200（自托管 swagger-ui）')
    },
  },
  {
    name: 'openapi.json 恒公开（免鉴权可读）',
    run: async (h, t) => {
      const res = await h.call('GET', '/openapi.json')
      t.eq(res.status, 200, 'GET /openapi.json 应 200')
      t.type(res.json?.openapi, 'string', 'openapi 字段应为 string')
    },
  },
  {
    name: 'healthz 存活探针（家族附加路由，公开）',
    run: async (h, t) => {
      const res = await h.call('GET', '/healthz')
      t.eq(res.status, 200, 'GET /healthz 应 200')
      t.eq(res.json?.ok, true, 'healthz 应返回 ok:true')
    },
  },
  {
    name: '允许的家族附加路由不得误删（questions / app-registration / resumable）',
    run: async (h, t) => {
      const sid = 'sess_contract_probe'
      const probe = async (label, promise) => {
        const res = await promise
        const isEndpointNotFound = res.status === 404 && typeof res.json?.error === 'string' && res.json.error.startsWith('Endpoint not found')
        t.ok(!isEndpointNotFound, `${label} 返回了 Endpoint not found（附加路由必须存在）`)
      }
      await probe('GET /questions', h.call('GET', '/questions'))
      await probe('GET /sessions/:id/app-registration', h.call('GET', `/sessions/${sid}/app-registration`))
      await probe('POST /sessions/:id/files/resumable', h.call('POST', `/sessions/${sid}/files/resumable`))
    },
  },
]
