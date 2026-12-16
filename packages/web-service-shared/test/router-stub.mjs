// 微型路由桩：只实现分发所需的最小面（方法/路径匹配/参数提取/JSON 预读），
// 形状与各 CLI 型插件的 server/http.mjs HttpRouter 一致，供共享模块的单元测试使用。
import { sendJson } from './send-json.mjs'

export class RouterStub {
  constructor() {
    this.routes = []
  }

  add(method, pathPattern, handler, options = {}) {
    const paramNames = []
    const regexStr = pathPattern
      .replace(/:([a-zA-Z0-9_]+)/g, (_, name) => { paramNames.push(name); return '([^/]+)' })
      .replace(/\//g, '\\/')
    this.routes.push({ method: method.toUpperCase(), pattern: new RegExp(`^${regexStr}$`), paramNames, handler, rawBody: options.rawBody, auth: options.auth })
  }
  get(p, h, o) { this.add('GET', p, h, o) }
  post(p, h, o) { this.add('POST', p, h, o) }
  put(p, h, o) { this.add('PUT', p, h, o) }
  patch(p, h, o) { this.add('PATCH', p, h, o) }
  delete(p, h, o) { this.add('DELETE', p, h, o) }

  /** 直接调用：method + 路径 + 已解析的 query/body → { status, payload } */
  async request(method, pathname, { query = {}, body = null, headers = {}, socket = {} } = {}) {
    const route = this.routes.find(r => r.method === method.toUpperCase() && r.pattern.test(pathname))
    if (!route) return { status: 404, payload: { ok: false, error: 'Endpoint not found', code: 'NOT_FOUND' } }
    const m = pathname.match(route.pattern)
    const params = {}
    route.paramNames.forEach((name, i) => { params[name] = decodeURIComponent(m[i + 1] || '') })
    const res = {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writableEnded: false,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v },
      removeHeader(k) { delete this.headers[k.toLowerCase()] },
      end() { this.writableEnded = true },
    }
    const req = { method: method.toUpperCase(), url: pathname, headers, socket: { localPort: 3081, remoteAddress: '127.0.0.1', ...socket } }
    await route.handler(req, res, params, query, body)
    if (!res.writableEnded) res.end()
    return { status: res.statusCode, payload: res.payload, headers: res.headers }
  }
}

/** 与各插件 server/http.mjs 的 sendJson 同形（补 timestamp、置 Content-Type/Length） */
export { sendJson }
