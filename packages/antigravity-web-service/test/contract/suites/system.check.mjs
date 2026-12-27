// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/system.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/system.check.mjs — 系统状态 / 更新 / 机器指纹（契约 3.6）
//
// /system/status 的 dsh 字段必须同名同类型出现（兄弟插件可带自家附加字段）；
// capabilities 为家族扩展位（sessionSystemPrompt / teamMode / onenatRelay / modelConfig）。
const STATUS_FIELDS = [
  ['name', 'string'], ['version', 'string'], ['status', 'string'], ['port', 'number'],
  ['standaloneRunning', 'boolean'], ['standaloneBindIp', 'string'], ['prefix', 'string'],
  ['workspacesCount', 'number'], ['providers', 'array'], ['authEnabled', 'boolean'],
  ['apiKeyCount', 'number'], ['keysStoreDegraded', 'boolean'], ['uptime', 'number'],
]

export const checks = [
  {
    name: '/system/status：dsh 字段同名同类型逐项出现（3.6）',
    run: async (h, t) => {
      const res = await h.call('GET', '/system/status')
      t.eq(res.status, 200, '应 200')
      const data = res.json?.data
      t.type(data, 'object', 'data 应为 object')
      const problems = []
      for (const [key, typeName] of STATUS_FIELDS) {
        const v = data?.[key]
        const got = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v
        if (got !== typeName) problems.push(`${key}: 期望 ${typeName}，实际 ${got}（${JSON.stringify(v)?.slice(0, 60)}）`)
      }
      // standalonePort 可为 undefined（dsh 未开独立服务时省略），出现时必须是 number
      if (data?.standalonePort !== undefined && typeof data.standalonePort !== 'number') {
        problems.push(`standalonePort: 期望 number|undefined，实际 ${typeof data.standalonePort}`)
      }
      // standaloneError 可选，出现时必须是 string
      if (data?.standaloneError !== undefined && typeof data.standaloneError !== 'string') {
        problems.push(`standaloneError: 期望 string|undefined，实际 ${typeof data.standaloneError}`)
      }
      t.ok(problems.length === 0, `字段缺口/类型不符 ${problems.length} 处：\n  ${problems.join('\n  ')}`)
    },
  },
  {
    name: '/system/status：capabilities 家族扩展位（3.6）',
    run: async (h, t) => {
      const res = await h.call('GET', '/system/status')
      const caps = res.json?.data?.capabilities
      t.type(caps, 'object', 'data.capabilities 应为 object')
      t.type(caps?.sessionSystemPrompt, 'boolean', 'capabilities.sessionSystemPrompt 应为 boolean')
      t.type(caps?.teamMode, 'boolean', 'capabilities.teamMode 应为 boolean')
      t.eq(caps?.onenatRelay, true, 'capabilities.onenatRelay 应为 true')
      t.type(caps?.modelConfig, 'object', 'capabilities.modelConfig 应为 object')
      t.eq(caps?.modelConfig?.inspect, true, 'modelConfig.inspect 应为 true')
      t.eq(caps?.modelConfig?.native, false, 'modelConfig.native 应为 false')
      t.eq(caps?.modelConfig?.node, false, 'modelConfig.node 应为 false')
    },
  },
  {
    name: '/system/updates：current + updateAvailable',
    run: async (h, t) => {
      const res = await h.call('GET', '/system/updates')
      t.eq(res.status, 200, '应 200')
      const data = res.json?.data
      t.type(data?.current, 'string', 'data.current 应为 string')
      t.type(data?.updateAvailable, 'boolean', 'data.updateAvailable 应为 boolean')
    },
  },
  {
    name: '/ping：机器指纹 ips/macs/hint',
    run: async (h, t) => {
      const res = await h.call('GET', '/ping')
      t.eq(res.status, 200, '应 200')
      const data = res.json?.data
      t.type(data?.ips, 'array', 'data.ips 应为 array')
      t.type(data?.macs, 'array', 'data.macs 应为 array')
      t.type(data?.hint, 'string', 'data.hint 应为 string')
    },
  },
]
