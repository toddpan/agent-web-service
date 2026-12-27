// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/sessions.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/sessions.check.mjs — 会话管理（契约第 2 节 sessions + 3.2 teamMode）
//
// FakeEngine 提供确定性行为：sessionId 形如 sess_fake_<n>，createSession 返回
// {session, requestedMode}。只断言契约层稳定字段，不写死宿主特异值。
export const checks = [
  {
    name: 'POST /sessions 201 创建形状（sessionId/permission/title）',
    run: async (h, t) => {
      const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, title: 'contract-session' } })
      t.eq(res.status, 201, '应 201')
      const data = res.json?.data
      t.eq(res.json?.ok, true, 'ok 应为 true')
      t.type(data?.sessionId, 'string', 'data.sessionId 应为 string')
      t.type(data?.title, 'string', 'data.title 应为 string')
      t.type(data?.permission, 'object', 'data.permission 应为 object')
      t.eq(data?.permission?.sessionId, data?.sessionId, 'permission.sessionId 应等于 sessionId')
      t.type(data?.permission?.preset, 'string', 'permission.preset 应为 string')
      t.type(data?.permission?.available, 'array', 'permission.available 应为 array')
    },
  },
  {
    name: 'GET /sessions 列表形状 + ?search= 过滤',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      t.eq(created.status, 201, '建会话应 201')
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', '/sessions')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data, 'array', 'data 应为 array')
      const item = res.json.data.find((x) => x.id === sid)
      t.ok(item, '新建会话应出现在列表中')
      t.type(item?.title, 'string', 'item.title 应为 string')
      t.ok(['idle', 'running'].includes(item?.status), `item.status 应为 idle|running（实际 ${item?.status}）`)
      t.type(item?.lastActivityAt, 'number', 'item.lastActivityAt 应为 number')
      const filtered = await h.call('GET', `/sessions?search=${encodeURIComponent(sid.slice(-8))}`)
      t.eq(filtered.status, 200, '?search= 应 200')
      t.ok(Array.isArray(filtered.json?.data) && filtered.json.data.some((x) => x.id === sid), '?search=<id 尾部> 应命中新建会话')
    },
  },
  {
    name: 'GET /sessions/:id 详情形状 + teamMode 恒出现（3.2）+ systemPrompt 元数据（3.1）',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}`)
      t.eq(res.status, 200, '应 200')
      const data = res.json?.data
      t.eq(data?.id, sid, 'data.id 应等于请求 id')
      t.type(data?.title, 'string', 'data.title 应为 string')
      t.ok(['idle', 'running'].includes(data?.status), 'data.status 应为 idle|running')
      t.type(data?.eventCount, 'number', 'data.eventCount 应为 number')
      t.type(data?.cwd, 'string', 'data.cwd 应为 string')
      // 3.2：GET 详情 teamMode 恒出现
      t.type(data?.teamMode, 'object', 'data.teamMode 应恒出现（3.2）')
      t.type(data?.teamMode?.supported, 'boolean', 'data.teamMode.supported 应为 boolean')
      if (data?.teamMode?.enabled !== undefined) t.type(data.teamMode.enabled, 'boolean', 'teamMode.enabled 出现时应为 boolean')
      // 3.1：GET 详情回 systemPrompt 元数据（不回全文）
      t.type(data?.systemPrompt, 'object', 'data.systemPrompt 元数据应出现（3.1）')
      t.type(data?.systemPrompt?.supported, 'boolean', 'systemPrompt.supported 应为 boolean')
      t.type(data?.systemPrompt?.hasSystemPrompt, 'boolean', 'systemPrompt.hasSystemPrompt 应为 boolean')
      t.type(data?.systemPrompt?.systemPromptLength, 'number', 'systemPrompt.systemPromptLength 应为 number')
    },
  },
  {
    name: 'PUT /sessions/:id 200（标题 / 模型）+ data.sessionId',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const r1 = await h.call('PUT', `/sessions/${sid}`, { body: { title: 'contract-renamed' } })
      t.eq(r1.status, 200, '改标题应 200')
      t.eq(r1.json?.ok, true, 'ok 应为 true')
      t.eq(r1.json?.data?.sessionId, sid, 'data.sessionId 应回显')
      const r2 = await h.call('PUT', `/sessions/${sid}`, { body: { provider: 'fake-provider', model: 'fake-model' } })
      t.eq(r2.status, 200, '改模型应 200')
      t.eq(r2.json?.data?.sessionId, sid, '改模型也应回显 sessionId')
    },
  },
  {
    name: 'PUT /sessions/:id teamMode:true → data.teamMode {supported, applied}(3.2)',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}`, { body: { teamMode: true } })
      t.eq(res.status, 200, '应 200')
      const tm = res.json?.data?.teamMode
      t.type(tm, 'object', 'data.teamMode 应为 object（3.2）')
      t.type(tm?.supported, 'boolean', 'teamMode.supported 应为 boolean')
      t.type(tm?.applied, 'boolean', 'teamMode.applied 应为 boolean')
      // 不支持宿主：{supported:false, applied:false, reason:'host-not-supported'}
      if (tm?.supported === false) t.type(tm?.reason, 'string', '不支持时应给 reason')
    },
  },
  {
    name: 'POST /sessions teamMode:true → 201 data.teamMode {supported, enabled?}（3.2）',
    run: async (h, t) => {
      const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, teamMode: true } })
      t.eq(res.status, 201, '应 201')
      const tm = res.json?.data?.teamMode
      t.type(tm, 'object', '入参提供 teamMode 时 201 data.teamMode 应出现（3.2）')
      t.type(tm?.supported, 'boolean', 'teamMode.supported 应为 boolean')
    },
  },
  {
    name: 'DELETE /sessions/:id → 200 {deleted:true, sessionId}',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('DELETE', `/sessions/${sid}`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.deleted, true, 'data.deleted 应为 true')
      t.eq(res.json?.data?.sessionId, sid, 'data.sessionId 应回显')
    },
  },
  {
    name: 'GET /sessions/:id/history → sessionId/messages/hasMore/totalMessages/totalEvents',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}/history`)
      t.eq(res.status, 200, '应 200')
      const data = res.json?.data
      t.eq(data?.sessionId, sid, 'data.sessionId 应回显')
      t.type(data?.messages, 'array', 'data.messages 应为 array')
      t.type(data?.hasMore, 'boolean', 'data.hasMore 应为 boolean')
      t.type(data?.totalMessages, 'number', 'data.totalMessages 应为 number')
      t.type(data?.totalEvents, 'number', 'data.totalEvents 应为 number')
    },
  },
  {
    name: 'GET /sessions/:id/stats → 数值统计字段 + usage 账本 + billedInputTokens',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}/stats`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.sessionId, sid, 'data.sessionId 应回显')
      for (const k of ['turns', 'steps', 'llmMs', 'toolMs', 'ttftMs', 'ttftSteps', 'decodeMs', 'decodeTokens', 'billedInputTokens']) {
        t.type(d?.[k], 'number', `data.${k} 应为 number`)
      }
      t.type(d?.usage, 'object', 'data.usage 应为 object')
      for (const k of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens']) {
        t.type(d?.usage?.[k], 'number', `usage.${k} 应为 number`)
      }
    },
  },
  {
    name: 'GET /sessions/:id/todos → todos/counts/running/elapsedMs/serverTime',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}/todos`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.sessionId, sid, 'data.sessionId 应回显')
      t.type(d?.todos, 'array', 'data.todos 应为 array')
      if (Array.isArray(d?.todos) && d.todos.length) {
        t.ok(['pending', 'in_progress', 'completed'].includes(d.todos[0]?.status), 'todos[].status 应为三态')
        t.type(d.todos[0]?.content, 'string', 'todos[].content 应为 string')
      }
      t.type(d?.counts, 'object', 'data.counts 应为 object')
      t.type(d?.counts?.completed, 'number', 'counts.completed 应为 number')
      t.type(d?.counts?.inProgress, 'number', 'counts.inProgress 应为 number')
      t.type(d?.counts?.pending, 'number', 'counts.pending 应为 number')
      t.type(d?.running, 'boolean', 'data.running 应为 boolean')
      t.type(d?.elapsedMs, 'number', 'data.elapsedMs 应为 number')
      t.type(d?.serverTime, 'number', 'data.serverTime 应为 number')
    },
  },
  {
    name: 'GET /sessions/:id/skills → root/count/skills 形状',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('GET', `/sessions/${sid}/skills`)
      t.eq(res.status, 200, '应 200（缺省 root 使用宿主自身缺省）')
      const d = res.json?.data
      t.eq(d?.sessionId, sid, 'data.sessionId 应回显')
      t.type(d?.root, 'object', 'data.root 应为 object')
      t.type(d?.root?.kind, 'string', 'root.kind 应为 string')
      t.type(d?.root?.path, 'string', 'root.path 应为 string')
      t.type(d?.count, 'number', 'data.count 应为 number')
      t.type(d?.skills, 'array', 'data.skills 应为 array')
      if (Array.isArray(d?.skills) && d.skills.length) {
        const s = d.skills[0]
        t.type(s?.name, 'string', 'skills[].name 应为 string')
        t.type(s?.description, 'string', 'skills[].description 应为 string')
        t.type(s?.modelInvocable, 'boolean', 'skills[].modelInvocable 应为 boolean')
        t.type(s?.userInvocable, 'boolean', 'skills[].userInvocable 应为 boolean')
      }
    },
  },
  {
    name: 'GET/PUT /sessions/:id/permission 形状与未知 preset 400',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const got = await h.call('GET', `/sessions/${sid}/permission`)
      t.eq(got.status, 200, 'GET permission 应 200')
      t.eq(got.json?.data?.sessionId, sid, 'data.sessionId 应回显')
      t.type(got.json?.data?.preset, 'string', 'data.preset 应为 string')
      t.type(got.json?.data?.available, 'array', 'data.available 应为 array')
      const put = await h.call('PUT', `/sessions/${sid}/permission`, { body: { preset: 'workspace-write' } })
      t.eq(put.status, 200, 'PUT permission workspace-write 应 200')
      t.type(put.json?.data?.available, 'array', 'PUT 后 data.available 应为 array')
      const bad = await h.call('PUT', `/sessions/${sid}/permission`, { body: { preset: 'no-such-preset-xyz' } })
      t.eq(bad.status, 400, '未知 preset 应 400')
      t.eq(bad.json?.code, 'UNKNOWN_PRESET', 'code 应为 UNKNOWN_PRESET')
    },
  },
  {
    name: 'POST /sessions/:id/cancel → 200 {cancelled:true}',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('POST', `/sessions/${sid}/cancel`)
      t.eq(res.status, 200, '应 200')
      t.eq(res.json?.data?.cancelled, true, 'data.cancelled 应为 true')
      t.eq(res.json?.data?.sessionId, sid, 'data.sessionId 应回显')
    },
  },
  {
    name: '未知会话 GET /sessions/:id → 404 NOT_FOUND',
    run: async (h, t) => {
      const res = await h.call('GET', '/sessions/no-such-session-xyz')
      t.eq(res.status, 404, '应 404')
      t.eq(res.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
    },
  },
]
