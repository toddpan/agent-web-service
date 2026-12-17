// routes/workbuddy.mjs — WorkBuddy 节点接入路由（形状对齐 dsh-web-service /node-connection/*，
// 从 src/node-onboarding.ts registerNodeOnboardingRoutes 移植）。
// 安全模型与 API Key 管理面一致：仅允许本机（回环）访问、拒绝跨源（复用 keys.mjs rejectAdmin）；
// /v1/* 安全节点协议由 NodeRuntime.handle 在 router 之前拦截（见 service.mjs），不经过本路由表。
import { sendJson } from '../http.mjs'
import { rejectAdmin } from './keys.mjs'

/** Authenticate first, then parse a small JSON object; no long client body occupies memory pre-auth. */
async function readSettings(req, body) {
  if (body && typeof body === 'object' && !Array.isArray(body)) return body
  throw Object.assign(new Error('请使用 JSON 请求'), { status: 400 })
}

export function registerWorkBuddyRoutes(router, cfg, keyStore, node) {
  // 本机 GUI 专用一次性 setup token（供设置页经 X-Node-Setup-Token 免管理令牌调用其余端点）
  router.get('/workbuddy/local-token', (req, res) => {
    res.removeHeader('Access-Control-Allow-Origin')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    const token = node.localSetupToken(req)
    sendJson(res, token ? 200 : 403, token ? { ok: true, data: { token } } : { ok: false, error: '请在这台机器的本服务界面中登录绑定，或使用管理令牌' })
  }, { auth: 'admin' })

  const register = (method, endpoint, action) => {
    router.add(method, '/workbuddy' + endpoint, async (req, res, _params, _query, body) => {
      // connect/pairing 语义上允许不带 setup token（配对结果浏览器端展示），其余端点
      // 需本机 GUI setup token 或管理令牌（与 dsh-web-service 一致）。
      const localOk = endpoint !== '/connect' && endpoint !== '/pairing' && node.localSetupAuthorized(req)
      if (!localOk && await rejectAdmin(req, res, keyStore)) return
      try { sendJson(res, 200, { ok: true, data: await action(req, body) }) }
      catch (err) {
        sendJson(res, err.status || 400, { ok: false, code: err.code || 'NODE_CONNECTION_FAILED', error: err.message || '节点连接失败' })
      }
    }, { auth: 'admin' })
  }

  register('GET', '', () => node.status())
  register('POST', '/login', async (req, body) => node.loginAndBind(await readSettings(req, body)))
  register('POST', '/bind', () => node.loginAndBind())
  register('POST', '/connect', async (req, body) => node.connect(await readSettings(req, body)))
  register('POST', '/pairing', () => node.connect())
  register('POST', '/stop', () => node.stop())
  register('POST', '/workspace', async (req, body) => node.saveWorkspace(await readSettings(req, body)))
  register('POST', '/forget-password', () => node.forgetPassword())
  register('GET', '/fs-dirs', req => node.listDirectories(req.url))
  register('GET', '/onenat/update', () => node.checkOnenatUpdate())
  register('POST', '/onenat/install', async (req, body) => node.installOnenatClient({ force: body?.force === true }))
  register('POST', '/onenat/upgrade', async (req, body) => node.upgradeOnenat(body?.force === true))
  register('GET', '/onenat/logs', () => node.onenatLogs())
}
