// routes/streaming.mjs — 同步对话 / SSE 流式对话 / 事件广播 / OpenAI 兼容
// （对齐 dsh-web-service streaming.ts 的路由、SSE 事件名与 OpenAI 形状）
// pi 引擎差异：事件来自被折叠的 pi RPC 事件流（turn.started / model.streaming / tool.updated /
// turn.completed / error），形状与 zcode-engine 相同，下游 SSE 语义保持一致。
import { randomUUID } from 'node:crypto'
import { initSseStream, sendJson } from '../http.mjs'
import path from 'node:path'

function toOpenAiUsage(usage) {
  const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const read = num(usage.cacheReadTokens)
  // pi 账本 inputTokens 已含缓存读（zcode 同语义）
  const totalInput = num(usage.inputTokens)
  const miss = num(usage.uncachedInputTokens) || Math.max(0, totalInput - read)
  const output = num(usage.outputTokens)
  const prompt = miss + read
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: num(usage.totalTokens) || (prompt + output),
    prompt_cache_hit_tokens: read,
    prompt_cache_miss_tokens: miss,
  }
}

/** 确保会话可用于对话：给定的 id 复活（拉起 pi RPC 进程），否则报错要求 cwd 建新会话 */
async function resolvePromptSession(engine, cfg, sessionId) {
  return ctxResume(engine, cfg, sessionId)
}

async function ctxResume(engine, cfg, sessionId) {
  if (!sessionId) throw new Error("missing 'sessionId'（对话路由以 /sessions/:id 定位；新会话需先 POST /sessions）")
  try {
    return await engine.resumeSession({ sessionId })
  } catch (err) {
    // 未活跃：如果是本服务管理的磁盘会话，把 cwd 提示给调用方
    throw new Error(`resume session '${sessionId}' failed: ${err.message}`)
  }
}

export function registerStreamingRoutes(router, engine, cfg, ctx) {
  // 1. 同步非流式：POST /sessions/:id/prompt
  router.post('/sessions/:id/prompt', async (_req, res, p, _q, body) => {
    if (!body || !body.prompt) {
      return sendJson(res, 400, { ok: false, error: "Missing required field 'prompt'", code: 'BAD_REQUEST' })
    }
    let ses
    try {
      ses = await resolvePromptSession(engine, cfg, p.id)
    } catch (err) {
      return sendJson(res, err.message?.includes('not found') ? 404 : 500, { ok: false, error: err.message })
    }
    try {
      const result = await ses.promptTurn(String(body.prompt), {
        images: Array.isArray(body.images) ? body.images : undefined,
        timeoutMs: body.timeoutMs || (Number(cfg.promptTimeoutMs) > 0 ? Number(cfg.promptTimeoutMs) : 180_000),
      })
      sendJson(res, 200, { ok: true, data: result })
    } catch (err) {
      sendJson(res, err.code === 'TURN_TIMEOUT' ? 504 : 500, { ok: false, error: err.message, code: err.code })
    }
  })

  // 2. SSE 流式对话：POST /sessions/:id/prompt-stream
  router.post('/sessions/:id/prompt-stream', async (req, res, p, _q, body) => {
    if (!body || !body.prompt) {
      return sendJson(res, 400, { ok: false, error: "Missing required field 'prompt'", code: 'BAD_REQUEST' })
    }
    const sessionId = p.id
    const sse = initSseStream(res)
    sse.send('connected', { sessionId, timestamp: Date.now() })

    // 先复活会话拿到事件源，再装订阅（游标语义与 waitTurn 相同：订阅之后的事件才算本轮）
    let ses
    try {
      ses = await resolvePromptSession(engine, cfg, sessionId)
    } catch (err) {
      sse.send('error', { message: `Failed to admit prompt: ${err.message}` })
      sse.close()
    }

    const cursor = ses.ringSeq
    let cleanedUp = false
    // SSE 心跳：防止中间层/慢客户端空闲断流（注释行不影响 SSE event 语义）
    const heartbeat = setInterval(() => { try { res.write(': ping\n\n') } catch { /* gone */ } }, 15000)
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      clearInterval(heartbeat)
      try { off() } catch { /* 尽力而为 */ }
      sse.close()
    }
    let sawTurnStart = false
    const onEvent = ev => {
      if (ev.sessionId !== sessionId) return
      if (typeof ev.seq === 'number' && ev.seq <= cursor) return
      const t = ev.type
      const seq = ev.seq
      const pl = ev.payload || {}
      try {
        if (t === 'turn.started') { sawTurnStart = true; return }
        // 轮次终结判断必须在前：turn.completed 的 payload 里也带 usage。
        // 事件名对齐 dsh 家族（streaming.ts）：usage → turn_end → done('[DONE]')
        if (t === 'turn.completed') {
          if (!sawTurnStart) return
          if (pl && typeof pl.usage === 'object' && pl.usage !== null) sse.send('usage', { usage: pl.usage, seq })
          sse.send('turn_end', { reason: pl.resultType || 'completed', seq })
          sse.send('done', '[DONE]')
          cleanup()
          return
        }
        if (t === 'model.streaming' && pl.kind === 'text_delta' && pl.delta) {
          sse.send('delta', { delta: pl.delta, seq }); return
        }
        if (t === 'model.streaming' && pl.kind === 'reasoning_delta' && pl.delta) {
          sse.send('reasoning', { delta: pl.delta, seq }); return
        }
        // 工具调用：model.streaming kind=tool_call 携带完整 input，每个调用恰一次
        if (t === 'model.streaming' && pl.kind === 'tool_call' && pl.toolCallId) {
          sse.send('tool_call', { id: pl.toolCallId, name: pl.toolName, arguments: pl.input ?? {}, seq })
          return
        }
        // 工具结果：tool.updated kind=result（result:{success,content}）
        if (t === 'tool.updated' && pl.kind === 'result' && pl.toolCallId) {
          const r = pl.result || {}
          sse.send('tool_result', {
            id: pl.toolCallId,
            result: typeof r.content === 'string' ? r.content : JSON.stringify(r ?? ''),
            isError: r.success === false,
            durationMs: pl.duration,
            seq,
          })
          return
        }
        if (t === 'error') {
          sse.send('error', { message: pl.message || 'Execution error', seq })
          sse.send('done', '[DONE]')
          cleanup()
        }
      } catch { cleanup() }
    }
    const off = ses.subscribe(onEvent)
    req.on('close', cleanup)

    try {
      await ses.promptTurn(String(body.prompt), {
        images: Array.isArray(body.images) ? body.images : undefined,
        // 流式路径自己收尾；不重复挂 waiter 由事件流驱动（promptTurn 也挂着 waiter 等收尾同样可靠）
        timeoutMs: body.timeoutMs || (Number(cfg.promptTimeoutMs) > 0 ? Number(cfg.promptTimeoutMs) : 300_000),
      })
      // promptTurn 的 waiter 也会因 turn.completed 事件正常 cleanup；若先返回则这里兜底
      if (!cleanedUp) {
        sse.send('done', '[DONE]')
        cleanup()
      }
    } catch (err) {
      if (!cleanedUp) {
        sse.send('error', { message: `prompt failed: ${err.message}` })
        sse.send('done', '[DONE]')
        cleanup()
      }
    }
  })

  // 3. SSE 事件广播：GET /sessions/:id/events（?afterSeq= 断线续传；?live=false JSON 重放）
  router.get('/sessions/:id/events', async (req, res, p, query) => {
    const sessionId = p.id

    if (query.live === 'false') {
      const merged = await ctx.collectEvents(engine, sessionId, query.afterSeq != null ? Number(query.afterSeq) : null)
      return sendJson(res, 200, merged)
    }

    let ses
    try {
      ses = await ctx.getOrResume(engine, sessionId)
    } catch (err) {
      return sendJson(res, err.message?.includes('not found') || /not active/.test(err.message) ? 404 : 500, { ok: false, error: err.message })
    }

    const sse = initSseStream(res)
    sse.send('connected', { sessionId, message: 'Subscribed to session events', timestamp: Date.now() })

    const afterSeq = query.afterSeq != null ? Number(query.afterSeq) : null
    if (afterSeq != null) {
      const events = ses.eventsAfter(afterSeq)
      for (const ev of events) {
        sse.send('event', { seq: ev.seq, type: ev.type, data: ev.payload, time: ev.timestamp })
      }
      sse.send('replay.done', { eventSeq: ses.ringSeq, count: events.length })
    }

    const off = ses.subscribe(ev => {
      try {
        sse.send('event', { seq: ev.seq, type: ev.type, data: ev.payload, time: ev.timestamp })
      } catch { cleanup() }
    })
    const heartbeat = setInterval(() => { try { res.write(': ping\n\n') } catch { /* gone */ } }, 15000)
    let cleanedUp = false
    function cleanup() {
      if (cleanedUp) return
      cleanedUp = true
      clearInterval(heartbeat)
      off()
      sse.close()
    }
    req.on('close', cleanup)
  })

  // 4. OpenAI 兼容：POST /chat/completions
  router.post('/chat/completions', async (req, res, _p, _q, body) => {
    try {
      if (!body || !Array.isArray(body.messages) || body.messages.length === 0) {
        return sendJson(res, 400, { ok: false, error: "Invalid request: 'messages' array is required and must not be empty", code: 'BAD_REQUEST' })
      }
      const lastUserMsg = [...body.messages].reverse().find(m => m.role === 'user')
      if (!lastUserMsg) return sendJson(res, 400, { ok: false, error: 'No user message found in messages', code: 'BAD_REQUEST' })
      const promptText = typeof lastUserMsg.content === 'string'
        ? lastUserMsg.content
        : Array.isArray(lastUserMsg.content)
          ? lastUserMsg.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
          : String(lastUserMsg.content)

      let sessionId = body.sessionId
      if (sessionId) {
        await ctxResume(engine, cfg, sessionId).catch(err => {
          // 与 zcode 行为对齐：sessionId 不可用则新建（需 cwd）
          sessionId = undefined
        })
      }
      if (!sessionId) {
        const workspacePath = path.resolve(String(body.cwd || cfg.defaultWorkspace || cfg.dataDir || process.cwd()))
        if (!workspacePath || workspacePath === '.') throw new Error("missing 'cwd'（新建会话需要工作目录；或传 sessionId 续聊）")
        const created = await engine.createSession({ cwd: workspacePath, permission: cfg.defaultMode })
        // pi 引擎 createSession 返回会话包装（httpId）；兼容 {session:{sessionId}} 形状（zcode 口径）
        sessionId = created?.httpId || created?.session?.sessionId
      }
      const ses = engine.require(sessionId)

      // 临时指定模型（provider/model 形式）
      if (body.model && body.model.includes('/')) {
        const [providerId, ...rest] = body.model.split('/')
        const modelId = rest.join('/')
        if (providerId && modelId) {
          await ses.request('set_model', { provider: providerId, id: modelId }).catch(() => {})
        }
      }

      const completionId = `chatcmpl-${randomUUID()}`
      const createdTime = Math.floor(Date.now() / 1000)
      const modelName = body.model || ses.state.model?.id || 'pi-model'

      // 流式
      if (body.stream) {
        res.statusCode = 200
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache')
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders?.()

        const cursor = ses.ringSeq
        let sawTurnStart = false
        let cleanedUp = false
        const cleanup = () => {
          if (cleanedUp) return
          cleanedUp = true
          off()
          res.end()
        }
        const onEvent = ev => {
          if (ev.sessionId !== sessionId) return
          if (typeof ev.seq === 'number' && ev.seq <= cursor) return
          const t = ev.type
          const pl = ev.payload || {}
          if (t === 'turn.started') { sawTurnStart = true; return }
          const deltaText = t === 'model.streaming' && pl.kind === 'text_delta' ? (pl.delta || '') : ''
          if (deltaText) {
            const chunk = {
              id: completionId, object: 'chat.completion.chunk', created: createdTime,
              model: modelName, sessionId,
              choices: [{ index: 0, delta: { content: deltaText }, finish_reason: null }],
            }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            return
          }
          if (t === 'turn.completed' && sawTurnStart) {
            const finalChunk = {
              id: completionId, object: 'chat.completion.chunk', created: createdTime,
              model: modelName, sessionId,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            }
            res.write(`data: ${JSON.stringify(finalChunk)}\n\n`)
            res.write('data: [DONE]\n\n')
            cleanup()
          }
        }
        const off = ses.subscribe(onEvent)
        req.on('close', () => { cleanedUp = true; off() })

        await ses.promptTurn(promptText, { timeoutMs: body.timeoutMs || 300_000 }).catch(() => {})
        if (!cleanedUp) cleanup() // 事件流兜底（turn.completed 先到则已 cleanup）
        return
      }

      // 非流式：执行并等待
      const result = await ses.promptTurn(promptText, { timeoutMs: body.timeoutMs || 300_000 })
      const usage = result.usage ? toOpenAiUsage(result.usage) : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      sendJson(res, 200, {
        id: completionId,
        object: 'chat.completion',
        created: createdTime,
        model: modelName,
        sessionId,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: result.content, reasoning_content: result.reasoning },
          finish_reason: 'stop',
        }],
        usage,
      })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: err.message })
    }
  })
}