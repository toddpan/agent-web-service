// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: suites/models.check.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// suites/models.check.mjs — 模型 / 提供方 / 预设 / 设置（契约 2 节 models + 3.2 teamModeSupported）
export const checks = [
  {
    name: 'GET /models → models 数组形状 + teamModeSupported（3.2）',
    run: async (h, t) => {
      const res = await h.call('GET', '/models')
      t.eq(res.status, 200, '应 200')
      const d = res.json?.data
      t.type(d?.models, 'array', 'data.models 应为 array')
      t.ok(Array.isArray(d?.models) && d.models.length > 0, 'models 应非空（FakeEngine 提供固定目录）')
      const m = d?.models?.[0]
      t.type(m?.id, 'string', 'models[].id 应为 string')
      t.type(m?.provider, 'string', 'models[].provider 应为 string')
      t.type(m?.name, 'string', 'models[].name 应为 string')
      if (m?.reasoning !== undefined) {
        t.type(m.reasoning, 'object', 'reasoning 出现时应为 object')
        t.type(m.reasoning?.efforts, 'array', 'reasoning.efforts 应为 array')
      }
      t.type(d?.teamModeSupported, 'boolean', 'data.teamModeSupported 应为 boolean（3.2，dsh 0.8.0 字段）')
      if (d?.defaultModel !== undefined) {
        t.type(d.defaultModel?.provider, 'string', 'defaultModel.provider 应为 string')
        t.type(d.defaultModel?.model, 'string', 'defaultModel.model 应为 string')
      }
    },
  },
  {
    name: 'GET /models/default → {provider, model}',
    run: async (h, t) => {
      const res = await h.call('GET', '/models/default')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.provider, 'string', 'data.provider 应为 string')
      t.type(res.json?.data?.model, 'string', 'data.model 应为 string')
    },
  },
  {
    name: "PUT /models/default {provider,model} → 200 回显 model（core 同语义；501 降级仅限「全局默认由宿主进程托管」时）",
    run: async (h, t) => {
      const res = await h.call('PUT', '/models/default', { body: { provider: 'fake-provider', model: 'fake-model' } })
      if (res.status === 200) {
        t.eq(res.json?.ok, true, 'ok 应为 true')
        // 放宽（宿主本质差异）：单 provider 宿主（如 Claude 恒 anthropic）可能不回显传入的
        // provider，但必须回显 model；多 provider 宿主（dsh/zcode 语义）应原样回显 provider
        t.type(res.json?.data?.provider, 'string', 'data.provider 应为 string')
        t.eq(res.json?.data?.model, 'fake-model', 'data.model 应回显')
        return
      }
      // 放宽（宿主本质差异）：全局默认由桌面端/进程托管，API 层拒绝 → 必须是 501 + 明确 code，
      // 不得 404/500
      t.eq(res.status, 501, `期望 200 回显或 501 降级，实际 ${res.status}`)
      t.ok(['NOT_SUPPORTED', 'SERVICE_PROCESS_MANAGED'].includes(res.json?.code), `501 时 code 应为 NOT_SUPPORTED|SERVICE_PROCESS_MANAGED（实际 ${res.json?.code}）`)
    },
  },
  {
    name: "PUT /models/default 缺 provider/model → 400 \"Missing required fields 'provider' and 'model'\"",
    run: async (h, t) => {
      const res = await h.call('PUT', '/models/default', { body: {} })
      t.eq(res.status, 400, '应 400')
      t.eq(res.json?.code, 'BAD_REQUEST', 'code 应为 BAD_REQUEST')
    },
  },
  {
    name: 'GET /providers → [{id, displayName?, models[]}]',
    run: async (h, t) => {
      const res = await h.call('GET', '/providers')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data, 'array', 'data 应为 array')
      if (Array.isArray(res.json?.data) && res.json.data.length) {
        const p = res.json.data[0]
        t.type(p?.id, 'string', 'providers[].id 应为 string')
        t.type(p?.models, 'array', 'providers[].models 应为 array')
      }
    },
  },
  {
    name: 'GET /presets → {presets: []}',
    run: async (h, t) => {
      const res = await h.call('GET', '/presets')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data?.presets, 'array', 'data.presets 应为 array')
    },
  },
  {
    name: 'GET /settings → 200 object',
    run: async (h, t) => {
      const res = await h.call('GET', '/settings')
      t.eq(res.status, 200, '应 200')
      t.type(res.json?.data, 'object', 'data 应为 object')
    },
  },
  {
    name: 'PATCH /settings/api-keys → 404 NOT_FOUND（保留命名空间）',
    run: async (h, t) => {
      const res = await h.call('PATCH', '/settings/api-keys', { body: { anything: true } })
      t.eq(res.status, 404, '应 404（密钥管理归 /api-keys*，不进 settings）')
      t.eq(res.json?.code, 'NOT_FOUND', 'code 应为 NOT_FOUND')
    },
  },
]
