// routes/openapi.mjs — 共享路由的 OpenAPI 声明，与同目录 model-config.mjs / system-prompt.mjs
// 的路由代码同源。宿主 spec 构造器把自己的 ok/err/body/obj 辅助函数、security 与路径参数声明传入，
// 把返回值展开进 paths：
//   ...modelConfigPaths({ ok, err, body, obj, security: bearer })
//   ...sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam })
// 同一份路由在三个兄弟插件里只有一份接口文档（vendoring 字节一致分发，sync --check 校验）。
import { NATIVE_REFUSED_ERROR, NODE_NOT_INSTALLED, RUNTIME_MISMATCH_ERROR } from './model-config.mjs'

export const MODEL_CONFIG_TAG = 'model-config'

/**
 * /model-config/* 9 条（管理员面，契约 3.4）。CLI 型宿主的真实行为：
 *   inspect  → 200；?runtime= 与宿主不符 → 501；目录读取失败 → 503
 *   native/* → 恒 501（没有原生 settings 写面）
 *   node/*   → 恒 503（没有安装节点代理）
 * @param {object} h 见 onenat-relay/openapi.mjs 的同名辅助函数约定
 */
export function modelConfigPaths(h) {
  for (const name of ['ok', 'err', 'body', 'obj']) {
    if (typeof h?.[name] !== 'function') throw new Error(`modelConfigPaths 缺少辅助函数 ${name}`)
  }
  const { ok, err, body, obj } = h
  const security = h.security
  const tags = [h.tag || MODEL_CONFIG_TAG]
  const op = (summary, responses, extra) => ({ tags, summary, ...(security ? { security } : {}), ...(extra || {}), responses })
  const refused = err(NATIVE_REFUSED_ERROR)
  const notInstalled = err(NODE_NOT_INSTALLED.error)
  return {
    '/model-config/inspect': {
      get: op('只读巡检本宿主模型配置（?runtime= 与宿主不符 → 501；版本/能力位/默认模型/模型目录快照）', {
        200: ok('version/runtime/instanceId/supported/source/capabilities/nodeDefault?/models/activation'),
        501: err(`${RUNTIME_MISMATCH_ERROR}（NOT_SUPPORTED）`),
        503: err('MODEL_CATALOG_UNAVAILABLE / MODEL_CONFIG_UNAVAILABLE'),
      }, { parameters: [{ name: 'runtime', in: 'query', required: false, schema: { type: 'string' } }] }),
    },
    '/model-config/native/inspect': { get: op('原生 settings 巡检（CLI 型宿主没有原生写面 → 恒 501 NOT_SUPPORTED）', { 501: refused }) },
    '/model-config/preview': { post: op('预览模型配置变更（CLI 型宿主 → 恒 501 NOT_SUPPORTED）', { 501: refused }, { requestBody: body(obj()) }) },
    '/model-config/apply': { post: op('应用模型配置变更（CLI 型宿主 → 恒 501 NOT_SUPPORTED）', { 501: refused }, { requestBody: body(obj()) }) },
    '/model-config/rollback': { post: op('回滚模型配置（CLI 型宿主 → 恒 501 NOT_SUPPORTED）', { 501: refused }, { requestBody: body(obj()) }) },
    '/model-config/node/inspect': { get: op('节点代理模型配置巡检（未安装节点代理 → 恒 503 MODEL_NODE_NOT_INSTALLED）', { 503: notInstalled }) },
    '/model-config/node/preview': { post: op('节点代理预览变更（未安装节点代理 → 恒 503）', { 503: notInstalled }, { requestBody: body(obj()) }) },
    '/model-config/node/apply': { post: op('节点代理应用变更（未安装节点代理 → 恒 503）', { 503: notInstalled }, { requestBody: body(obj()) }) },
    '/model-config/node/rollback': { post: op('节点代理回滚（未安装节点代理 → 恒 503）', { 503: notInstalled }, { requestBody: body(obj()) }) },
  }
}

/**
 * GET/PUT /sessions/{id}/system-prompt（契约 3.1）。与 dsh 一致：不校验会话是否存在（不回 404）；
 * PUT 未提供 → 400 防误清空；落盘失败 → 500。
 * @param {object} h 同上，另需 { idParam }（宿主的 {id} 路径参数声明）
 */
export function sessionSystemPromptPaths(h) {
  for (const name of ['ok', 'err', 'body', 'obj']) {
    if (typeof h?.[name] !== 'function') throw new Error(`sessionSystemPromptPaths 缺少辅助函数 ${name}`)
  }
  const { ok, err, body, obj } = h
  const security = h.security
  const tags = [h.tag || 'sessions']
  const base = { tags, ...(security ? { security } : {}), ...(h.idParam ? { parameters: [h.idParam] } : {}) }
  return {
    '/sessions/{id}/system-prompt': {
      get: {
        ...base,
        summary: '读回会话级追加 systemPrompt 全文（{systemPrompt, supported, hasSystemPrompt, systemPromptLength, updatedAt?}；不校验会话存在）',
        responses: { 200: ok() },
      },
      put: {
        ...base,
        summary: '动态更新/清空会话级追加 systemPrompt（下一次模型步生效，无需重建会话；未提供 → 400 防误清空）',
        requestBody: body(obj({
          systemPrompt: { type: 'string', description: "string 必填；'' = 清空追加段；\\r\\n/\\r 归一为 \\n 并 trim" },
          appendSystemPrompt: { type: 'string', description: 'systemPrompt 的等价别名；二者同时提供且值不同 → 400 SYSTEM_PROMPT_CONFLICT' },
        })),
        responses: { 200: ok('...status, applied, cleared'), 400: err('SYSTEM_PROMPT_REQUIRED/INVALID/CONFLICT/TOO_LONG'), 500: err('PERSIST_FAILED') },
      },
    },
  }
}

/** 共享路由的 'METHOD /path' 清单（9 + 2） */
export const SHARED_ROUTE_OPERATIONS = Object.freeze([
  'GET /model-config/inspect',
  'GET /model-config/native/inspect',
  'POST /model-config/preview',
  'POST /model-config/apply',
  'POST /model-config/rollback',
  'GET /model-config/node/inspect',
  'POST /model-config/node/preview',
  'POST /model-config/node/apply',
  'POST /model-config/node/rollback',
  'GET /sessions/{id}/system-prompt',
  'PUT /sessions/{id}/system-prompt',
])
