// routes/onenat.mjs — ONENAT 客户端集成路由（从 dsh-web-service node-onboarding 同步移植，0.8.1）
// 对齐参考实现的端点族（/onenat/update、/onenat/install、/onenat/upgrade、/onenat/logs），
// 并补齐状态/连接/停止/受管配置/远端状态的直接入口（参考实现中这些能力经 node-connection 暴露，
// pi-web-service 没有节点绑定子系统，因此直接以 /onenat/* 一级路由开放同一形状）。
// 安全模型与 API Key 管理面一致：仅允许本机（回环）访问、拒绝跨源（复用 keys.mjs rejectAdmin）。
import { sendJson } from '../http.mjs'
import { rejectAdmin } from './keys.mjs'

export function registerOnenatRoutes(router, cfg, tunnel) {
  const wrap = handler => async (req, res, _p, _q, body) => {
    if (await rejectAdmin(req, res)) return
    try {
      sendJson(res, 200, { ok: true, data: await handler(req, body) })
    } catch (err) {
      sendJson(res, err?.status || 400, { ok: false, error: err?.message || 'ONENAT 操作失败', code: err?.code || 'ONENAT_FAILED' })
    }
  }

  // 状态视图：configured/managed/installed/running/phase/publicUrl/origin/installProgress/settings（密码不回传）
  router.get('/onenat/status', wrap(() => tunnel.status()), { auth: 'admin' })

  // 连接：带 serverUrl/username/password/name 等字段时走直连 ONENAT 兜底（ensure），
  // 否则按已保存的受管配置启动（start）。对齐参考 /node-connection/connect 与 /pairing 的合并语义。
  router.post('/onenat/connect', wrap((_req, body) => {
    const settings = body && typeof body === 'object' && body.serverUrl ? body : undefined
    return settings ? tunnel.ensure(settings) : tunnel.start()
  }), { auth: 'admin' })

  // 注入受管配置并启动（WorkBuddy provision 流程：config 为 onenat 客户端 YAML，≤64KB）
  router.post('/onenat/managed', wrap((_req, body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw Object.assign(new Error('ONENAT 受管配置 JSON 无效'), { status: 400, code: 'BAD_REQUEST' })
    }
    if (typeof body.config !== 'string' || body.config.length > 64 * 1024) {
      throw Object.assign(new Error('ONENAT 受管配置不完整'), { status: 400, code: 'BAD_REQUEST' })
    }
    return tunnel.startManaged(body)
  }), { auth: 'admin' })

  // 以 WorkBuddy 后端回传的权威状态更新远端在线视图（绝不虚构公网 URL）
  router.post('/onenat/remote-state', wrap((_req, body) => tunnel.updateRemoteState(body && typeof body === 'object' ? body : {})), { auth: 'admin' })

  router.post('/onenat/start', wrap(() => tunnel.start()), { auth: 'admin' })
  router.post('/onenat/stop', wrap(() => tunnel.stop()), { auth: 'admin' })

  // 检查 GitHub Releases 新版本
  router.get('/onenat/update', wrap(() => tunnel.checkUpdate()), { auth: 'admin' })

  // 手动下载/安装客户端（不要求已配置；{force:true} 强制重装）
  router.post('/onenat/install', wrap((_req, body) => tunnel.installClient({ force: body?.force === true })), { auth: 'admin' })

  // 升级到最新 release（{force:true} 跳过版本比较；失败时旧进程照常恢复）
  router.post('/onenat/upgrade', wrap((_req, body) => tunnel.upgrade({ force: body?.force === true })), { auth: 'admin' })

  // 客户端最近输出（已脱敏环形缓冲，设置页展示用）
  router.get('/onenat/logs', wrap(() => ({ lines: tunnel.tailLogs(80) })), { auth: 'admin' })
}
