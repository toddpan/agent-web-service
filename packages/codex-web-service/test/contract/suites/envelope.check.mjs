// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/envelope.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/envelope.check.mjs — 响应信封与鉴权（契约第 1 节）
//
// 成功 {ok:true,data,timestamp}；失败 {ok:false,error,code?,timestamp}；
// 未知路由 404 NOT_FOUND；鉴权 401 UNAUTHORIZED；JSON 解析失败 400 BAD_REQUEST；
// 体积超限 413 PAYLOAD_TOO_LARGE；管理面跨源 403 FORBIDDEN_ORIGIN。
export const checks = [
  {
    name: '成功信封：GET /ping → ok/data/timestamp',
    run: async (h, t) => {
      const res = await h.call('GET', '/ping')
      t.eq(res.status, 200, 'GET /ping 应 200')
      t.eq(res.json?.ok, true, 'ok 应为 true')
      t.type(res.json?.data, 'object', 'data 应为 object')
      t.type(res.json?.timestamp, 'number', 'timestamp 应为 number')
      t.ok(res.json.timestamp > 0, 'timestamp 应为正数毫秒')
    },
  },
  {
    name: '未知路由 404：Endpoint not found… + code NOT_FOUND',
    run: async (h, t) => {
      const res = await h.call('GET', '/definitely-not-a-route-xyz')
      t.eq(res.status, 404, '应 404')
      t.eq(res.json?.ok, false, 'ok 应为 false')
      t.eq(res.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
      // dsh 文案为 'Endpoint not found'；兄弟插件带 URL 后缀（'Endpoint not found: <url>'）——既有差异，允许
      t.match(String(res.json?.error), /^Endpoint not found/, 'error 应以 Endpoint not found 开头')
    },
  },
  {
    name: '数据面鉴权 401/放行（Bearer 与 X-API-Key）',
    run: async (h, t) => {
      // 建一条 Key 并开启鉴权
      const created = await h.call('POST', '/api-keys', { body: { name: 'contract-auth-key' } })
      t.eq(created.status, 201, 'POST /api-keys 应 201')
      const plaintext = created.json?.data?.plaintext
      t.type(plaintext, 'string', '新建 Key 应返回 plaintext')
      const on = await h.call('PUT', '/api-keys/auth', { body: { enabled: true } })
      t.eq(on.status, 200, 'PUT /api-keys/auth 开启鉴权应 200')
      try {
        const denied = await h.call('GET', '/sessions')
        t.eq(denied.status, 401, '无 Key 请求应 401')
        t.eq(denied.json?.code, 'UNAUTHORIZED', 'code 应为 UNAUTHORIZED')
        t.eq(denied.json?.error, 'Unauthorized: Invalid or missing API key', '401 error 文案应一致')
        const bad = await h.call('GET', '/sessions', { headers: { authorization: 'Bearer wrong-key-value' } })
        t.eq(bad.status, 401, '错误 Key 应 401')
        const okBearer = await h.call('GET', '/sessions', { headers: { authorization: `Bearer ${plaintext}` } })
        t.eq(okBearer.status, 200, 'Bearer <key> 应放行')
        const okHeader = await h.call('GET', '/sessions', { headers: { 'x-api-key': plaintext } })
        t.eq(okHeader.status, 200, 'X-API-Key 应放行')
      } finally {
        // 恢复鉴权关闭，避免污染同 suite 后续检查
        await h.call('PUT', '/api-keys/auth', { body: { enabled: false, confirm: 'disable-auth' } })
      }
    },
  },
  {
    name: 'JSON 解析失败 400 BAD_REQUEST',
    run: async (h, t) => {
      const res = await h.call('POST', '/sessions', { raw: '{oops-not-json', headers: { 'content-type': 'application/json' } })
      t.eq(res.status, 400, '坏 JSON 应 400')
      t.eq(res.json?.ok, false, 'ok 应为 false')
      t.eq(res.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
    },
  },
  {
    name: '体积超限 413 PAYLOAD_TOO_LARGE（原始体上传路由）',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      t.eq(created.status, 201, '先建一个会话')
      const sid = created.json?.data?.sessionId
      t.type(sid, 'string', 'sessionId 应为 string')
      const limit = Number(h.cfg?.maxUploadBytes) || 64 * 1024
      const big = Buffer.alloc(limit + 1024, 0x61)
      let res
      try {
        res = await h.call('POST', `/sessions/${sid}/files`, { raw: big, headers: { 'content-type': 'application/octet-stream', 'x-filename': 'big.bin' } })
      } catch (e) {
        // 放宽（与 dsh 基线同行为）：读体超限时 dsh/兄弟实现直接 req.destroy()，
        // 413 响应未必能送达客户端，连接被重置同样证明服务端拒收了大体
        t.match(String(e?.cause?.code || e?.code || e), /(ECONNRESET|EPIPE|UND_ERR|fetch failed|aborted|socket)/i, `超限体应拒收（413 或连接重置），实际错误：${e.message}`)
        return
      }
      t.eq(res.status, 413, '超限体应 413')
      t.eq(res.json?.code, 'PAYLOAD_TOO_LARGE', 'code 应为 PAYLOAD_TOO_LARGE')
    },
  },
  {
    name: 'CORS 预检 OPTIONS 204 且带 Allow 头',
    run: async (h, t) => {
      const res = await h.call('OPTIONS', '/sessions', { headers: { origin: 'http://127.0.0.1:9' } })
      t.eq(res.status, 204, 'OPTIONS 应 204')
      t.type(res.headers['access-control-allow-methods'], 'string', '应带 Access-Control-Allow-Methods')
    },
  },
  {
    name: '管理面跨源请求 403 FORBIDDEN_ORIGIN',
    run: async (h, t) => {
      const res = await h.call('GET', '/api-keys', { headers: { origin: 'http://evil.example', host: new URL(h.base).host } })
      t.eq(res.status, 403, '跨源管理面请求应 403')
      t.eq(res.json?.code, 'FORBIDDEN_ORIGIN', 'code 应为 FORBIDDEN_ORIGIN')
    },
  },
]
