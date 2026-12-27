// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/model-config.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/model-config.check.mjs — 管理员面模型配置（契约 3.4）
//
// 期望值对照 dsh src/model-config*.ts 与共享模块 packages/web-service-shared/src/routes/model-config.mjs：
//   GET /model-config/inspect（自身 runtime）→ 200 完整巡检形状（version 1 / source node-manager /
//     capabilities 固定 8 字段 / models / activation 'future-sessions' / instanceId 进程级稳定）；
//     runtime 与自身不符 → 501 NOT_SUPPORTED + 精确文案。
//   native 面（native/inspect + preview/apply/rollback）恒 501 NOT_SUPPORTED +
//     「Native model configuration request was refused」。
//   node 面（node/inspect + node/preview|apply|rollback）恒 503 MODEL_NODE_NOT_INSTALLED +
//     「This node has no model node bridge; install the node agent skill first」。
const RUNTIME_MISMATCH_ERROR = 'Model configuration inspection is not supported for this runtime or host'
const NATIVE_REFUSED_ERROR = 'Native model configuration request was refused'
const NODE_NOT_INSTALLED_ERROR = 'This node has no model node bridge; install the node agent skill first'

/** 从 /system/status 的 name 推断宿主自身 runtime（'zcode-web-service' → 'zcode'） */
async function ownRuntime(h, t) {
  const res = await h.call('GET', '/system/status')
  const name = String(res.json?.data?.name || '')
  t.match(name, /-web-service$/, '无法从 /system/status data.name 推断 runtime')
  return name.replace(/-web-service$/, '')
}

function others(runtime) {
  const all = ['zcode', 'claude-code', 'codex', 'dsh']
  return all.filter((r) => r !== runtime)[0]
}

export const checks = [
  {
    name: 'GET /model-config/inspect（自身 runtime）→ 200 完整巡检形状（3.4）',
    run: async (h, t) => {
      const runtime = await ownRuntime(h, t)
      const res = await h.call('GET', '/model-config/inspect')
      if (res.status !== 200) {
        // 基线允许的缺口：路由不存在（404）时照常记失败；其余非 200 形状也要给出精确期望
        t.eq(res.status, 200, `期望 200 巡检形状（宿主实现自身 runtime 巡检），实际 ${res.status}（${JSON.stringify(res.json?.code)}）`)
        return
      }
      const d = res.json?.data
      t.eq(d?.version, 1, 'data.version 应为 1')
      t.eq(d?.runtime, runtime, `data.runtime 应为宿主自身 runtime '${runtime}'`)
      t.type(d?.instanceId, 'string', 'data.instanceId 应为 string（进程级稳定随机 id）')
      t.eq(d?.supported, true, 'data.supported 应为 true')
      t.eq(d?.source, 'node-manager', "data.source 应为 'node-manager'")
      const caps = d?.capabilities
      t.deepEq(caps, { inspect: true, preview: false, apply: false, rollback: false, providers: false, secrets: false, routing: false, conditionalWrite: 'none' }, 'capabilities 应与 dsh 逐字段一致')
      if (d?.nodeDefault !== undefined) {
        t.type(d.nodeDefault?.provider, 'string', 'nodeDefault.provider 应为 string')
        t.type(d.nodeDefault?.model, 'string', 'nodeDefault.model 应为 string')
      }
      t.type(d?.models, 'array', 'data.models 应为 array')
      if (Array.isArray(d?.models) && d.models.length) {
        const m = d.models[0]
        t.type(m?.provider, 'string', 'models[].provider 应为 string')
        t.type(m?.id, 'string', 'models[].id 应为 string')
        t.type(m?.name, 'string', 'models[].name 应为 string')
        t.type(m?.isDefault, 'boolean', 'models[].isDefault 应为 boolean')
      }
      t.eq(d?.activation, 'future-sessions', "data.activation 应为 'future-sessions'")
    },
  },
  {
    name: 'GET /model-config/inspect?runtime=<与自身不符> → 501 NOT_SUPPORTED + 精确文案',
    run: async (h, t) => {
      const runtime = await ownRuntime(h, t)
      const res = await h.call('GET', `/model-config/inspect?runtime=${others(runtime)}`)
      t.eq(res.status, 501, '应 501')
      t.eq(res.json?.ok, false, 'ok 应为 false')
      t.eq(res.json?.code, 'NOT_SUPPORTED', 'code 应为 NOT_SUPPORTED')
      t.eq(res.json?.error, RUNTIME_MISMATCH_ERROR, 'error 文案应与 dsh 逐字一致')
    },
  },
  {
    name: 'native 面：native/inspect + preview/apply/rollback 恒 501 NOT_SUPPORTED（共享模块形状）',
    run: async (h, t) => {
      const probes = [
        ['GET', '/model-config/native/inspect'],
        ['POST', '/model-config/preview'],
        ['POST', '/model-config/apply'],
        ['POST', '/model-config/rollback'],
      ]
      for (const [method, p] of probes) {
        const res = await h.call(method, p, method === 'GET' ? {} : { body: {} })
        const isEndpointNotFound = res.status === 404 && String(res.json?.error || '').startsWith('Endpoint not found')
        if (isEndpointNotFound) {
          t.fail(`${method} ${p}：路由缺失（Endpoint not found）。期望 501 {code:'NOT_SUPPORTED', error:'${NATIVE_REFUSED_ERROR}'}（共享模块参考形状）`)
          continue
        }
        t.eq(res.status, 501, `${method} ${p} 应 501（宿主无原生 settings 写面）`)
        t.eq(res.json?.code, 'NOT_SUPPORTED', `${p} code 应为 NOT_SUPPORTED`)
        t.eq(res.json?.error, NATIVE_REFUSED_ERROR, `${p} error 文案应与 dsh native Refusal 一致`)
      }
    },
  },
  {
    name: 'node 面：node/inspect + node/preview|apply|rollback 恒 503 MODEL_NODE_NOT_INSTALLED',
    run: async (h, t) => {
      const probes = [
        ['GET', '/model-config/node/inspect'],
        ['POST', '/model-config/node/preview'],
        ['POST', '/model-config/node/apply'],
        ['POST', '/model-config/node/rollback'],
      ]
      for (const [method, p] of probes) {
        const res = await h.call(method, p, method === 'GET' ? {} : { body: {} })
        const isEndpointNotFound = res.status === 404 && String(res.json?.error || '').startsWith('Endpoint not found')
        if (isEndpointNotFound) {
          t.fail(`${method} ${p}：路由缺失（Endpoint not found）。期望 503 {code:'MODEL_NODE_NOT_INSTALLED', error:'${NODE_NOT_INSTALLED_ERROR}'}（dsh 未装节点代理形状）`)
          continue
        }
        t.eq(res.status, 503, `${method} ${p} 应 503（节点代理未安装）`)
        t.eq(res.json?.code, 'MODEL_NODE_NOT_INSTALLED', `${p} code 应为 MODEL_NODE_NOT_INSTALLED`)
        t.eq(res.json?.error, NODE_NOT_INSTALLED_ERROR, `${p} error 文案应与 dsh model-config-node unavailable() 一致`)
      }
    },
  },
]
