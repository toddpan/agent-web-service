# web-service-shared

CLI 型 `*-web-service` 插件（`zcode-web-service` / `claude-code-web-service` / `codex-web-service`）**共享的宿主无关模块**——「接口跟 dsh-web-service 一致」中与具体 agent 宿主无关的那部分只在这里写一次，再由 `scripts/sync-shared.mjs` 字节相同地 vendoring 到各插件的 `server/shared/`。完整契约见 [`docs/INTERFACE-CONTRACT.md`](../../docs/INTERFACE-CONTRACT.md)。

> 私有包（不发布到 npm）。各插件 npm 包里带的是 vendored 拷贝。

## 模块

| 文件 | 作用 | 来源（dsh-web-service@0.10.4） |
| --- | --- | --- |
| `system-prompt-store.mjs` | 会话级追加 systemPrompt 的输入规范化 + 原子持久化（`<数据目录>/session-system-prompts.json`） | `src/session-system-prompt.ts`（存储/输入部分）、`src/sessions.ts` 的 `resolveSessionSystemPromptInput` |
| `routes/system-prompt.mjs` | `GET/PUT /sessions/:id/system-prompt` + `POST/GET/DELETE /sessions` 的接线助手 | `src/sessions.ts` 的 systemPrompt 分支 |
| `routes/model-config.mjs` | `/model-config/*` 管理员面 9 条路由 | `src/model-config.ts`、`model-config-native.ts`、`model-config-node.ts` |
| `relay-keys.mjs` | oneNat Relay 的 `keys` 适配器（设备令牌静态加密 + 托管 API Key），架在各插件自家的 `ApiKeyStore` 上 | `src/onenat-relay.ts` 的 `managedKey()` / `storeDeviceToken()` |
| `routes/openapi.mjs` | 共享路由的 OpenAPI 声明：`modelConfigPaths()`（9 条）、`sessionSystemPromptPaths()`（2 条）——与路由代码同源，宿主 spec 构造器展开进 `paths` | `src/openapi.ts` 对应段落的 CLI 型降级形状 |
| `VERSION.mjs` | 来源与版本 | — |

## 用法（插件侧接线）

```js
import { sendJson } from '../http.mjs'
import { createSystemPromptService } from '../shared/routes/system-prompt.mjs'
import { createModelConfigService } from '../shared/routes/model-config.mjs'

// 会话级 systemPrompt
const systemPrompt = createSystemPromptService({
  dataDir,                                   // 或注入 store
  maxChars: cfg.maxSystemPromptLength,
  sendJson,
  onApply: (sessionId, text) => engine.applySystemPrompt(sessionId, text),  // 宿主原生生效（可选）
  log,
})
await systemPrompt.store.ensureReady()
systemPrompt.store.markSupported(engine.supportsSystemPrompt)   // 宿主能力位
systemPrompt.registerRoutes(router)
// POST /sessions：
//   const parsed = systemPrompt.parseCreateInput(body)
//   if ('error' in parsed) return sendJson(res, 400, { ok: false, error: parsed.error, code: parsed.code })
//   …建会话后…
//   const { systemPrompt: sp, systemPromptApplied } = await systemPrompt.applyOnCreate(sessionId, parsed)
//   → 201 data 里带上 systemPrompt: sp, systemPromptApplied
// GET /sessions/:id → data.systemPrompt = await systemPrompt.status(id)
// DELETE /sessions/:id → await systemPrompt.purge(id)

// 管理员面模型配置
const modelConfig = createModelConfigService({
  runtime: 'codex',                          // 'zcode' | 'claude-code' | 'codex'
  rejectAdmin: (req, res) => rejectAdmin(req, res, keyStore, guardOpts),
  inspect: () => ({ nodeDefault, models }),  // 宿主投影后的目录快照
  sendJson,
  log,
})
modelConfig.registerRoutes(router)

// OpenAPI：共享路由的声明不手写，与上面的路由代码同源（契约 3.5）
import { modelConfigPaths, sessionSystemPromptPaths } from '../shared/routes/openapi.mjs'
// 在 buildOpenApiSpec() 的 paths 字面量末尾：
//   ...modelConfigPaths({ ok, err, body, obj, security: bearer }),
//   ...sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam }),
```

### `inspect()` 返回的快照

```js
{
  nodeDefault: { provider, model, reasoningEffort? } | undefined,
  models: [{ provider, id, name?, isDefault?, routeOnly? }],
  routableProviders?: string[],   // 仅路由的 provider（没有模型目录但可直接路由）
  failures?: unknown[],           // 目录读取失败（非空 → 503 MODEL_CATALOG_UNAVAILABLE，绝不回显内容）
}
```
所有字段都要是有界原始文本；任何不合法都按 dsh 的语义降级为 `501 NOT_SUPPORTED` / `503`，且**绝不把上游异常（可能夹带 token）序列化出去**。

## 测试

```bash
npm test          # node --test（自动发现 test/*.test.mjs，31 个用例，离线）
```
