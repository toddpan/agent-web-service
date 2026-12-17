// routes.mjs — oneNat Relay 的 11 条管理面路由（宿主无关，双路由器兼容）
// 移植自 dsh-web-service@0.10.4 src/onenat-relay.ts 的 registerOnenatRelayRoutes。
// 兼容两种路由器：
//   - dsh 风格 HttpRouter：add(method, path, handler, { auth, deferBody })，deferBody=true 时
//     POST 体不在 router 预读，handler 收到 body=null 后自行 readJsonBody(req)（鉴权先于读体）；
//   - 兄弟插件 server/http.mjs HttpRouter：add(method, path, handler, { rawBody, auth })，
//     不支持 deferBody（未知选项被忽略），POST 体已预读为 JSON 直接作为 handler 第 5 参传入。
// 两种情况下处理逻辑一致：先鉴权（本机 GUI 同源令牌 或 宿主 rejectAdmin），再取体、再执行。
//
// @param {object} router      上述两种路由器之一
// @param {object} options
// @param {OnenatRelay} options.relay            relay.mjs 的实例
// @param {(req, res) => Promise<boolean>} options.rejectAdmin
//        宿主的管理面鉴权（返回 true 表示请求已被终结）。兄弟插件 server/routes/keys.mjs
//        已有同名函数（按需导出），部分应用掉 store/opts 即可：rejectAdmin: (req, res) => rejectAdminDsh(req, res, store, opts)
// @param {(res, status, payload) => void} [options.sendJson]
//        宿主的 sendJson（补 timestamp 信封）。缺省用内置实现。
// @param {(req) => Promise<object>} [options.readJsonBody]
//        严格的 JSON 体读取（dsh 风格：限 16 KiB、仅 application/json、抛 err.status）。
//        缺省用 relay.mjs 内置实现；兄弟插件可传自家 readJsonBody。
// @param {string} [options.hostLabel]           403 文案里的宿主名，缺省取 relay.hostLabel
import { readJsonBody as defaultReadJsonBody } from './relay.mjs'

/** 与 dsh/兄弟插件 server 的 sendJson 同形：补 timestamp、Content-Type/Length。 */
function defaultSendJson(res, statusCode, payload) {
  if (res.headersSent) return
  payload.timestamp = Date.now()
  const data = JSON.stringify(payload)
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(data))
  res.end(data)
}

/** deferBody（dsh）路径下 body=null，需自行读取；兄弟插件路径 body 已是对象。 */
async function pickBody(body, req, readJsonBody) {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body
  if (typeof readJsonBody === 'function') return await readJsonBody(req)
  return {}
}

/**
 * 注册 oneNat Relay 全部 11 条路由：
 *   GET  /onenat-relay                → relay.status()
 *   POST /onenat-relay/device/start   → relay.startDeviceAuth({ serverUrl?, name? })
 *   POST /onenat-relay/device/cancel  → relay.cancelDeviceAuth()
 *   POST /onenat-relay/start          → relay.start()
 *   POST /onenat-relay/stop           → relay.stop()
 *   POST /onenat-relay/unbind         → relay.unbind()
 *   GET  /onenat-relay/client/update  → relay.checkClientUpdate()
 *   POST /onenat-relay/client/install → relay.installClient({ force? })
 *   POST /onenat-relay/client/upgrade → relay.upgradeClient(force)
 *   GET  /onenat-relay/client/logs    → relay.clientLogs()
 *   GET  /onenat-relay/local-token    → 本机回环同源临时令牌（专用安全头）
 * 全部 auth:'admin'（跳过数据面闸门，鉴权在 handler 内做）。
 */
export function registerOnenatRelayRoutes(router, options) {
  const relay = options.relay
  const rejectAdmin = options.rejectAdmin
  if (!relay || typeof rejectAdmin !== 'function') {
    throw new Error('registerOnenatRelayRoutes requires relay and rejectAdmin')
  }
  const sendJson = options.sendJson || defaultSendJson
  const readJsonBody = options.readJsonBody || defaultReadJsonBody
  const hostLabel = options.hostLabel || relay.hostLabel || '本服务'

  router.get('/onenat-relay/local-token', (req, res) => {
    res.removeHeader('Access-Control-Allow-Origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const token = relay.localSetupToken(req)
    sendJson(res, token ? 200 : 403, token
      ? { ok: true, data: { token } }
      : { ok: false, error: `请在本机 ${hostLabel} 界面中操作，或输入管理令牌` })
  }, { auth: 'admin' })

  const register = (method, endpoint, action) => {
    router.add(method, '/onenat-relay' + endpoint, async (req, res, _params, _query, body) => {
      if (!relay.localSetupAuthorized(req) && await rejectAdmin(req, res)) return
      try {
        sendJson(res, 200, { ok: true, data: await action(req, body) })
      } catch (err) {
        sendJson(res, err?.status || 400, {
          ok: false,
          code: err?.code || 'ONENAT_RELAY_FAILED',
          error: err?.message || 'oneNat Relay 操作失败',
        })
      }
    }, { auth: 'admin', deferBody: method === 'POST' })
  }

  register('GET', '', () => relay.status())
  register('POST', '/device/start', async (req, body) => {
    const payload = await pickBody(body, req, readJsonBody)
    return relay.startDeviceAuth({
      serverUrl: typeof payload.serverUrl === 'string' ? payload.serverUrl : undefined,
      name: typeof payload.name === 'string' ? payload.name : undefined,
    })
  })
  register('POST', '/device/cancel', () => relay.cancelDeviceAuth())
  register('POST', '/start', () => relay.start())
  register('POST', '/stop', () => relay.stop())
  register('POST', '/unbind', () => relay.unbind())
  register('GET', '/client/update', () => relay.checkClientUpdate())
  register('POST', '/client/install', async (req, body) => {
    const payload = await pickBody(body, req, readJsonBody)
    return relay.installClient({ force: payload.force === true })
  })
  register('POST', '/client/upgrade', async (req, body) => {
    const payload = await pickBody(body, req, readJsonBody)
    return relay.upgradeClient(payload.force === true)
  })
  register('GET', '/client/logs', () => relay.clientLogs())
}
