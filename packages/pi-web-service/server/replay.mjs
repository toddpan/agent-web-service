// replay.mjs — 事件重放（pi 版）：pi 事件模型为 PiSession 进程内环形缓冲（ring），
// 没有独立磁盘事件库。会话活跃时直接从 ring 重放；不活跃时复活 pi RPC 进程后 ring 为空——
// 此时返回空事件集 + 说明，磁盘历史请改走 GET /sessions/{id}/history。
export async function collectEvents(engine, sessionId, afterSeq) {
  let ses = engine.get(sessionId)
  let revived = false
  if (!ses) {
    try {
      ses = await engine.resumeSession({ sessionId })
      revived = true
    } catch { /* 未登记/无磁盘会话 */ }
  }
  if (!ses) return { sessionId, events: [], eventSeq: null, persisted: false, note: '该会话未在本服务登记且无 pi 磁盘会话可恢复' }

  const events = afterSeq == null ? ses.ringSnapshot() : ses.eventsAfter(afterSeq)
  let eventSeq = null
  for (const ev of events) {
    if (typeof ev.seq === 'number') eventSeq = Math.max(eventSeq ?? 0, ev.seq)
  }
  if (eventSeq == null) eventSeq = ses.ringSeq
  const note = revived ? 'pi 事件为进程内环形缓冲；会话进程刚被复活，历史事件请用 GET /sessions/{id}/history' : undefined
  return { sessionId, events, eventSeq, persisted: false, ...(note ? { note } : {}) }
}
