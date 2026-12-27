// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/streaming.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/streaming.check.mjs — 流式与对话（契约第 2 节 streaming + dsh src/streaming.ts 事件名）
//
// SSE 帧格式 event: <name>\ndata: <json>\n\n；prompt-stream 终止帧序 turn_end → done('[DONE]')；
// 事件名以 dsh src/streaming.ts 为准：connected/delta/reasoning/tool_call/tool_result/usage/turn_end/done/error。
// FakeEngine 每轮确定性发出：turn.started → text delta → tool_call → tool result → turn.completed(带 usage)。
async function createSession(h, t) {
  const res = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
  t.eq(res.status, 201, '先建一个会话')
  return res.json?.data?.sessionId
}

export const checks = [
  {
    name: "POST prompt 缺 prompt → 400 \"Missing required field 'prompt'\"",
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/prompt`, { body: {} })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      t.eq(res.json?.error, "Missing required field 'prompt'", 'error 文案应与 dsh 一致')
    },
  },
  {
    name: 'POST prompt 成功 → 200 data.content（同步非流式）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/prompt`, { body: { prompt: 'contract hi' } })
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.content, 'string', 'data.content 应为 string')
      if (res.json?.data?.usage !== undefined) t.type(res.json.data.usage, 'object', 'usage 出现时应为 object')
    },
  },
  {
    name: 'prompt-stream SSE：Content-Type/首帧 connected/终止帧 turn_end→done',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', `/sessions/${sid}/prompt-stream`, { body: { prompt: 'contract stream' } })
      t.eq(res.status, 200, '应 200')
      t.match(String(res.headers['content-type'] || ''), /text\/event-stream/, 'Content-Type 应为 text/event-stream')
      const events = await h.sse(`/sessions/${sid}/prompt-stream`, { method: 'POST', body: { prompt: 'contract stream' }, until: (ev) => ev.event === 'done' })
      t.ok(events.length > 0, '应收到 SSE 帧')
      t.eq(events[0]?.event, 'connected', '首帧应为 connected')
      t.eq(events[0]?.data?.sessionId, sid, 'connected.data.sessionId 应回显')
      const names = events.map((e) => e.event)
      t.ok(names.includes('delta'), `应包含 delta 帧（收到：${names.join(',')}）`)
      const iEnd = names.indexOf('turn_end')
      const iDone = names.indexOf('done')
      t.ok(iEnd >= 0, '应包含 turn_end 终止事件')
      t.ok(iDone >= 0, '应包含 done 终止事件')
      t.ok(iEnd < iDone, 'turn_end 应先于 done')
      t.eq(events[iDone]?.data, '[DONE]', "done 帧数据应为 '[DONE]'")
      const errIdx = names.indexOf('error')
      if (errIdx >= 0) t.fail(`不应出现 error 帧（收到：${names.join(',')}）`)
    },
  },
  {
    name: 'prompt-stream SSE：工具与用量事件名（tool_call/tool_result/usage）',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const events = await h.sse(`/sessions/${sid}/prompt-stream`, { method: 'POST', body: { prompt: 'contract stream tools' }, until: (ev) => ev.event === 'done' })
      const names = events.map((e) => e.event)
      for (const want of ['tool_call', 'tool_result', 'usage']) {
        t.ok(names.includes(want), `应包含 ${want} 事件（dsh src/streaming.ts 事件名；收到：${names.join(',')}）`)
      }
      const tc = events.find((e) => e.event === 'tool_call')
      t.type(tc?.data?.id, 'string', 'tool_call.data.id 应为 string')
      t.type(tc?.data?.name, 'string', 'tool_call.data.name 应为 string')
      const tr = events.find((e) => e.event === 'tool_result')
      t.type(tr?.data?.id, 'string', 'tool_result.data.id 应为 string')
      t.ok('result' in (tr?.data || {}), 'tool_result.data.result 字段应出现')
      const us = events.find((e) => e.event === 'usage')
      t.type(us?.data?.usage, 'object', 'usage.data.usage 应为 object')
    },
  },
  {
    name: 'GET events SSE：connected + 事件广播帧 {seq,type,data,time}',
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const eventsPromise = h.sse(`/sessions/${sid}/events`, { until: (ev) => ev.event === 'event' && ev.data?.type === 'model.streaming', maxEvents: 8, timeoutMs: 8000 })
      // 等订阅建立后再注入一条事件
      await new Promise((r) => setTimeout(r, 300))
      h.engine.pushEvent(sid, 'model.streaming', { kind: 'text_delta', delta: 'broadcast-me' })
      const events = await eventsPromise
      t.ok(events.length >= 1, '应收到帧')
      t.eq(events[0]?.event, 'connected', '首帧应为 connected')
      const frame = events.find((e) => e.event === 'event')
      t.ok(frame, '应收到 event 广播帧')
      t.eq(frame?.data?.type, 'model.streaming', 'event.data.type 应回显事件类型')
      t.type(frame?.data?.seq, 'number', 'event.data.seq 应为 number')
    },
  },
  {
    name: "chat/completions 非流式 → OpenAI 形状（chatcmpl-/choices/usage）；缺 messages → 400",
    run: async (h, t) => {
      const bad = await h.call('POST', '/chat/completions', { body: {} })
      t.eq(bad.status, 400, '缺 messages 应 400')
      t.eq(bad.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
      const noUser = await h.call('POST', '/chat/completions', { body: { messages: [{ role: 'system', content: 'x' }] } })
      t.eq(noUser.status, 400, '无 user 消息应 400')
      t.eq(noUser.json?.error, 'No user message found in messages', 'error 文案应与 dsh 一致')
      const res = await h.call('POST', '/chat/completions', { body: { messages: [{ role: 'user', content: 'contract openai' }] } })
      t.eq(res.status, 200, '应 200')
      const d = res.json
      t.match(String(d?.id || ''), /^chatcmpl-/, 'id 应以 chatcmpl- 开头')
      t.eq(d?.object, 'chat.completion', "object 应为 'chat.completion'")
      t.type(d?.created, 'number', 'created 应为 number')
      const choice = d?.choices?.[0]
      t.ok(choice, 'choices[0] 应存在')
      t.eq(choice?.index, 0, 'choices[0].index 应为 0')
      t.eq(choice?.message?.role, 'assistant', "role 应为 'assistant'")
      t.type(choice?.message?.content, 'string', 'message.content 应为 string')
      t.eq(choice?.finish_reason, 'stop', "finish_reason 应为 'stop'")
      t.type(d?.usage?.prompt_tokens, 'number', 'usage.prompt_tokens 应为 number')
      t.type(d?.usage?.completion_tokens, 'number', 'usage.completion_tokens 应为 number')
      t.type(d?.usage?.total_tokens, 'number', 'usage.total_tokens 应为 number')
    },
  },
  {
    name: "chat/completions 流式 → data: chunk 帧终止于 finish_reason:'stop' + [DONE]",
    run: async (h, t) => {
      const sid = await createSession(h, t)
      const res = await h.call('POST', '/chat/completions', { body: { sessionId: sid, stream: true, messages: [{ role: 'user', content: 'contract openai stream' }] } })
      t.eq(res.status, 200, '应 200')
      t.match(String(res.headers['content-type'] || ''), /text\/event-stream/, '流式 Content-Type 应为 text/event-stream')
      // OpenAI 流是纯 data: 帧（无 event: 名）；helper 把 '[DONE]' 归一为 event='[DONE]'
      const events = await h.sse('/chat/completions', { method: 'POST', body: { sessionId: sid, stream: true, messages: [{ role: 'user', content: 'contract openai stream' }] }, until: (ev) => ev.event === '[DONE]' })
      const chunks = events.filter((e) => e.event === 'data' && e.data && typeof e.data === 'object')
      t.ok(chunks.length >= 1, '应收到至少一个 data: chunk')
      const first = chunks[0]?.data
      t.match(String(first?.id || ''), /^chatcmpl-/, 'chunk id 应以 chatcmpl- 开头')
      t.eq(first?.object, 'chat.completion.chunk', "object 应为 'chat.completion.chunk'")
      t.ok(chunks.some((c) => typeof c.data?.choices?.[0]?.delta?.content === 'string' && c.data.choices[0].delta.content !== ''), '应包含带 delta.content 的增量块')
      const last = chunks[chunks.length - 1]?.data
      t.eq(last?.choices?.[0]?.finish_reason, 'stop', "末块 finish_reason 应为 'stop'")
      t.ok(events.some((e) => e.event === '[DONE]'), "流必须以 data: [DONE] 终止")
    },
  },
]
