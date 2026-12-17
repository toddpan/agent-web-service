// routes/model-config.mjs — 管理员面模型配置接口（宿主无关）
// 移植自 dsh-web-service@0.10.4 src/model-config.ts / model-config-native.ts / model-config-node.ts，
// 响应形状与错误码逐项对齐（见 docs/INTERFACE-CONTRACT.md 3.4）：
//   GET  /model-config/inspect                → 只读巡检（本宿主真实实现：runtime 为宿主自身）
//   GET  /model-config/native/inspect         → 501 NOT_SUPPORTED（CLI 型宿主没有原生 settings 写面）
//   POST /model-config/preview|apply|rollback → 501 NOT_SUPPORTED（同 dsh 对非 dsh runtime 的拒绝形状）
//   GET  /model-config/node/inspect · POST /model-config/node/preview|apply|rollback
//                                            → 503 MODEL_NODE_NOT_INSTALLED（同 dsh 未安装节点代理时的形状）
import { randomUUID } from 'node:crypto'

/** 不透明的进程化身 id：模块生命周期内稳定，进程重启即更换（与 dsh 一致） */
export const modelConfigInstanceId = randomUUID()

export const RUNTIME_MISMATCH_ERROR = 'Model configuration inspection is not supported for this runtime or host'
export const NATIVE_REFUSED_ERROR = 'Native model configuration request was refused'
export const NODE_NOT_INSTALLED = {
  code: 'MODEL_NODE_NOT_INSTALLED',
  error: 'This node has no model node bridge; install the node agent skill first',
}

class UnsupportedModelConfig extends Error {}
class UnavailableModelCatalog extends Error {}

function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只接受有界的原始文本；绝不把宿主对象/toJSON 强转成字符串 */
function text(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024
    && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value)
}

function projectDefault(value) {
  if (value === undefined || value === null) return undefined
  if (!record(value)) throw new UnsupportedModelConfig()
  // 先快照再校验：访问器不能在校验与序列化之间把字段换成对象
  const provider = value.provider
  const model = value.model
  const reasoningEffort = value.reasoningEffort
  if (!text(provider) || !text(model)) throw new UnsupportedModelConfig()
  const selection = { provider, model }
  if (reasoningEffort !== undefined) {
    if (!text(reasoningEffort)) throw new UnsupportedModelConfig()
    selection.reasoningEffort = reasoningEffort
  }
  return selection
}

/**
 * 只用显式允许的字段构造完整响应；目录读取失败可能带上游 Authorization/错误体，
 * 这些连同 settings/schema/headers/凭据记录一律不序列化。
 * @param {unknown} snapshot 宿主给出的 { nodeDefault?, models }（已投影的模型列表）
 */
function projectModels(snapshot, selection) {
  if (!record(snapshot) || !Array.isArray(snapshot.models)) throw new UnsupportedModelConfig()
  if (snapshot.failures !== undefined) {
    if (!Array.isArray(snapshot.failures)) throw new UnsupportedModelConfig()
    // 目录读取失败绝不能伪装成空目录/仅路由目录
    if (snapshot.failures.length > 0) throw new UnavailableModelCatalog()
  }
  const models = []
  const pairs = new Set()
  const providers = new Set()
  for (const item of snapshot.models) {
    if (!record(item)) throw new UnsupportedModelConfig()
    const provider = item.provider
    const id = item.id
    const name = item.name
    const routeOnly = item.routeOnly
    if (!text(provider) || !text(id)) throw new UnsupportedModelConfig()
    const pair = JSON.stringify([provider, id])
    if (pairs.has(pair)) continue
    pairs.add(pair)
    providers.add(provider)
    models.push({
      provider,
      id,
      name: text(name) ? name : id,
      isDefault: selection?.provider === provider && selection.model === id,
      ...(routeOnly === true ? { routeOnly: true } : {}),
    })
  }
  // 路由型 provider（没有模型目录但可直接路由）：id=provider 只是路由占位，不是上游模型 id
  for (const provider of snapshot.routableProviders ?? []) {
    if (!text(provider)) throw new UnsupportedModelConfig()
    if (providers.has(provider)) continue
    models.push({
      provider,
      id: provider,
      name: provider,
      isDefault: selection?.provider === provider,
      routeOnly: true,
    })
  }
  return models
}

/**
 * @param {object} opts
 * @param {'zcode'|'claude-code'|'codex'|string} opts.runtime  宿主运行时名（与 GET /system/status 的 name 去掉 -web-service 一致）
 * @param {(req:object, res:object)=>Promise<boolean>|boolean} opts.rejectAdmin  宿主的管理面鉴权（返回 true = 请求已被终结）
 * @param {() => Promise<object>|object} opts.inspect  返回 { nodeDefault?: {provider,model,reasoningEffort?},
 *        models: [{provider,id,name?,isDefault?,routeOnly?}], routableProviders?: string[], failures?: unknown[] }
 * @param {(res:object, status:number, payload:object)=>void} opts.sendJson
 * @param {(level:string, msg:string, extra?:unknown)=>void} [opts.log]
 */
export function createModelConfigService(opts) {
  const { runtime, rejectAdmin, inspect, sendJson, log = () => {} } = opts
  if (typeof runtime !== 'string' || !runtime) throw new Error('createModelConfigService requires runtime')
  if (typeof rejectAdmin !== 'function') throw new Error('createModelConfigService requires rejectAdmin')
  if (typeof inspect !== 'function') throw new Error('createModelConfigService requires inspect')
  if (typeof sendJson !== 'function') throw new Error('createModelConfigService requires sendJson')

  function registerRoutes(router) {
    // ---------- 只读巡检（P0：不包装无条件的 /models/default 写接口，也不开放 settings/凭据/provider 编辑） ----------
    router.get('/model-config/inspect', async (req, res, _p, query) => {
      // 兜住鉴权/目录读取的一切失败：路由器的通用 catch 会原样回显 message
      try {
        if (await rejectAdmin(req, res)) return
        if (query?.runtime !== undefined && query.runtime !== runtime) throw new UnsupportedModelConfig()
        const snapshot = await inspect()
        const nodeDefault = projectDefault(snapshot?.nodeDefault)
        const models = projectModels(snapshot, nodeDefault)
        sendJson(res, 200, {
          ok: true,
          data: {
            version: 1,
            runtime,
            instanceId: modelConfigInstanceId,
            supported: true,
            source: 'node-manager',
            capabilities: {
              inspect: true,
              preview: false,
              apply: false,
              rollback: false,
              providers: false,
              secrets: false,
              routing: false,
              conditionalWrite: 'none',
            },
            ...(nodeDefault === undefined ? {} : { nodeDefault }),
            models,
            activation: 'future-sessions',
          },
        })
      } catch (error) {
        if (error instanceof UnsupportedModelConfig) {
          sendJson(res, 501, { ok: false, error: RUNTIME_MISMATCH_ERROR, code: 'NOT_SUPPORTED' })
          return
        }
        if (error instanceof UnavailableModelCatalog) {
          sendJson(res, 503, { ok: false, error: 'The host model catalog could not be fully inspected', code: 'MODEL_CATALOG_UNAVAILABLE' })
          return
        }
        // 绝不发送/记录上游异常：它们可能夹带 token、请求头、settings 路径甚至整个 provider 响应体
        log('warn', 'model-config inspect failed')
        sendJson(res, 503, { ok: false, error: 'Model configuration inspection is temporarily unavailable', code: 'MODEL_CONFIG_UNAVAILABLE' })
      }
    }, { auth: 'admin' }) // 管理面：跳过数据面 Key 闸门，鉴权由 rejectAdmin 在 handler 内做（与 dsh 一致）

    // ---------- 原生 settings 面：CLI 型宿主没有，统一按 dsh 对「非 dsh runtime」的拒绝形状回 ----------
    const nativeRefused = async (req, res) => {
      if (await rejectAdmin(req, res)) return
      sendJson(res, 501, { ok: false, code: 'NOT_SUPPORTED', error: NATIVE_REFUSED_ERROR })
    }
    router.get('/model-config/native/inspect', nativeRefused, { auth: 'admin' })
    for (const action of ['preview', 'apply', 'rollback']) {
      router.post(`/model-config/${action}`, nativeRefused, { auth: 'admin' })
    }

    // ---------- 节点代理桥：未安装节点代理 → 503 MODEL_NODE_NOT_INSTALLED（与 dsh 未装节点代理时同形） ----------
    const nodeUnavailable = async (req, res) => {
      if (await rejectAdmin(req, res)) return
      sendJson(res, 503, { ok: false, code: NODE_NOT_INSTALLED.code, error: NODE_NOT_INSTALLED.error })
    }
    router.get('/model-config/node/inspect', nodeUnavailable, { auth: 'admin' })
    for (const action of ['preview', 'apply', 'rollback']) {
      router.post(`/model-config/node/${action}`, nodeUnavailable, { auth: 'admin' })
    }
  }

  return { registerRoutes, runtime }
}
