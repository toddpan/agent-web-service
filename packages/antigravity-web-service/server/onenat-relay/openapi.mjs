// openapi.mjs — /onenat-relay/* 11 条路由的 OpenAPI 声明，与 routes.mjs 的路由代码同源。
// 宿主 spec 构造器把自己的 ok/err/body/obj 辅助函数与 security 传入，把返回值展开进 paths：
//   ...onenatRelayPaths({ ok, err, body, obj, security: bearer })
// 同一份路由在三个兄弟插件里只有一份接口文档（vendoring 字节一致分发，sync --check 校验）。
// 响应码按 routes.mjs 的真实行为声明：成功 200；动作抛出的业务错误按其 status 回（缺省 400，
// code 缺省 ONENAT_RELAY_FAILED）；local-token 非本机同源 → 403。

export const ONENAT_RELAY_TAG = 'onenat-relay'

const FAILED = 'ONENAT_RELAY_FAILED（动作失败；relay 抛出的业务错误按其 status/code 返回）'
const LOCAL_TOKEN_403 = '请在本机界面中操作，或输入管理令牌'

/**
 * @param {object} h 宿主 spec 构造器的辅助函数（各兄弟插件形状相同）
 * @param {(desc?: string, schema?: object) => object} h.ok
 * @param {(desc: string) => object} h.err
 * @param {(schema: object) => object} h.body
 * @param {(props: object, required?: string[]) => object} h.obj
 * @param {object[]} [h.security] 安全方案（如 [{ bearerAuth: [] }]）
 * @param {string} [h.tag] 标签名，缺省 'onenat-relay'
 * @returns {Record<string, object>} 可直接展开进 OpenAPI paths 的对象
 */
export function onenatRelayPaths(h) {
  for (const name of ['ok', 'err', 'body', 'obj']) {
    if (typeof h?.[name] !== 'function') throw new Error(`onenatRelayPaths 缺少辅助函数 ${name}`)
  }
  const { ok, err, body, obj } = h
  const security = h.security
  const tags = [h.tag || ONENAT_RELAY_TAG]
  const op = (summary, responses, requestBody) => ({ tags, summary, ...(security ? { security } : {}), ...(requestBody ? { requestBody } : {}), responses })
  const okFail = { 200: ok(), 400: err(FAILED) }
  return {
    '/onenat-relay': { get: op('oneNat 公网中继状态 OnenatRelayStatus（bound/serverUrl/owner/deviceName/autoStart/tunnel/publicApiUrl…）', okFail) },
    '/onenat-relay/device/start': {
      post: op('发起 oneNat 设备码授权（返回不含 deviceCode 的 pendingAuth）', okFail, body(obj({ serverUrl: { type: 'string' }, name: { type: 'string' } }))),
    },
    '/onenat-relay/device/cancel': { post: op('取消进行中的设备码授权（回 OnenatRelayStatus）', okFail) },
    '/onenat-relay/start': { post: op('启动公网中继隧道（已绑定；幂等，回 OnenatRelayStatus）', okFail) },
    '/onenat-relay/stop': { post: op('停止公网中继隧道（保留绑定，回 OnenatRelayStatus）', okFail) },
    '/onenat-relay/unbind': { post: op('解绑 oneNat（吊销设备令牌与托管 API Key，回 OnenatRelayStatus）', okFail) },
    '/onenat-relay/client/update': { get: op('检查 onenat 客户端更新 {installed, current, latest, updateAvailable}', okFail) },
    '/onenat-relay/client/install': { post: op('安装 onenat 客户端（{force?}）', okFail, body(obj({ force: { type: 'boolean' } }))) },
    '/onenat-relay/client/upgrade': { post: op('升级 onenat 客户端（{force?}）', okFail, body(obj({ force: { type: 'boolean' } }))) },
    '/onenat-relay/client/logs': { get: op('onenat 客户端日志尾部 {lines: string[]}', okFail) },
    '/onenat-relay/local-token': { get: op('本机回环同源临时令牌（仅设置页自取；带代理头/非同源 → 403）', { 200: ok(), 403: err(LOCAL_TOKEN_403) }) },
  }
}

/** 11 条操作的 'METHOD /path' 清单（契约套件与宿主自检用） */
export const ONENAT_RELAY_OPERATIONS = Object.freeze([
  'GET /onenat-relay',
  'POST /onenat-relay/device/start',
  'POST /onenat-relay/device/cancel',
  'POST /onenat-relay/start',
  'POST /onenat-relay/stop',
  'POST /onenat-relay/unbind',
  'GET /onenat-relay/client/update',
  'POST /onenat-relay/client/install',
  'POST /onenat-relay/client/upgrade',
  'GET /onenat-relay/client/logs',
  'GET /onenat-relay/local-token',
])
