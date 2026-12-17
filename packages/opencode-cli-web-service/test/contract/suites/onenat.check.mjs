// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/onenat.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/onenat.check.mjs — oneNat Relay 11 条路由（契约 3.7，FakeOnenatRelay 夹具）
//
// 响应形状与 dsh OnenatRelay 一致：status 视图 {bound, serverUrl, defaultServerUrl, owner,
// deviceName, autoStart, pendingAuth?, tunnel, error?}；device/start 返回 Omit<..., 'deviceCode'>；
// local-token 仅本机回环同源可取（带 X-Forwarded-For → 403）。
export const checks = [
  {
    name: 'GET /onenat-relay → OnenatRelayStatus（未绑定态）',
    run: async (h, t) => {
      const res = await h.call('GET', '/onenat-relay')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.bound, false, '未绑定时 bound 应为 false')
      t.type(d?.serverUrl, 'string', 'serverUrl 应为 string')
      t.type(d?.defaultServerUrl, 'string', 'defaultServerUrl 应为 string')
      t.eq(d?.owner, '', "未绑定时 owner 应为 ''")
      t.type(d?.deviceName, 'string', 'deviceName 应为 string')
      t.type(d?.autoStart, 'boolean', 'autoStart 应为 boolean')
      t.type(d?.tunnel, 'object', 'tunnel 应为 object（OnenatTunnel.status() 形状）')
      t.ok(!('pendingAuth' in (d || {})) || d.pendingAuth === undefined, '未绑定时不应有 pendingAuth')
    },
  },
  {
    name: 'POST /onenat-relay/device/start → Omit<PendingDeviceAuth, deviceCode>（不含 deviceCode）',
    run: async (h, t) => {
      const res = await h.call('POST', '/onenat-relay/device/start', { body: { name: 'contract-device' } })
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.userCode, 'string', 'userCode 应为 string')
      t.type(d?.verificationUri, 'string', 'verificationUri 应为 string')
      t.type(d?.verificationUriComplete, 'string', 'verificationUriComplete 应为 string')
      t.type(d?.expiresAt, 'number', 'expiresAt 应为 number')
      t.type(d?.intervalSec, 'number', 'intervalSec 应为 number')
      t.eq(d?.deviceName, 'contract-device', 'deviceName 应回显')
      t.ok(!('deviceCode' in (d || {})), 'device/start 响应不得包含 deviceCode（Omit 语义）')
      // 状态联动：status 出现 pendingAuth；cancel 后消失
      const status = await h.call('GET', '/onenat-relay')
      t.ok(status.json?.data?.pendingAuth, 'start 后 status 应带 pendingAuth')
      t.ok(!('deviceCode' in (status.json?.data?.pendingAuth || {})), 'pendingAuth 也不含 deviceCode')
      const cancel = await h.call('POST', '/onenat-relay/device/cancel')
      t.eq(cancel.status, 200, 'device/cancel 应 200')
      t.eq(cancel.json?.data?.bound, false, 'device/cancel 回 OnenatRelayStatus')
      const after = await h.call('GET', '/onenat-relay')
      t.ok(!after.json?.data?.pendingAuth, 'cancel 后 pendingAuth 应消失')
    },
  },
  {
    name: 'POST /onenat-relay/start|stop|unbind → 200 OnenatRelayStatus',
    run: async (h, t) => {
      for (const p of ['/onenat-relay/start', '/onenat-relay/stop', '/onenat-relay/unbind']) {
        const res = await h.call('POST', p)
        t.eq(res.status, 200, `POST ${p} 应 200`)
        const d = res.json?.data
        t.type(d?.bound, 'boolean', `${p} data.bound 应为 boolean（OnenatRelayStatus）`)
        t.type(d?.tunnel, 'object', `${p} data.tunnel 应为 object`)
      }
    },
  },
  {
    name: 'GET /onenat-relay/client/update → {installed, current, latest, updateAvailable}',
    run: async (h, t) => {
      const res = await h.call('GET', '/onenat-relay/client/update')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.installed, 'boolean', 'installed 应为 boolean')
      t.type(d?.current, 'string', 'current 应为 string')
      t.type(d?.latest, 'string', 'latest 应为 string')
      t.type(d?.updateAvailable, 'boolean', 'updateAvailable 应为 boolean')
    },
  },
  {
    name: 'POST /onenat-relay/client/install|upgrade → 200',
    run: async (h, t) => {
      const install = await h.call('POST', '/onenat-relay/client/install', { body: { force: false } })
      t.eq(install.status, 200, 'install 应 200')
      t.eq(install.json?.ok, true, 'install ok 应为 true')
      const upgrade = await h.call('POST', '/onenat-relay/client/upgrade', { body: { force: false } })
      t.eq(upgrade.status, 200, 'upgrade 应 200')
      t.eq(upgrade.json?.ok, true, 'upgrade ok 应为 true')
    },
  },
  {
    name: 'GET /onenat-relay/client/logs → {lines: string[]}',
    run: async (h, t) => {
      const res = await h.call('GET', '/onenat-relay/client/logs')
      t.eq(res.status, 200, '应 200')
      const lines = res.json?.data?.lines
      t.type(lines, 'array', 'data.lines 应为 array')
      if (Array.isArray(lines) && lines.length) t.type(lines[0], 'string', 'lines[] 应为 string')
    },
  },
  {
    name: 'GET /onenat-relay/local-token（回环同源）→ 200 {token} + 安全响应头',
    run: async (h, t) => {
      const res = await h.call('GET', '/onenat-relay/local-token')
      t.eq(res.status, 200, '本机回环同源应 200')
      t.type(res.json?.data?.token, 'string', 'data.token 应为 string')
      t.eq(res.headers['cross-origin-resource-policy'], 'same-origin', '应带 Cross-Origin-Resource-Policy: same-origin')
      t.eq(res.headers['x-content-type-options'], 'nosniff', '应带 X-Content-Type-Options: nosniff')
      t.ok(!res.headers['access-control-allow-origin'], '不得带 CORS 头（去掉 Access-Control-Allow-Origin）')
    },
  },
  {
    name: 'GET /onenat-relay/local-token 带 X-Forwarded-For → 403（防代理伪造本机）',
    run: async (h, t) => {
      const res = await h.call('GET', '/onenat-relay/local-token', { headers: { 'x-forwarded-for': '1.2.3.4' } })
      t.eq(res.status, 403, '带 X-Forwarded-For 应 403')
      t.eq(res.json?.ok, false, 'ok 应为 false')
      t.match(String(res.json?.error || ''), /请在本机 .* 界面中操作/, 'error 文案应为「请在本机 <宿主> 界面中操作，或输入管理令牌」')
      const realIp = await h.call('GET', '/onenat-relay/local-token', { headers: { 'x-real-ip': '5.6.7.8' } })
      t.eq(realIp.status, 403, '带 X-Real-IP 同样 403')
    },
  },
]
