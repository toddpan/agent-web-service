// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/keys.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/keys.check.mjs — API Key 管理（契约第 2 节 keys，形状对齐 dsh api-keys.ts + api-keys-store.ts）
//
// 管理面策略：回环免管理令牌（兄弟插件既有策略，允许）；跨源拒绝在 envelope suite 覆盖。
export const checks = [
  {
    name: 'GET /api-keys → authEnabled/activeKeyCount/storeDegraded/keys',
    run: async (h, t) => {
      const res = await h.call('GET', '/api-keys')
      t.eq(res.status, 200, '应 200（回环免管理令牌）')
      const d = res.json?.data
      t.type(d?.authEnabled, 'boolean', 'data.authEnabled 应为 boolean')
      t.type(d?.authEnforcedByConfig, 'boolean', 'data.authEnforcedByConfig 应为 boolean')
      t.type(d?.activeKeyCount, 'number', 'data.activeKeyCount 应为 number')
      t.type(d?.storeDegraded, 'boolean', 'data.storeDegraded 应为 boolean')
      t.type(d?.keys, 'array', 'data.keys 应为 array')
    },
  },
  {
    name: 'POST /api-keys → 201 {key{id}, plaintext, warning}',
    run: async (h, t) => {
      const res = await h.call('POST', '/api-keys', { body: { name: 'contract-key' } })
      t.eq(res.status, 201, '应 201')
      const d = res.json?.data
      t.type(d?.key?.id, 'string', 'data.key.id 应为 string')
      t.type(d?.plaintext, 'string', 'data.plaintext 应为 string')
      t.type(d?.warning, 'string', 'data.warning 应为 string')
    },
  },
  {
    name: 'POST /api-keys/:id/reveal → 200 {plaintext} 与创建时一致',
    run: async (h, t) => {
      const created = await h.call('POST', '/api-keys', { body: { name: 'contract-reveal-key' } })
      t.eq(created.status, 201, '先建一条 Key')
      const { key, plaintext } = created.json?.data || {}
      const res = await h.call('POST', `/api-keys/${key?.id}/reveal`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.plaintext, plaintext, 'reveal 应取回与创建一致的明文')
    },
  },
  {
    name: 'PATCH /api-keys/:id 改名 → 200 回新视图',
    run: async (h, t) => {
      const created = await h.call('POST', '/api-keys', { body: { name: 'contract-patch-key' } })
      t.eq(created.status, 201, '先建一条 Key')
      const res = await h.call('PATCH', `/api-keys/${created.json?.data?.key?.id}`, { body: { name: 'contract-key-renamed' } })
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.name, 'contract-key-renamed', 'data.name 应更新')
      const missing = await h.call('PATCH', '/api-keys/no-such-key', { body: { name: 'x' } })
      t.eq(missing.status, 404, '未知 Key 应 404')
      t.eq(missing.json?.code, 'KEY_NOT_FOUND', 'code 应为 KEY_NOT_FOUND')
    },
  },
  {
    name: 'POST /api-keys/:id/rotate → 200 {key, plaintext, warning}',
    run: async (h, t) => {
      const created = await h.call('POST', '/api-keys', { body: { name: 'contract-rotate-key' } })
      t.eq(created.status, 201, '先建一条 Key')
      const res = await h.call('POST', `/api-keys/${created.json?.data?.key?.id}/rotate`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.key?.id, 'string', 'data.key.id 应为 string')
      t.type(d?.plaintext, 'string', 'data.plaintext 应为 string（新明文）')
      t.ok(d?.plaintext !== created.json?.data?.plaintext, '轮换后的明文应不同于旧明文')
    },
  },
  {
    name: "POST /api-keys/:id/revoke → 200 {id, status:'revoked', revokedAt, message}",
    run: async (h, t) => {
      const created = await h.call('POST', '/api-keys', { body: { name: 'contract-revoke-key' } })
      t.eq(created.status, 201, '先建一条 Key')
      const keyId = created.json?.data?.key?.id
      const res = await h.call('POST', `/api-keys/${keyId}/revoke`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.id, keyId, 'data.id 应回显')
      t.eq(d?.status, 'revoked', "data.status 应为 'revoked'")
      t.type(d?.revokedAt, 'number', 'data.revokedAt 应为 number')
      t.type(d?.message, 'string', 'data.message 应为 string')
    },
  },
  {
    name: 'DELETE /api-keys/:id → 已吊销可删；未吊销/未知 404 KEY_NOT_FOUND',
    run: async (h, t) => {
      const revoked = await h.call('POST', '/api-keys', { body: { name: 'contract-del-key' } })
      t.eq(revoked.status, 201, '先建一条 Key')
      const revokedId = revoked.json?.data?.key?.id
      const revoke = await h.call('POST', `/api-keys/${revokedId}/revoke`)
      t.eq(revoke.status, 200, '先吊销')
      const active = await h.call('POST', '/api-keys', { body: { name: 'contract-active-key' } })
      const activeId = active.json?.data?.key?.id
      const notRevoked = await h.call('DELETE', `/api-keys/${activeId}`)
      t.eq(notRevoked.status, 404, '未吊销 Key 删除应 404')
      t.eq(notRevoked.json?.code, 'KEY_NOT_FOUND', 'code 应为 KEY_NOT_FOUND')
      const res = await h.call('DELETE', `/api-keys/${revokedId}`)
      t.eq(res.status, 200, '已吊销 Key 删除应 200')
      t.eq(res.json?.data?.id, revokedId, 'data.id 应回显')
      const again = await h.call('DELETE', `/api-keys/${revokedId}`)
      t.eq(again.status, 404, '重复删除应 404')
      t.eq(again.json?.code, 'KEY_NOT_FOUND', 'code 应为 KEY_NOT_FOUND')
    },
  },
  {
    name: 'GET /api-keys/auth → 六字段形状',
    run: async (h, t) => {
      const res = await h.call('GET', '/api-keys/auth')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.authEnabled, 'boolean', 'authEnabled 应为 boolean')
      t.type(d?.authEnforcedByConfig, 'boolean', 'authEnforcedByConfig 应为 boolean')
      t.type(d?.activeKeyCount, 'number', 'activeKeyCount 应为 number')
      t.type(d?.legacyKeyPresent, 'boolean', 'legacyKeyPresent 应为 boolean')
      t.type(d?.adminRemoteAccess, 'boolean', 'adminRemoteAccess 应为 boolean')
      t.type(d?.storeDegraded, 'boolean', 'storeDegraded 应为 boolean')
    },
  },
  {
    name: 'PUT /api-keys/auth 开关流程（空库拒绝 / 开启 / 无 confirm 拒绝 / 关闭）',
    run: async (h, t) => {
      // 删除完已有 Key（此时库里可能还有 envelope suite 建的键——不假设库空，直接走可重放流程）
      const enable = await h.call('PUT', '/api-keys/auth', { body: { enabled: true } })
      // 库里有活动 Key → 200；没有任何活动 Key → 400 BAD_REQUEST
      if (enable.status === 200) {
        t.eq(enable.json?.data?.authEnabled, true, '开启后 authEnabled 应为 true')
      } else {
        t.eq(enable.status, 400, '无活动 Key 时开启应 400（防自锁）')
        t.eq(enable.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      }
      const noConfirm = await h.call('PUT', '/api-keys/auth', { body: { enabled: false } })
      if (enable.status === 200) {
        t.eq(noConfirm.status, 400, '关闭缺 confirm 应 400')
        t.match(String(noConfirm.json?.error || ''), /disable-auth/, 'error 应提示 confirm: "disable-auth"')
        const off = await h.call('PUT', '/api-keys/auth', { body: { enabled: false, confirm: 'disable-auth' } })
        t.eq(off.status, 200, '带 confirm 关闭应 200')
        t.eq(off.json?.data?.authEnabled, false, '关闭后 authEnabled 应为 false')
      }
      const badBody = await h.call('PUT', '/api-keys/auth', { body: { enabled: 'yes' } })
      t.eq(badBody.status, 400, 'enabled 非 boolean 应 400')
      t.eq(badBody.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
    },
  },
  {
    name: 'GET /api-keys/service → {running, port, bindIp, urls[]}',
    run: async (h, t) => {
      const res = await h.call('GET', '/api-keys/service')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.running, 'boolean', 'running 应为 boolean')
      t.type(d?.port, 'number', 'port 应为 number')
      t.type(d?.bindIp, 'string', 'bindIp 应为 string')
      t.type(d?.urls, 'array', 'urls 应为 array')
    },
  },
  {
    name: 'GET /api-keys/service/free-port → {port:number}',
    run: async (h, t) => {
      const res = await h.call('GET', '/api-keys/service/free-port')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.port, 'number', 'data.port 应为 number')
    },
  },
  {
    name: 'service start/stop → 200 或 501 文档化降级（进程托管宿主本质差异）',
    run: async (h, t) => {
      const start = await h.call('POST', '/api-keys/service/start', { body: {} })
      if (start.status === 200) {
        t.eq(start.json?.ok, true, '成功启动 ok 应为 true')
      } else {
        t.eq(start.status, 501, `start 期望 200 或 501 降级，实际 ${start.status}`)
        t.ok(['NOT_SUPPORTED', 'SERVICE_PROCESS_MANAGED'].includes(start.json?.code), `start 降级 code 应为 NOT_SUPPORTED|SERVICE_PROCESS_MANAGED（实际 ${start.json?.code}）`)
      }
      const stop = await h.call('POST', '/api-keys/service/stop')
      if (stop.status === 200) {
        t.eq(stop.json?.ok, true, '成功停止 ok 应为 true')
      } else {
        t.eq(stop.status, 501, `stop 期望 200 或 501 降级，实际 ${stop.status}`)
        t.ok(['NOT_SUPPORTED', 'SERVICE_PROCESS_MANAGED'].includes(stop.json?.code), `stop 降级 code 应为 NOT_SUPPORTED|SERVICE_PROCESS_MANAGED（实际 ${stop.json?.code}）`)
      }
    },
  },
  {
    name: 'port 兼容路由：GET ≡ service；PUT 非法 fixedPort 400；PUT 空 body 400',
    run: async (h, t) => {
      const got = await h.call('GET', '/api-keys/port')
      t.eq(got.status, 200, 'GET /api-keys/port 应 200')
      t.type(got.json?.data?.running, 'boolean', '形状应与 /api-keys/service 一致')
      const badPort = await h.call('PUT', '/api-keys/port', { body: { fixedPort: 70000 } })
      t.eq(badPort.status, 400, 'fixedPort 越界应 400')
      t.eq(badPort.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      const empty = await h.call('PUT', '/api-keys/port', { body: {} })
      t.eq(empty.status, 400, '空 body 应 400')
      t.eq(empty.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
    },
  },
]
