// routes/questions.mjs — 提问/授权答复桥（对齐 dsh user-questions.ts 的路由与形状）
// ZCode 运行时通过 RPC extension_ui_request（select/confirm/input/editor 对话框）
// 向客户端征询；本桥把它们登记为挂起批次，
// 由远程调用方经 REST 查询与答复（超时由 pi 侧自动取消）。
import { sendJson } from '../http.mjs'


const NOT_FOUND = (msg, code) => ({ ok: false, error: msg, code })

/** 聚合活跃会话的挂起问题批次（sessionId 过滤；null=全部） */
function listQuestionsOf(engine, sessionIdFilter) {
  const batches = []
  for (const [id, ses] of engine.sessions) {
    if (sessionIdFilter && id !== sessionIdFilter) continue
    for (const b of ses.listQuestions().flat()) batches.push({ ...b, sessionId: id })
  }
  return batches
}

export function registerQuestionRoutes(router, engine) {
  // 查询挂起的问题批次
  router.get('/sessions/:id/questions', async (_req, res, p) => {
    const batches = listQuestionsOf(engine, p.id)
    sendJson(res, 200, {
      ok: true,
      data: {
        sessionId: p.id,
        bridge: 'pi-extension-ui-v1',
        // 契约 3.3（dsh 0.9.0）：count>0 的批次均由 REST 桥持有，source 恒为 'rest-bridge'
        source: 'rest-bridge',
        count: batches.length,
        batches,
      },
    })
  })

  // 全局挂起批次（跨会话，控制台轮询用；dsh 无此路由，附加能力）
  router.get('/questions', async (_req, res) => {
    const batches = listQuestionsOf(engine, null)
    sendJson(res, 200, { ok: true, data: { count: batches.length, batches, source: 'rest-bridge' } })
  })

  // 提交答复
  router.post('/sessions/:id/answers', async (_req, res, p, _q, body) => {
    const list = listQuestionsOf(engine, p.id)
    if (list.length === 0) {
      return sendJson(res, 409, { ok: false, error: '该会话当前没有挂起的问题', code: 'NO_PENDING_QUESTION' })
    }
    const isAnswersShape = body && typeof body === 'object' && Array.isArray(body.answers)
    const isActionShape = body && typeof body === 'object' && typeof body.action === 'string'
    if (!isAnswersShape && !isActionShape) {
      return sendJson(res, 400, { ok: false, error: '需要 {action,...} 或 {answers:[{id,selected[],custom?}]} 形状的答复', code: 'BAD_REQUEST' })
    }
    if (isAnswersShape && body.answers.length === 0) {
      return sendJson(res, 400, { ok: false, error: 'answers 不能为空', code: 'BAD_REQUEST' })
    }
    let batch
    if (typeof body?.batchId === 'string' && body.batchId) {
      batch = list.find(b => b.batchId === body.batchId)
      if (!batch) return sendJson(res, 404, { ok: false, error: `批次 ${body.batchId} 不存在或已答复`, code: 'NOT_FOUND' })
    } else {
      batch = list[0]
    }
    const ses = engine.get(batch.sessionId)
    if (!ses) return sendJson(res, 409, NOT_FOUND('问题所属会话已不活跃，无法答复', 'SESSION_NOT_LIVE'))
    // 真实 pi 会话按 extension_ui requestId 定位；测试替身（契约夹具注入的批次无 requestId）
    // 按 batchId 定位 —— 两者择一传入，引擎实现各自识别
    const result = ses.answerUiRequest(batch.requestId || batch.batchId, body)
    if (!result.ok) {
      return sendJson(res, result.code === 'NOT_FOUND' ? 404 : 400, { ok: false, error: result.error, code: result.code })
    }
    // 契约 3.3：answered 必须是「答复条数」（dsh 语义 = normalized.length）；
    // answers 形状按提供条数计，action 形状按一次交互计为 1
    const answeredCount = isAnswersShape ? body.answers.length : 1
    sendJson(res, 200, { ok: true, data: { sessionId: p.id, batchId: batch.batchId, answered: answeredCount } })
  })
}
