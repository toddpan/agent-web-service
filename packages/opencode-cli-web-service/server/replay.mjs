// replay.mjs — 事件重放合并：引擎磁盘存储（服务重启前的历史，事件集经过滤）
// + 内存 ring（本进程捕获的完整实时流），按 eventId 去重、按 seq 排序。
export async function collectEvents(engine, sessionId, afterSeq) {
  const ringEvents = engine.ring.get(sessionId)?.events ?? []
  let events = []
  const seen = new Set()
  if (afterSeq != null || ringEvents.length === 0) {
    const fetchStore = async () => engine.events(sessionId, afterSeq != null ? { afterSeq } : {})
    try {
      let store
      try {
        store = await fetchStore()
      } catch (e) {
        // 空闲会话被运行时卸载：复活后重取一次
        if (String(e.message).includes('not active')) {
          await engine.resumeSession({ sessionId })
          store = await fetchStore()
        } else throw e
      }
      for (const ev of store?.events ?? []) {
        if (!seen.has(ev.eventId)) { seen.add(ev.eventId); events.push(ev) }
      }
    } catch { /* store may not have this session; ring may still serve */ }
  }
  for (const ev of ringEvents) {
    if (seen.has(ev.eventId)) continue
    if (afterSeq != null && typeof ev.seq === 'number' && ev.seq <= afterSeq) continue
    seen.add(ev.eventId)
    events.push(ev)
  }
  events.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
  let eventSeq = null
  for (const ev of events) if (typeof ev.seq === 'number') eventSeq = Math.max(eventSeq ?? 0, ev.seq)
  if (eventSeq == null) eventSeq = engine.ringEventSeq(sessionId)
  return { sessionId, events, eventSeq }
}
