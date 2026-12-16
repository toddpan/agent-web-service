// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/system-prompt.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/system-prompt.check.mjs — 会话级 systemPrompt（契约 3.1）
//
// 期望值逐项对照 dsh src/session-system-prompt.ts / sessions.ts 与共享模块
// packages/web-service-shared/src/{system-prompt-store.mjs, routes/system-prompt.mjs}：
//   - 别名冲突 → 400 SYSTEM_PROMPT_CONFLICT；非 string → SYSTEM_PROMPT_INVALID；
//     未提供（PUT）→ SYSTEM_PROMPT_REQUIRED；超长 → SYSTEM_PROMPT_TOO_LONG（默认 65536）；
//   - PUT 成功 → { supported, hasSystemPrompt, systemPromptLength, updatedAt?, applied: true, cleared }
//     （宿主 supported=false 时 applied 仍为 true，与 dsh 一致）；
//   - POST /sessions 的 data.systemPrompt / data.systemPromptApplied（supported=false 时
//     applied=false 并带 reason，文本仍落盘）；
//   - DELETE 会话连带清理追加段。
export const checks = [
  {
    name: 'PUT 未提供 → 400 SYSTEM_PROMPT_REQUIRED（防误清空）',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: {} })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'SYSTEM_PROMPT_REQUIRED', 'code 应为 SYSTEM_PROMPT_REQUIRED')
    },
  },
  {
    name: 'PUT 非字符串 → 400 SYSTEM_PROMPT_INVALID',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 123 } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'SYSTEM_PROMPT_INVALID', 'code 应为 SYSTEM_PROMPT_INVALID')
    },
  },
  {
    name: 'PUT 两个别名冲突 → 400 SYSTEM_PROMPT_CONFLICT',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: ' A\r\nB ', appendSystemPrompt: 'X' } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'SYSTEM_PROMPT_CONFLICT', 'code 应为 SYSTEM_PROMPT_CONFLICT')
    },
  },
  {
    name: 'PUT 超长 → 400 SYSTEM_PROMPT_TOO_LONG（默认上限 65536）',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'x'.repeat(65537) } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'SYSTEM_PROMPT_TOO_LONG', 'code 应为 SYSTEM_PROMPT_TOO_LONG')
    },
  },
  {
    name: 'PUT 有效文本 → 200 {...status, applied:true, cleared:false}',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: '  hello\r\nprompt  ' } })
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d, 'object', 'data 应为 object')
      t.type(d?.supported, 'boolean', 'data.supported 应为 boolean')
      t.eq(d?.applied, true, 'data.applied 应为 true（supported=false 时也恒 true，与 dsh 一致）')
      t.eq(d?.cleared, false, 'data.cleared 应为 false')
      t.eq(d?.hasSystemPrompt, true, 'data.hasSystemPrompt 应为 true')
      t.eq(d?.systemPromptLength, 'hello\nprompt'.length, 'systemPromptLength 应为规范化后长度（\\r\\n→\\n + trim）')
    },
  },
  {
    name: 'GET 全文读回 → 200 {systemPrompt: string|null, ...status}',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'read me' } })
      const res = await h.call('GET', `/sessions/${sid}/system-prompt`)
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.eq(d?.systemPrompt, 'read me', 'data.systemPrompt 应回全文')
      t.eq(d?.hasSystemPrompt, true, 'hasSystemPrompt 应为 true')
      t.eq(d?.systemPromptLength, 7, 'systemPromptLength 应为 7')
      t.type(d?.updatedAt, 'number', 'updatedAt 应为 number')
      // 501 NOT_SUPPORTED 只允许在能力不可用时的宿主出现——此处有夹具存储，必须 200
    },
  },
  {
    name: "PUT '' 清空 → 200 cleared:true；GET 回 systemPrompt null",
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'temp' } })
      const res = await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: '' } })
      t.eq(res.status, 200, "PUT '' 应 200")
      t.eq(res.json?.data?.cleared, true, 'cleared 应为 true')
      t.eq(res.json?.data?.applied, true, '清空也 applied:true')
      const read = await h.call('GET', `/sessions/${sid}/system-prompt`)
      t.eq(read.json?.data?.systemPrompt, null, '清空后 GET 应回 null')
      t.eq(read.json?.data?.hasSystemPrompt, false, 'hasSystemPrompt 应为 false')
      t.eq(read.json?.data?.systemPromptLength, 0, 'systemPromptLength 应为 0')
    },
  },
  {
    name: 'POST /sessions 带 systemPrompt → 201 data.systemPrompt/systemPromptApplied（3.1）',
    run: async (h, t) => {
      const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: 'sp for create' } })
      t.eq(res.status, 201, '应 201')
      const sp = res.json?.data?.systemPrompt
      t.type(sp, 'object', 'data.systemPrompt 应出现（3.1）')
      t.eq(sp?.hasSystemPrompt, true, 'hasSystemPrompt 应为 true')
      t.eq(sp?.systemPromptLength, 13, 'systemPromptLength 应为文本长度')
      t.type(sp?.supported, 'boolean', 'supported 应为 boolean')
      t.type(sp?.applied, 'boolean', 'applied 应为 boolean')
      // 宿主 supported=false（夹具）：applied=false 且必须给 reason；supported=true 时 applied=true
      if (sp?.applied === false) t.type(sp?.reason, 'string', 'applied=false 时必须给 reason（不得谎报）')
      t.eq(res.json?.data?.systemPromptApplied, sp?.applied, 'systemPromptApplied 应等于 systemPrompt.applied')
      // GET /sessions/:id 元数据联动
      const sid = res.json?.data?.sessionId
      const detail = await h.call('GET', `/sessions/${sid}`)
      t.eq(detail.json?.data?.systemPrompt?.hasSystemPrompt, true, '详情元数据 hasSystemPrompt 应为 true')
    },
  },
  {
    name: 'POST /sessions 别名冲突 → 400 SYSTEM_PROMPT_CONFLICT 且不产生孤儿会话',
    run: async (h, t) => {
      const before = await h.call('GET', '/sessions')
      const count0 = Array.isArray(before.json?.data) ? before.json.data.length : 0
      const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: 'a', appendSystemPrompt: 'b' } })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'SYSTEM_PROMPT_CONFLICT', 'code 应为 SYSTEM_PROMPT_CONFLICT')
      const after = await h.call('GET', '/sessions')
      const count1 = Array.isArray(after.json?.data) ? after.json.data.length : 0
      t.eq(count1, count0, '校验失败不得产生孤儿会话')
    },
  },
  {
    name: "POST /sessions systemPrompt:'' 等价未提供 → 201 且不设置",
    run: async (h, t) => {
      const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir, systemPrompt: '' } })
      t.eq(res.status, 201, '应 201')
      const sp = res.json?.data?.systemPrompt
      t.type(sp, 'object', 'data.systemPrompt 应出现')
      t.eq(sp?.hasSystemPrompt, false, "'' 与未提供等价：hasSystemPrompt 应为 false")
      t.eq(res.json?.data?.systemPromptApplied, false, 'systemPromptApplied 应为 false')
    },
  },
  {
    name: 'DELETE 会话连带清理追加段（幂等）',
    run: async (h, t) => {
      const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
      const sid = created.json?.data?.sessionId
      await h.call('PUT', `/sessions/${sid}/system-prompt`, { body: { systemPrompt: 'to be cleaned' } })
      const del = await h.call('DELETE', `/sessions/${sid}`)
      t.eq(del.status, 200, 'DELETE 应 200')
      const read = await h.call('GET', `/sessions/${sid}/system-prompt`)
      t.eq(read.status, 200, '清理查询应 200（存储层读回，与 dsh 同语义）')
      t.eq(read.json?.data?.systemPrompt, null, '删除后追加段应为 null')
      t.eq(read.json?.data?.hasSystemPrompt, false, '删除后 hasSystemPrompt 应为 false')
    },
  },
]
