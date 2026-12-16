// 与各插件 server/http.mjs 的 sendJson 保持同形的测试用实现
export function sendJson(res, statusCode, payload) {
  if (res.headersSent) return
  payload.timestamp = Date.now()
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Content-Length', Buffer.byteLength(JSON.stringify(payload)))
  res.payload = payload
  res.headersSent = true
  res.end()
}
