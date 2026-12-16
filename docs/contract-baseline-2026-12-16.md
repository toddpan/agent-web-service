# 接口契约一致性基线报告（2026-12-16）

> 运行器：`packages/web-service-contract@0.1.0`（快照于两插件 `test/contract/`）
> 命令：`node test/contract/run.mjs --target .`（每插件各跑一遍；`npm test` = `node --test` 走
> `test/contract/vendor/run.test.mjs`，结果一致）
> 夹具：各插件 `test/harness.mjs` + `test/fake-engine.mjs` + `test/fake-onenat.mjs`
> （随机端口、临时数据目录、FakeEngine/FakeOnenatRelay，全程不触真实 ZCode/Claude CLI 与真实 oneNat）
>
> 本报告的失败清单即后续「同步实现」智能体的**待办清单**。本轮只交付了程序化入口与
> 测试夹具，**未做任何功能同步**，下列缺口全部原样保留。
>
> **后续（同日）**：两个插件的缺口已全部清零（zcode-web-service 0.4.0、claude-code-web-service 0.3.0 均 113/113）。
> 契约包升到 v0.1.1：`openapi` suite 新增第 6 项「家族路由声明的响应码集合与契约表逐条相等」
> （权威表 `contract/openapi-responses.json`，98 条操作 + 6 条宿主专属）。下文是 v0.1.0 时的基线快照，保留备查。

## 检查项规模

共 14 个 suite、**112 项检查**：

| suite | 项数 | suite | 项数 |
| --- | --- | --- | --- |
| routes（表级比对 + docs 探测） | 6 | models（含 teamModeSupported） | 8 |
| envelope（信封/鉴权/413/CORS） | 7 | model-config（3.4 全部 9 路由） | 4 |
| system（3.6 字段 + capabilities） | 4 | files-fs-skills-plugins | 12 |
| sessions（含 teamMode 3.2） | 14 | keys（CRUD/rotate/reveal/revoke/auth/service/port） | 13 |
| system-prompt（3.1 全语义） | 11 | questions（3.3） | 5 |
| collaboration（goal/plan/compact） | 8 | onenat（3.7 全部 11 路由 + local-token） | 8 |
| streaming（prompt/prompt-stream/events/chat-completions） | 7 | openapi（声明集合 + fs 参数逐项） | 5 |

## 基线结果总览

| 插件 | pass | fail | 说明 |
| --- | --- | --- | --- |
| zcode-web-service 0.3.1 | **75** | **37** | 失败项全部为真实契约缺口（见下） |
| claude-code-web-service 0.2.1 | **73** | **39** | 同上，另多 2 项 goal 降级形状不合规 |

有失败是本轮的预期结果（基线 = 同步前的真实状态）；运行器退出码 1。两个仓库
`npm test`（`node --test` 自动发现）分别跑完：131 tests / 94 pass / 37 fail（zcode）、
131 tests / 92 pass / 39 fail（claude），与 run.mjs 一一对应，无挂起、无崩溃。

## 主动放宽/接受的差异（不算失败，已内建于检查项）

以下差异经核实为**宿主本质差异或契约允许的既有差异**，检查项直接接受，同步实现时无需处理：

1. **404 文案后缀**：兄弟插件是 `Endpoint not found: <url>`（dsh 无后缀）。检查只断言
   `^Endpoint not found` 前缀 + `code: 'NOT_FOUND'`。
2. **管理面回环免令牌**：兄弟插件策略为回环免 X-Admin-Token（dsh 需令牌）。契约第 1 节明确
   允许沿用自家策略，keys/onenat 的管理面检查按回环免令牌设计。
3. **附加字段与附加路由**：`/healthz`、`GET /questions`、`/sessions/:id/app-registration*`、
   `POST /sessions/:id/files/resumable`、`/system/status` 的 zcodeVersion/engineRunning 等附加字段——
   检查只要求 dsh 字段同名同类型出现，附加内容不判失败（routes suite 另有一条用例断言
   附加路由不得被误删）。
4. **`/api-keys/service/start|stop` 的 501 降级**：两插件服务由 launchd 托管，进程内无法
   「停止后仍可达」，API 层拒绝是本质约束。检查接受 200 或 501 +
   `NOT_SUPPORTED|SERVICE_PROCESS_MANAGED`。
5. **413 可观测性**：读体超限时 dsh 基线本身 `req.destroy()`，413 响应未必能送达客户端；
   检查接受 413 响应**或**连接被重置（ECONNRESET/UND_ERR），两者都证明服务端拒收大体。
6. **`PUT /models/default` 的 provider 回显**：单 provider 宿主（Claude 恒 anthropic）不回显
   传入 provider 属宿主本质差异；检查只要求 `data.model` 回显 + `data.provider` 为 string。
   注意 **zcode 现状是 501**（全局默认由桌面端托管），落在检查的 501 降级分支里——如
   同步时改成写 `cfg.defaultModel`（claude 的做法）即可 200 通过。
7. **goal 停滞/已运行的 409 COMPACTION_BUSY**：compact 已在运行中时 409 + 该 code 与
   dsh 同语义，接受。
8. **未覆盖 500 INTERNAL_ERROR 注入**：两插件均无确定性的「未捕获异常」注入点，不做
   人为破坏性探测（500 信封形状与 401/400 同源，风险极低）。

## 真实缺口（同步实现智能体的待办）

失败项按 suite 全量列出如下（名称 + 失败消息逐字保留）。共同根因先行归纳：

- **A. system-prompt（3.1）整块缺失**：`GET/PUT /sessions/:id/system-prompt` 路由不存在、
  POST/GET/DELETE /sessions 的 `systemPrompt`/`systemPromptApplied` 接线缺失。
  → 用 `packages/web-service-shared` 的 `system-prompt-store.mjs` + `routes/system-prompt.mjs`
  vendoring 后接线即可（PUT 成功形状 `{...,applied:true,cleared}`；POST /sessions 在
  supported=false 时 `applied:false` + reason）。
- **B. model-config（3.4）整块缺失**：9 条路由全部 404。→ 用共享模块
  `routes/model-config.mjs`（inspect 面按宿主真实模型目录投影；native 面 501；node 面 503）。
- **C. onenat-relay（3.7）整块缺失**：11 条路由全部 404。→ Wave 2 的 `packages/onenat-relay`
  共享模块 + `harness` 已预留的 `deps.onenatRelay` 接缝。
- **D. OpenAPI 声明缺口**：system-prompt 2 条、model-config 9 条、onenat 11 条、
  `GET /plugins`（仅 zcode）、fs 五端点参数声明为空（两插件都只写了 summary 没写 parameters）。
- **E. teamMode（3.2）缺失**：`POST/PUT /sessions` 的 `data.teamMode`、`GET /sessions/:id`
  恒出现的 `teamMode`、`GET /models` 的 `teamModeSupported`。CLI 宿主无 agentTeams，
  按契约 `{supported:false, applied:false, reason:'host-not-supported'}` 回。
- **F. questions（3.3）**：`data.source:'rest-bridge'` 字段；`data.answered` 应为答复条数
  （number），两插件现在透传引擎的对象形状。
- **G. /system/status**：`workspacesCount`（number）与 `providers`（array）恒缺
  （现为 undefined，JSON 序列化后字段消失）；`capabilities` 家族扩展位缺失。
- **H. 杂项**：`PUT /api-keys/port` 路由缺失（两插件都只有 GET 兼容路由，dsh 还有 PUT）；
  claude 的 goal 降级用 400 GOAL_UNSUPPORTED，契约只认可 501 或 2xx+`supported:false`。

### zcode-web-service 0.3.1（改动后，未做功能同步）：pass=75 fail=37

#### suite `keys`（1 失败）

- `port 兼容路由：GET ≡ service；PUT 非法 fixedPort 400；PUT 空 body 400`
  - fixedPort 越界应 400：actual=404 expected=400

#### suite `model-config`（4 失败）

- `GET /model-config/inspect（自身 runtime）→ 200 完整巡检形状（3.4）`
  - 期望 200 巡检形状（宿主实现自身 runtime 巡检），实际 404（"NOT_FOUND"）：actual=404 expected=200
- `GET /model-config/inspect?runtime=<与自身不符> → 501 NOT_SUPPORTED + 精确文案`
  - 应 501：actual=404 expected=501
- `native 面：native/inspect + preview/apply/rollback 恒 501 NOT_SUPPORTED（共享模块形状）`
  - GET /model-config/native/inspect：路由缺失（Endpoint not found）。期望 501 {code:'NOT_SUPPORTED', error:'Native model configuration request was refused'}（共享模块参考形状）
- `node 面：node/inspect + node/preview|apply|rollback 恒 503 MODEL_NODE_NOT_INSTALLED`
  - GET /model-config/node/inspect：路由缺失（Endpoint not found）。期望 503 {code:'MODEL_NODE_NOT_INSTALLED', error:'This node has no model node bridge; install the node agent skill first'}（dsh 未装节点代理形状）

#### suite `models`（1 失败）

- `GET /models → models 数组形状 + teamModeSupported（3.2）`
  - data.teamModeSupported 应为 boolean（3.2，dsh 0.8.0 字段）：期望 boolean，实际 undefined（undefined）

#### suite `onenat`（8 失败）

- `GET /onenat-relay → OnenatRelayStatus（未绑定态）`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/device/start → Omit<PendingDeviceAuth, deviceCode>（不含 deviceCode）`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/start|stop|unbind → 200 OnenatRelayStatus`
  - POST /onenat-relay/start 应 200：actual=404 expected=200
- `GET /onenat-relay/client/update → {installed, current, latest, updateAvailable}`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/client/install|upgrade → 200`
  - install 应 200：actual=404 expected=200
- `GET /onenat-relay/client/logs → {lines: string[]}`
  - 应 200：actual=404 expected=200
- `GET /onenat-relay/local-token（回环同源）→ 200 {token} + 安全响应头`
  - 本机回环同源应 200：actual=404 expected=200
- `GET /onenat-relay/local-token 带 X-Forwarded-For → 403（防代理伪造本机）`
  - 带 X-Forwarded-For 应 403：actual=404 expected=403

#### suite `openapi`（3 失败）

- `声明集合 ⊇ dsh 0.10.4 全部操作（逐条列出缺口）`
  - OpenAPI 缺失 12 条 dsh 已声明操作：
  >   GET /model-config/inspect
  >   GET /model-config/native/inspect
  >   GET /model-config/node/inspect
  >   GET /plugins
  >   GET /sessions/{id}/system-prompt
  >   POST /model-config/apply
  >   POST /model-config/node/apply
  >   POST /model-config/node/preview
  >   POST /model-config/node/rollback
  >   POST /model-config/preview
  >   POST /model-config/rollback
  >   PUT /sessions/{id}/system-prompt
- `声明 /onenat-relay/* 全部 11 条操作`
  - OpenAPI 缺失 11 条 /onenat-relay 操作：
  >   GET /onenat-relay
  >   POST /onenat-relay/device/start
  >   POST /onenat-relay/device/cancel
  >   POST /onenat-relay/start
  >   POST /onenat-relay/stop
  >   POST /onenat-relay/unbind
  >   GET /onenat-relay/client/update
  >   POST /onenat-relay/client/install
  >   POST /onenat-relay/client/upgrade
  >   GET /onenat-relay/client/logs
  >   GET /onenat-relay/local-token
- `fs 五端点参数声明与 dsh 逐项一致（list/download/mkdir/remove/upload）`
  - fs 声明与 dsh 不一致 4 处：
  >   GET /fs/list 参数：dsh=["query:all","query:files","query:path"] 实际=[]
  >   GET /fs/download 参数：dsh=["query:inline","query:path!"] 实际=[]
  >   DELETE /fs/remove 参数：dsh=["query:path!"] 实际=[]
  >   POST /fs/upload 参数：dsh=["query:filename","query:path!"] 实际=[]

#### suite `questions`（2 失败）

- `GET /sessions/:id/questions → source:'rest-bridge' + count + batches（3.3）`
  - data.source 应恒为 'rest-bridge'（3.3）：actual=undefined expected="rest-bridge"
- `挂起批次出现 → batches[{batchId, at, questions}]；答复后消失`
  - data.answered 应为答复条数：actual={"action":"accept","content":{"answers":[{"id":"q1","selected":["a"]}]}} expected=1

#### suite `routes`（2 失败）

- `core 路由逐条存在（表级比对）`
  - 缺失 13 条 core 路由：
  >   GET /model-config/inspect
  >   PUT /api-keys/port
  >   GET /onenat-relay
  >   POST /onenat-relay/device/start
  >   POST /onenat-relay/device/cancel
  >   POST /onenat-relay/start
  >   POST /onenat-relay/stop
  >   POST /onenat-relay/unbind
  >   GET /onenat-relay/client/update
  >   POST /onenat-relay/client/install
  >   POST /onenat-relay/client/upgrade
  >   GET /onenat-relay/client/logs
  >   GET /onenat-relay/local-token
- `degraded 路由逐条存在（表级比对）`
  - 缺失 10 条 degraded 路由（宿主不支持也必须存在并回文档化不支持形状）：
  >   GET /sessions/:id/system-prompt
  >   PUT /sessions/:id/system-prompt
  >   GET /model-config/native/inspect
  >   POST /model-config/preview
  >   POST /model-config/apply
  >   POST /model-config/rollback
  >   GET /model-config/node/inspect
  >   POST /model-config/node/preview
  >   POST /model-config/node/apply
  >   POST /model-config/node/rollback

#### suite `sessions`（3 失败）

- `GET /sessions/:id 详情形状 + teamMode 恒出现（3.2）+ systemPrompt 元数据（3.1）`
  - data.teamMode 应恒出现（3.2）：期望 object，实际 undefined（undefined）
- `PUT /sessions/:id teamMode:true → data.teamMode {supported, applied}(3.2)`
  - data.teamMode 应为 object（3.2）：期望 object，实际 undefined（undefined）
- `POST /sessions teamMode:true → 201 data.teamMode {supported, enabled?}（3.2）`
  - 入参提供 teamMode 时 201 data.teamMode 应出现（3.2）：期望 object，实际 undefined（undefined）

#### suite `system-prompt`（11 失败）

- `PUT 未提供 → 400 SYSTEM_PROMPT_REQUIRED（防误清空）`
  - 应 400：actual=404 expected=400
- `PUT 非字符串 → 400 SYSTEM_PROMPT_INVALID`
  - 应 400：actual=404 expected=400
- `PUT 两个别名冲突 → 400 SYSTEM_PROMPT_CONFLICT`
  - 应 400：actual=404 expected=400
- `PUT 超长 → 400 SYSTEM_PROMPT_TOO_LONG（默认上限 65536）`
  - 应 400：actual=404 expected=400
- `PUT 有效文本 → 200 {...status, applied:true, cleared:false}`
  - 应 200：actual=404 expected=200
- `GET 全文读回 → 200 {systemPrompt: string|null, ...status}`
  - 应 200：actual=404 expected=200
- `PUT '' 清空 → 200 cleared:true；GET 回 systemPrompt null`
  - PUT '' 应 200：actual=404 expected=200
- `POST /sessions 带 systemPrompt → 201 data.systemPrompt/systemPromptApplied（3.1）`
  - data.systemPrompt 应出现（3.1）：期望 object，实际 undefined（undefined）
- `POST /sessions 别名冲突 → 400 SYSTEM_PROMPT_CONFLICT 且不产生孤儿会话`
  - 应 400：actual=201 expected=400
- `POST /sessions systemPrompt:'' 等价未提供 → 201 且不设置`
  - data.systemPrompt 应出现：期望 object，实际 undefined（undefined）
- `DELETE 会话连带清理追加段（幂等）`
  - 清理查询应 200（存储层读回，与 dsh 同语义）：actual=404 expected=200

#### suite `system`（2 失败）

- `/system/status：dsh 字段同名同类型逐项出现（3.6）`
  - 字段缺口/类型不符 2 处：
  >   workspacesCount: 期望 number，实际 undefined（undefined）
  >   providers: 期望 array，实际 undefined（undefined）
- `/system/status：capabilities 家族扩展位（3.6）`
  - data.capabilities 应为 object：期望 object，实际 undefined（undefined）
### claude-code-web-service 0.2.1（改动后，未做功能同步）：pass=73 fail=39

#### suite `collaboration`（2 失败）

- `POST goal objective → 201 goal 形状或文档化降级`
  - POST goal：期望 200(goal/supported:false) 或 501 降级，实际 400（"GOAL_UNSUPPORTED"）；契约不允许 400/404 降级
- `PUT goal action=pause → 200 goal 形状或文档化降级`
  - PUT goal pause：期望 200(goal/supported:false) 或 501 降级，实际 400（"GOAL_UNSUPPORTED"）；契约不允许 400/404 降级

#### suite `keys`（1 失败）

- `port 兼容路由：GET ≡ service；PUT 非法 fixedPort 400；PUT 空 body 400`
  - fixedPort 越界应 400：actual=404 expected=400

#### suite `model-config`（4 失败）

- `GET /model-config/inspect（自身 runtime）→ 200 完整巡检形状（3.4）`
  - 期望 200 巡检形状（宿主实现自身 runtime 巡检），实际 404（"NOT_FOUND"）：actual=404 expected=200
- `GET /model-config/inspect?runtime=<与自身不符> → 501 NOT_SUPPORTED + 精确文案`
  - 应 501：actual=404 expected=501
- `native 面：native/inspect + preview/apply/rollback 恒 501 NOT_SUPPORTED（共享模块形状）`
  - GET /model-config/native/inspect：路由缺失（Endpoint not found）。期望 501 {code:'NOT_SUPPORTED', error:'Native model configuration request was refused'}（共享模块参考形状）
- `node 面：node/inspect + node/preview|apply|rollback 恒 503 MODEL_NODE_NOT_INSTALLED`
  - GET /model-config/node/inspect：路由缺失（Endpoint not found）。期望 503 {code:'MODEL_NODE_NOT_INSTALLED', error:'This node has no model node bridge; install the node agent skill first'}（dsh 未装节点代理形状）

#### suite `models`（1 失败）

- `GET /models → models 数组形状 + teamModeSupported（3.2）`
  - data.teamModeSupported 应为 boolean（3.2，dsh 0.8.0 字段）：期望 boolean，实际 undefined（undefined）

#### suite `onenat`（8 失败）

- `GET /onenat-relay → OnenatRelayStatus（未绑定态）`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/device/start → Omit<PendingDeviceAuth, deviceCode>（不含 deviceCode）`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/start|stop|unbind → 200 OnenatRelayStatus`
  - POST /onenat-relay/start 应 200：actual=404 expected=200
- `GET /onenat-relay/client/update → {installed, current, latest, updateAvailable}`
  - 应 200：actual=404 expected=200
- `POST /onenat-relay/client/install|upgrade → 200`
  - install 应 200：actual=404 expected=200
- `GET /onenat-relay/client/logs → {lines: string[]}`
  - 应 200：actual=404 expected=200
- `GET /onenat-relay/local-token（回环同源）→ 200 {token} + 安全响应头`
  - 本机回环同源应 200：actual=404 expected=200
- `GET /onenat-relay/local-token 带 X-Forwarded-For → 403（防代理伪造本机）`
  - 带 X-Forwarded-For 应 403：actual=404 expected=403

#### suite `openapi`（3 失败）

- `声明集合 ⊇ dsh 0.10.4 全部操作（逐条列出缺口）`
  - OpenAPI 缺失 11 条 dsh 已声明操作：
  >   GET /model-config/inspect
  >   GET /model-config/native/inspect
  >   GET /model-config/node/inspect
  >   GET /sessions/{id}/system-prompt
  >   POST /model-config/apply
  >   POST /model-config/node/apply
  >   POST /model-config/node/preview
  >   POST /model-config/node/rollback
  >   POST /model-config/preview
  >   POST /model-config/rollback
  >   PUT /sessions/{id}/system-prompt
- `声明 /onenat-relay/* 全部 11 条操作`
  - OpenAPI 缺失 11 条 /onenat-relay 操作：
  >   GET /onenat-relay
  >   POST /onenat-relay/device/start
  >   POST /onenat-relay/device/cancel
  >   POST /onenat-relay/start
  >   POST /onenat-relay/stop
  >   POST /onenat-relay/unbind
  >   GET /onenat-relay/client/update
  >   POST /onenat-relay/client/install
  >   POST /onenat-relay/client/upgrade
  >   GET /onenat-relay/client/logs
  >   GET /onenat-relay/local-token
- `fs 五端点参数声明与 dsh 逐项一致（list/download/mkdir/remove/upload）`
  - fs 声明与 dsh 不一致 4 处：
  >   GET /fs/list 参数：dsh=["query:all","query:files","query:path"] 实际=[]
  >   GET /fs/download 参数：dsh=["query:inline","query:path!"] 实际=[]
  >   DELETE /fs/remove 参数：dsh=["query:path!"] 实际=[]
  >   POST /fs/upload 参数：dsh=["query:filename","query:path!"] 实际=[]

#### suite `questions`（2 失败）

- `GET /sessions/:id/questions → source:'rest-bridge' + count + batches（3.3）`
  - data.source 应恒为 'rest-bridge'（3.3）：actual=undefined expected="rest-bridge"
- `挂起批次出现 → batches[{batchId, at, questions}]；答复后消失`
  - data.answered 应为答复条数：actual={"action":"accept","answers":[{"id":"q1","selected":["a"]}]} expected=1

#### suite `routes`（2 失败）

- `core 路由逐条存在（表级比对）`
  - 缺失 13 条 core 路由：
  >   GET /model-config/inspect
  >   PUT /api-keys/port
  >   GET /onenat-relay
  >   POST /onenat-relay/device/start
  >   POST /onenat-relay/device/cancel
  >   POST /onenat-relay/start
  >   POST /onenat-relay/stop
  >   POST /onenat-relay/unbind
  >   GET /onenat-relay/client/update
  >   POST /onenat-relay/client/install
  >   POST /onenat-relay/client/upgrade
  >   GET /onenat-relay/client/logs
  >   GET /onenat-relay/local-token
- `degraded 路由逐条存在（表级比对）`
  - 缺失 10 条 degraded 路由（宿主不支持也必须存在并回文档化不支持形状）：
  >   GET /sessions/:id/system-prompt
  >   PUT /sessions/:id/system-prompt
  >   GET /model-config/native/inspect
  >   POST /model-config/preview
  >   POST /model-config/apply
  >   POST /model-config/rollback
  >   GET /model-config/node/inspect
  >   POST /model-config/node/preview
  >   POST /model-config/node/apply
  >   POST /model-config/node/rollback

#### suite `sessions`（3 失败）

- `GET /sessions/:id 详情形状 + teamMode 恒出现（3.2）+ systemPrompt 元数据（3.1）`
  - data.teamMode 应恒出现（3.2）：期望 object，实际 undefined（undefined）
- `PUT /sessions/:id teamMode:true → data.teamMode {supported, applied}(3.2)`
  - data.teamMode 应为 object（3.2）：期望 object，实际 undefined（undefined）
- `POST /sessions teamMode:true → 201 data.teamMode {supported, enabled?}（3.2）`
  - 入参提供 teamMode 时 201 data.teamMode 应出现（3.2）：期望 object，实际 undefined（undefined）

#### suite `system-prompt`（11 失败）

- `PUT 未提供 → 400 SYSTEM_PROMPT_REQUIRED（防误清空）`
  - 应 400：actual=404 expected=400
- `PUT 非字符串 → 400 SYSTEM_PROMPT_INVALID`
  - 应 400：actual=404 expected=400
- `PUT 两个别名冲突 → 400 SYSTEM_PROMPT_CONFLICT`
  - 应 400：actual=404 expected=400
- `PUT 超长 → 400 SYSTEM_PROMPT_TOO_LONG（默认上限 65536）`
  - 应 400：actual=404 expected=400
- `PUT 有效文本 → 200 {...status, applied:true, cleared:false}`
  - 应 200：actual=404 expected=200
- `GET 全文读回 → 200 {systemPrompt: string|null, ...status}`
  - 应 200：actual=404 expected=200
- `PUT '' 清空 → 200 cleared:true；GET 回 systemPrompt null`
  - PUT '' 应 200：actual=404 expected=200
- `POST /sessions 带 systemPrompt → 201 data.systemPrompt/systemPromptApplied（3.1）`
  - data.systemPrompt 应出现（3.1）：期望 object，实际 undefined（undefined）
- `POST /sessions 别名冲突 → 400 SYSTEM_PROMPT_CONFLICT 且不产生孤儿会话`
  - 应 400：actual=201 expected=400
- `POST /sessions systemPrompt:'' 等价未提供 → 201 且不设置`
  - data.systemPrompt 应出现：期望 object，实际 undefined（undefined）
- `DELETE 会话连带清理追加段（幂等）`
  - 清理查询应 200（存储层读回，与 dsh 同语义）：actual=404 expected=200

#### suite `system`（2 失败）

- `/system/status：dsh 字段同名同类型逐项出现（3.6）`
  - 字段缺口/类型不符 2 处：
  >   workspacesCount: 期望 number，实际 undefined（undefined）
  >   providers: 期望 array，实际 undefined（undefined）
- `/system/status：capabilities 家族扩展位（3.6）`
  - data.capabilities 应为 object：期望 object，实际 undefined（undefined）

## 给「同步实现」智能体的注意事项

### harness / FakeEngine 用法

```js
import { startHarness } from './test/harness.mjs'
const h = await startHarness()                  // 随机端口 + 临时 dataDir + FakeEngine + FakeOnenatRelay
const created = await h.call('POST', '/sessions', { body: { cwd: h.dataDir } })
const sid = created.json.data.sessionId         // 形如 sess_fake_<n>
const events = await h.sse(`/sessions/${sid}/prompt-stream`, {
  method: 'POST', body: { prompt: 'hi' },
  until: (ev) => ev.event === 'done',           // 立即收集直至 done/关流/超时(默认 10s)
})
h.engine.pushEvent(sid, 'model.streaming', { kind: 'text_delta', delta: 'x' })  // 注入事件
h.engine.fake.questions.set(sid, [{ batchId: 'b1', at: Date.now(), questions: [...] }]) // 挂起问答
h.engine.fake.calls                             // 方法调用记录，可断言引擎调用面
await h.close()
```

### FakeEngine 扩展点

- 方法面 = 该插件 `server/routes/*.mjs` 的 `engine.xxx(` 调用全集（已逐一核对）；新增路由用到
  新引擎方法时，**两侧 FakeEngine 同步补**（zcode：`/Users/tsbj/feyanggit/DHS-test/plugins/zcode-web-service/test/fake-engine.mjs`；
  claude：`/Users/tsbj/feyanggit/claude-code-web-service/test/fake-engine.mjs`）。
- `fake.queuePrompt(sessionId, events)` 可自定义下一轮 sendActive 的事件序列；事件词表为
  `turn.started` / `model.streaming(kind: text_delta|tool_call)` / `tool.updated(kind:result)` /
  `turn.completed(带 usage)`（与真实引擎一致）。
- 错误语义对齐宿主：zcode FakeEngine 抛 `message 含 'not active'` 的 Error（路由据此回
  404/409）；claude FakeEngine 抛 `code:'NOT_FOUND'|'INVALID_PARAMS'` 的 FakeEngineError。
- harness 默认把数据面鉴权**关掉**（临时 dataDir 里预置 `api-keys.json {authEnabled:false}`）、
  `maxUploadBytes=64KB`（供 413 用例）、技能根指向 `<dataDir>/skills`（供 skills CRUD，
  两插件用 `root=custom`）。

### 运行与回归

- 同步实现完成后应做到 `node test/contract/run.mjs --target .` 全绿（退出码 0）。
- 契约包快照不要手改：`node agent-web-service/scripts/sync-contract.mjs <插件目录>` 重新生成。
- `npm test`（node --test）与 run.mjs 结果一一对应；契约内检查项自包含，无跨检查状态依赖。
- 注意 `node --test` 会把 `test/` 目录下**所有** .mjs 当测试文件执行（Node 26），
  所以 run.mjs 在被测试运行器加载时会静默退出（NODE_TEST_CONTEXT 探测），勿移除该逻辑。
