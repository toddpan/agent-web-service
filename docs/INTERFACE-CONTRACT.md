# `*-web-service` 家族接口契约（v1）

> 基准（canonical）：`dsh-web-service@0.10.4`（源码 `/Users/tsbj/feyanggit/DHS-test/dsh-web-service/src/*.ts`，编译产物 `lib/*.js`）。
> 对齐目标：`zcode-web-service`、`claude-code-web-service`、`codex-web-service`、`pi-web-service`、`opencode-web-service`。
> 规则：**给 dsh-web-service 写的客户端，换 baseUrl 即可用在任一兄弟插件上。**

「接口一致」的可验证定义（由 `packages/web-service-contract` 一致性套件强制）：

1. **路由齐全**：dsh 的每一条路由（方法 + 路径）在兄弟插件上都存在；宿主做不了的能力必须返回文档化的「不支持」形状，**绝不能 404 `Endpoint not found`**。
2. **信封一致**：成功 `{ ok: true, data, timestamp }`，失败 `{ ok: false, error, code?, timestamp }`。
3. **形状一致**：本文第 3 节列出的字段名、类型、HTTP 状态码、错误码逐项相同。
4. **OpenAPI 声明**：兄弟插件的 `GET /openapi.json` 声明的操作集合 ⊇ dsh 0.10.4 声明的 61 个操作（允许有自家附加路由）。

兄弟插件自有的附加路由（dsh 没有）允许保留：`GET /healthz`、`GET /questions`、`/sessions/:id/app-registration`、`POST /sessions/:id/files/resumable`、`GET /settings/api-keys` 等。

---

## 1. 响应信封与鉴权

| 场景 | 状态码 | 形状 |
| --- | --- | --- |
| 成功 | 2xx | `{ ok: true, data: <any>, timestamp: <ms> }` |
| 失败 | 4xx/5xx | `{ ok: false, error: <string>, code?: <string>, timestamp: <ms> }` |
| 未知路由 | 404 | `{ ok: false, error: 'Endpoint not found…', code: 'NOT_FOUND' }` |
| 数据面鉴权失败 | 401 | `{ ok: false, error: 'Unauthorized: Invalid or missing API key', code: 'UNAUTHORIZED' }` |
| 管理面非回环且未放开 | 403 | `code: 'FORBIDDEN_REMOTE'` |
| 管理面跨源 | 403 | `code: 'FORBIDDEN_ORIGIN'` |
| 远程管理令牌错误 | 401 | `code: 'ADMIN_UNAUTHORIZED'` |
| 体积超限 | 413 | `code: 'PAYLOAD_TOO_LARGE'` |
| JSON 解析失败 | 400 | `code: 'BAD_REQUEST'` |
| 未捕获异常 | 500 | `code: 'INTERNAL_ERROR'` |

- 数据面鉴权：`Authorization: Bearer <key>` 或 `X-API-Key`。
- 恒公开：`/docs`、`/openapi.json`（兄弟插件另有 `/healthz`、`/system/updates`）。
- 管理面（`/api-keys*`、`/model-config/*`、`/onenat-relay/*`）：兄弟插件沿用自家既有策略——回环免令牌、跨源拒绝、`adminRemoteAccess:true` 放开远程后需 `X-Admin-Token`、失败限流。**同一插件内所有管理面路由必须走同一个 `rejectAdmin`**。
- SSE：`Content-Type: text/event-stream`，帧格式 `event: <name>\ndata: <json>\n\n`，注释帧心跳 `: ping\n\n`。

---

## 2. 基准路由表（dsh-web-service 0.10.4）

分类：`core` = 必须同语义实现；`degraded` = 路由必须存在，宿主不支持时返回第 3 节规定的不支持形状。
（契约包内的 `contract/routes.json` 是机器可读的权威版本，由一致性套件 `routes` 用例逐条探测。）

### system / docs
| 方法 路径 | 分类 | 备注 |
| --- | --- | --- |
| GET /system/status | core | 见 3.6 |
| GET /system/updates | core | |
| GET /ping | core | |
| GET /openapi.json | core | 公开 |
| GET /docs · /docs/reference · /docs/assets/{file} | core | swagger-ui |

### workspaces
| GET /workspaces · POST /workspaces · GET/PUT/DELETE /workspaces/:id · GET /workspaces/:id/sessions | core |

### sessions
| 方法 路径 | 分类 | 备注 |
| --- | --- | --- |
| GET /sessions | core | `?search=&workspaceId=` |
| POST /sessions | core | 新增入参 `teamMode`、`systemPrompt`（3.2 / 3.1） |
| GET /sessions/:id | core | 新增回传 `teamMode`、`systemPrompt` |
| PUT /sessions/:id | core | 新增入参/回传 `teamMode` |
| DELETE /sessions/:id | core | 必须连带清理会话级 systemPrompt |
| GET /sessions/:id/system-prompt | degraded | 3.1 |
| PUT /sessions/:id/system-prompt | degraded | 3.1 |
| GET /sessions/:id/history | core | `?maxMessages=&beforeSeq=` |
| GET /sessions/:id/stats · /todos · /skills | core | |
| GET/PUT /sessions/:id/permission | core | |
| POST /sessions/:id/cancel · POST /sessions/:id/compact | core | |
| GET/POST/PUT /sessions/:id/goal · GET/PUT /sessions/:id/plan | degraded | 宿主无对应能力时 `501 SERVICE_UNAVAILABLE` 或 `supported:false`，不得 404 |

### streaming
| POST /sessions/:id/prompt · POST /sessions/:id/prompt-stream · GET /sessions/:id/events · POST /chat/completions | core |

### files / fs
| GET /sessions/:id/files · POST /sessions/:id/files · GET /sessions/:id/files/download | core |
| GET /sessions/:id/files/resumable/:uploadId · POST …/resumable/:uploadId/complete · DELETE …/resumable/:uploadId · PUT …/resumable/:uploadId?offset= | core |
| GET /fs/list · GET /fs/download · POST /fs/upload · POST /fs/mkdir · DELETE /fs/remove | core | 0.9.3：OpenAPI 必须声明这五个端点 |

### files / fs v2（0.11.0 契约扩展，参照实现 dsh-web-service）
| 方法 路径 | 分类 | 备注 |
| --- | --- | --- |
| POST /fs/move · POST /fs/copy · POST /fs/rename | fs-v2 | 原子移动/递归拷贝/重命名，返回最终路径（3.8） |
| GET /fs/stat | fs-v2 | size/mtime/ctime/type/symlink/sha256/etag |
| GET /fs/tree | fs-v2 | 递归列目录：depth/glob/type/since + 游标分页 |
| POST /fs/edit · POST /fs/patch | fs-v2 | search+replace / unified diff |
| POST /fs/append · POST /fs/write | fs-v2 | 追加写 / If-Match 条件写 |
| POST /fs/batch · POST /fs/archive | fs-v2 | 批量操作 / 服务端打包 zip、tar.gz |
| GET /fs/head · GET /fs/tail | fs-v2 | 二进制安全前/后 N 字节读 |
| GET /fs/download | core（扩展） | 0.11.0 起支持 ?offset=&length= 与 Range 头区间读 |

### models / settings
| GET /models | core | `teamModeSupported`（3.2） |
| GET/PUT /models/default · GET /providers · GET /presets · GET /settings · PATCH /settings/:namespace | core |

### model-config（管理员面）
| GET /model-config/inspect | core | 3.4 |
| GET /model-config/native/inspect · POST /model-config/preview · /apply · /rollback | degraded | 3.4 |
| GET /model-config/node/inspect · POST /model-config/node/preview · /apply · /rollback | degraded | 3.4 |

### plugins / skills / api-keys / questions
| GET /plugins | core | OpenAPI 必须声明 |
| GET /skills · POST /skills · GET/PUT/DELETE /skills/:name · GET /skills/:name/body · GET /skills/:name/archive | core |
| GET/POST /api-keys · PATCH/DELETE /api-keys/:id · POST /api-keys/:id/rotate · /reveal · /revoke · GET/PUT /api-keys/auth | core | `/reveal` 必须进 OpenAPI |
| GET /api-keys/service · POST /api-keys/service/start · /stop · GET /api-keys/service/free-port · GET/PUT /api-keys/port | core | |
| GET /sessions/:id/questions · POST /sessions/:id/answers | core | `source` 字段（3.3） |

### onenat-relay（管理员面，0.10.x）
| GET /onenat-relay | core | 3.7 |
| POST /onenat-relay/device/start · /device/cancel | core | |
| POST /onenat-relay/start · /stop · /unbind | core | |
| GET /onenat-relay/client/update · /client/logs | core | |
| POST /onenat-relay/client/install · /client/upgrade | core | |
| GET /onenat-relay/local-token | core | 本机回环同源临时令牌 |

---

## 3. 形状契约（逐项以 dsh 源码为准）

### 3.1 会话级 systemPrompt（dsh 0.9.0）

存储：插件数据目录下 `session-system-prompts.json`（原子写：临时文件 + rename），键为 sessionId，值 `{ text, updatedAt }`。配置项 `maxSystemPromptLength`（默认 `65536`）。

输入规范化（与 dsh `normalizeSystemPromptInput` / `resolveSessionSystemPromptInput` 完全一致）：
- `systemPrompt` 与 `appendSystemPrompt` 是等价别名；二者都提供且规范化后不同 → `400 SYSTEM_PROMPT_CONFLICT`。
- 必须 string：否则 `400 SYSTEM_PROMPT_INVALID`。
- `\r\n`/`\r` → `\n`，去首尾空白；规范化后为 `''` = 清空（合法）。
- 超长 → `400 SYSTEM_PROMPT_TOO_LONG`。

| 接口 | 行为 |
| --- | --- |
| `POST /sessions` 入参 | `systemPrompt?`/`appendSystemPrompt?`：**先校验再建会话**（无效输入 400，不产生孤儿会话）。建会话时 `''` 与未提供等价（不设置）。 |
| `POST /sessions` 201 `data` | 新增 `systemPrompt: { supported, applied, hasSystemPrompt, systemPromptLength, reason? }` 与 `systemPromptApplied: boolean`。宿主原生不支持时文本仍落盘为期望状态，`applied:false` + `reason`。 |
| `GET /sessions/:id` `data` | 新增 `systemPrompt: { supported: boolean, hasSystemPrompt: boolean, systemPromptLength: number, updatedAt?: number }`（只回元数据，不回全文）。 |
| `GET /sessions/:id/system-prompt` | `200 { ...status, systemPrompt: string \| null }`；能力不可用 `501 NOT_SUPPORTED`。 |
| `PUT /sessions/:id/system-prompt` | 入参同别名规则；**未提供 → `400 SYSTEM_PROMPT_REQUIRED`**（防误清空）；`''` = 清空。成功 `200 { ...status, applied: true, cleared: boolean }`；落盘失败 `500 PERSIST_FAILED`。下一次模型步生效，**无需重建会话**，不进入 user 消息历史。 |
| `DELETE /sessions/:id` | 尽力清理该会话的 systemPrompt（幂等）。 |

**各宿主的「原生生效」手段**（由实现方调研确定，诚实报告 `applied`）：能做到原生/每轮注入的报 `applied:true`；做不到的必须 `applied:false` 并给 `reason`，不得谎报。

### 3.2 teamMode（dsh 0.8.0）

- `POST /sessions` 入参 `teamMode?: boolean` → 201 `data.teamMode = { supported: boolean, enabled?: boolean }`（仅在入参提供时出现）。
- `PUT /sessions/:id` 入参 `teamMode?: boolean` → `200 data.teamMode = { supported, applied, enabled?, reason? }`；不支持时 `{ supported:false, applied:false, reason:'host-not-supported' }`。
- `GET /sessions/:id` → `data.teamMode = { supported: boolean, enabled?: boolean }`（**恒出现**）。
- `GET /models` → `data.teamModeSupported: boolean`。

### 3.3 questions.source（dsh 0.9.0）

`GET /sessions/:id/questions` → `data: { sessionId, source: 'rest-bridge', count: number, batches: [{ batchId, at, questions }] }`。`count > 0` 的批次均为 REST 桥持有 → `source` 恒为 `'rest-bridge'`。`POST /sessions/:id/answers` 无挂起 → `409 NO_PENDING_QUESTION`；`answers` 为空 → `400 BAD_REQUEST`；`batchId` 不存在 → `404 NOT_FOUND`；成功 `data: { sessionId, batchId, answered }`。

### 3.4 model-config（管理员面）

`GET /model-config/inspect?runtime=<own>`：
```json
{ "ok": true, "data": {
  "version": 1,
  "runtime": "zcode | claude-code | codex",
  "instanceId": "<稳定随机 id>",
  "supported": true,
  "source": "node-manager",
  "capabilities": { "inspect": true, "preview": false, "apply": false, "rollback": false,
                    "providers": false, "secrets": false, "routing": false, "conditionalWrite": "none" },
  "nodeDefault": { "provider": "...", "model": "...", "reasoningEffort": "..." },
  "models": [ { "provider": "...", "id": "...", "name": "...", "isDefault": false, "routeOnly": true? } ],
  "activation": "future-sessions"
} }
```
- `runtime` 与自身不符 → `501 NOT_SUPPORTED`，error `Model configuration inspection is not supported for this runtime or host`。
- `instanceId`：不透明的进程化身 id（模块级 `randomUUID()`，进程重启即更换；与 dsh 一致，不持久化）。
- 其余 `/model-config/native/*`、`/model-config/preview|apply|rollback`：CLI 型宿主没有原生 settings 写面，统一 `501 { ok:false, code:'NOT_SUPPORTED', error:'Native model configuration request was refused' }`（dsh 对非 dsh runtime 的拒绝形状）。
- `/model-config/node/*`：`503 { ok:false, code:'MODEL_NODE_NOT_INSTALLED', error:'This node has no model node bridge; install the node agent skill first' }`（dsh 未装节点代理时的形状）。
- 以上全部由 `web-service-shared/src/routes/model-config.mjs` 实现（见 4.5），插件只接线。

### 3.5 OpenAPI

- 兄弟插件 `buildOpenApiSpec()` 的 `paths` 必须覆盖 dsh 0.10.4 的全部 61 个操作（参考 `packages/web-service-contract/contract/openapi-dsh-0.10.4.json`；dsh 里 `paths['/model-node']` 是一个非标准的 description 键，不要求复制），并声明 `/onenat-relay/*`（11 个）与 `POST /api-keys/{id}/reveal`。
- `/fs/list`、`/fs/download`、`/fs/upload`、`/fs/mkdir`、`/fs/remove` 的参数声明必须与 dsh 逐项一致（见 dsh `scripts/test-openapi-fs.mjs` 的断言）。
- **共享路由的声明与路由代码同源**：`/model-config/*`（9 条）、`GET/PUT /sessions/{id}/system-prompt`、`/onenat-relay/*`（11 条）在 `paths` 里必须由共享模块生成，不得手写：
  - `web-service-shared/src/routes/openapi.mjs` → `modelConfigPaths({ ok, err, body, obj, security })`、`sessionSystemPromptPaths({ ok, err, body, obj, security, idParam })`
  - `onenat-relay/src/openapi.mjs` → `onenatRelayPaths({ ok, err, body, obj, security })`
  - 宿主把自己的 `ok/err/body/obj` 辅助函数与 `security` 传入，把返回值展开进 `paths`（`...modelConfigPaths({...})`）。
- **声明响应码逐条相等**：每个家族操作在 `GET /openapi.json` 里声明的响应码集合，必须与 `packages/web-service-contract/contract/openapi-responses.json` 的 `operations` 表逐条相等（路径参数归一为 `{}`，98 条操作）。确属宿主能力差异、允许各不相同的操作列在表的 `meta.hostSpecific`（`PUT /models/default`、`POST/PUT /sessions/{id}/goal`、`/sessions/{id}/app-registration` 三条），各宿主须按自己的真实行为如实声明。由契约套件 `openapi` 第 6 项强制。

### 3.6 `/system/status` 的 dsh 字段

兄弟插件保留自家附加字段，但 dsh 有的字段必须同名同类型出现：
`name`、`version`、`status`、`port`、`standalonePort`、`standaloneRunning`、`standaloneBindIp`、`standaloneError?`、`prefix`、`workspacesCount`、`providers`、`authEnabled`、`apiKeyCount`、`keysStoreDegraded`、`uptime`、`capabilities`。
- 新增 `capabilities: { sessionSystemPrompt: boolean, teamMode: boolean, onenatRelay: true, modelConfig: { inspect: true, native: false, node: false } }`（`sessionSystemPrompt` 为 dsh 0.9.0 字段；其余为家族扩展位）。

### 3.7 onenat-relay

共享模块（第 5 节）实现全部 11 条路由，响应形状与 dsh `OnenatRelay` 完全一致：

- `GET /onenat-relay` → `data: OnenatRelayStatus`：
  `{ bound, serverUrl, defaultServerUrl, owner, deviceName, autoStart, pendingAuth?: { serverUrl, userCode, verificationUri, verificationUriComplete, expiresAt, intervalSec, deviceName }, tunnel: <OnenatTunnel.status()>, error?: string, publicApiUrl?: string }`
- `POST /onenat-relay/device/start` 入参 `{ serverUrl?, name? }` → `data: Omit<PendingDeviceAuth,'deviceCode'>`（不含 `deviceCode`）。
- `POST /onenat-relay/device/cancel|start|stop|unbind` → `data: OnenatRelayStatus`。
- `GET /onenat-relay/client/update` → `data: { installed, current, latest, updateAvailable }`。
- `POST /onenat-relay/client/install` `{ force? }`、`/client/upgrade` `{ force? }` → 同 dsh。
- `GET /onenat-relay/client/logs` → `data: { lines: string[] }`。
- 失败：`{ ok:false, code: err.code || 'ONENAT_RELAY_FAILED', error }`，HTTP 状态 `err.status || 400`。
- `GET /onenat-relay/local-token`：仅本机回环同源（且无 `X-Forwarded-For`/`X-Real-IP`/`Forwarded`）可取，成功去掉 CORS 头并带 `Cross-Origin-Resource-Policy: same-origin`、`X-Content-Type-Options: nosniff`，`data: { token }`；否则 `403 { ok:false, error:'请在本机 <宿主> 界面中操作，或输入管理令牌' }`。

---

## 3.8 文件操作 v2（fs-ops，0.11.0 契约扩展）

参照实现：`dsh-web-service@0.11.x` 的 `src/fs-ops.ts`（`registerFsOpsRoutes`）。本族路由在 `contract/routes.json` 中标记为 **fs-v2** 类：兄弟插件按自身节奏对接，`routes` 套件暂不强制（fs-v2 条目不参与 core/degraded 基线比对，基准仍是 101 条）；契约套件新增 `fs-v2` 用例按**能力探测**校验——端点未实现（404 `Endpoint not found`）时跳过，一旦实现必须满足本节形状。

### 通用约定
- 所有路径参数均为**绝对路径**；相对路径 → `400 BAD_REQUEST`。
- **Idempotency-Key**：写操作（move/copy/rename/edit/patch/append/write/batch/archive）支持 `Idempotency-Key` 头幂等重试，命中缓存直接回放上次响应（附 `Idempotent-Replayed: true` 头，TTL 10 分钟）。
- **dryRun**：move/copy/rename/edit/patch/append/batch 支持 `dryRun:true`——只做校验与预览（响应带 `dryRun:true`），不落任何盘。
- **软删除（回收站）为可选加分项**，本版契约未定稿；实现方可自行扩展，不得改变上述语义。

### 端点契约
| 端点 | 请求 | 成功 `data` | 失败 |
| --- | --- | --- | --- |
| POST /fs/move | `{from,to,overwrite?,dryRun?}` | `{from,path,moved}`（to 为已存在目录时追加 from 的 basename） | 403 FORBIDDEN（根/home）；404 NOT_FOUND；409 ALREADY_EXISTS；500 MOVE_FAILED |
| POST /fs/copy | 同上 | `{from,path,size?}`（目录递归） | 同 move，500 COPY_FAILED |
| POST /fs/rename | `{path,name,dryRun?}`（name 不含分隔符） | `{from,path,renamed}` | 同上；500 RENAME_FAILED |
| GET /fs/stat | `?path` | `{path,name,type,size?,mtime,ctime,atime,isSymlink,symlinkTarget?,mode,sha256?,etag?}`（etag=`"sha256hex"`） | 404；500 STAT_FAILED |
| GET /fs/tree | `?path&depth&glob&type&since&limit&cursor` | `{path,entries:[{path,name,type,size?,mtime,depth}],total,truncated,nextCursor?,limit}`（按 path 字典序；limit 缺省 1000，上限 10000；cursor 为偏移量） | 400 DIRECTORY_UNREADABLE；500 TREE_FAILED |
| POST /fs/edit | `{path,search,replace,all?,dryRun?}`（字面量，非正则；all 缺省 true） | `{path,replacements,size}` | 409 SEARCH_NOT_FOUND / AMBIGUOUS_MATCH；415 NOT_TEXT_FILE（非 UTF-8）；500 EDIT_FAILED |
| POST /fs/patch | `{path,diff,dryRun?}`（标准 unified diff） | `{path,hunks,size}` | 400 PARSE_FAILED；415 NOT_TEXT_FILE；422 PATCH_CONTEXT_MISMATCH（原子拒绝，不落盘）；500 PATCH_FAILED |
| POST /fs/append | `{path,content,createDirs?,dryRun?}` | `{path,size,appended}` | 400（父目录不存在）；403；500 APPEND_FAILED |
| POST /fs/write | `{path,content,ifMatch?,createDirs?}` | `{path,size,sha256,etag}` | 412 PRECONDITION_FAILED（ifMatch 不匹配或目标不存在，附实际 etag）；500 WRITE_FAILED |
| POST /fs/batch | `{operations:[{op:"move"\|"copy",from,to,overwrite?}\|{op:"delete",path}\|{op:"upload",path,content?,contentBase64?,overwrite?,createDirs?}],dryRun?}`（≤100 条） | `{total,succeeded,failed,results:[{index,op,ok,path?/from?,size?,sha256?,dryRun?,error?,code?}]}`（逐条独立执行，单条失败不影响其余） | 400（空/超限）；upload 条目失败码见下方「batch upload 语义」 |
| POST /fs/archive | `{path,format:"zip"\|"tar.gz",name?}` | `{path,name,format,size,entries}`（归档写入目标父目录，跳过符号链接；配合 `GET /fs/download` 获取字节流） | 409 ALREADY_EXISTS；500 ARCHIVE_FAILED |
| GET /fs/head · /fs/tail | `?path&bytes`（缺省 8192，上限 8MiB） | 200 octet-stream + `X-Range-Start/X-Range-End/X-Total-Size` | 400（非常规文件）；404 |
| GET /fs/download（扩展） | 新增 `?offset=&length=`；支持 `Range: bytes=a-b / a- / -N` | 区间读返回 `206 + Content-Range`、`Accept-Ranges: bytes` | 416 RANGE_NOT_SATISFIABLE |

### batch upload 语义（0.11.x 追加）
`POST /fs/batch` 的 `operations` 条目支持 `{ op:"upload", path, content?, contentBase64?, overwrite?, createDirs?, dryRun? }`：
- `path` 必须为绝对路径，禁止根目录或用户主目录根（`FORBIDDEN`）；目标不能是已存在目录（`ALREADY_EXISTS`）。
- `content`（UTF-8 文本）与 `contentBase64`（合法 Base64 二进制）必须**二选一**；均缺失或同时提供 → 单条 `ok:false, code:"BAD_REQUEST"`。
- 体积保护：单条解码后 ≤ **1 MiB**，单次 batch 所有 upload 总和 ≤ **10 MiB**，超限 → 单条 `ok:false, code:"PAYLOAD_TOO_LARGE"`。
- `overwrite` 缺省 `false`：目标已存在 → `ALREADY_EXISTS`；`true` 覆盖写入。`createDirs` 缺省 `false`：父目录不存在 → `BAD_REQUEST`；`true` 递归创建父目录。
- `dryRun:true`（条目或顶层）：只做路径/参数/冲突/体积校验不落盘，返回 `{ index, op:"upload", ok:true, dryRun:true, path, size }`。
- 成功落盘返回 `{ index, op:"upload", ok:true, path, size, sha256 }`；单条失败不影响同批其余操作，支持既有 `Idempotency-Key` 缓存回放。

### 契约明示（既有端点语义澄清）
- `POST /fs/mkdir`：**不递归**——父目录必须已存在，同名条目 409 `ALREADY_EXISTS`。
- `POST /fs/upload`：**不自动创建父目录**——目标目录必须已存在，否则 400 `DIRECTORY_UNREADABLE`；同名自动追加 `-1/-2` 后缀永不覆盖。
- **非 UTF-8 编码**：`/fs/edit`、`/fs/patch` 仅接受合法 UTF-8 文本（415 `NOT_TEXT_FILE`）；二进制请用 `/fs/download` 区间读 + `/fs/upload` 整文件工作流。

### 测试
- dsh：`npm run test:fs-v2`（`scripts/test-fs-v2.mjs`，真实文件系统端到端）+ `npm run test:openapi-fs`。
- 契约套件：`suites/fs-v2.check.mjs`（能力探测，兄弟插件未实现时 skip 不算失败）。

---

## 4. 程序化入口与测试夹具约定（三个 CLI 型插件完全相同）

为了让一致性套件能在**不依赖真实 agent CLI、不占固定端口**的情况下把任一插件拉起来，每个插件提供：

### 4.1 `server/app.mjs`

```js
export const SERVICE_VERSION // 读 package.json 的 version（单一事实来源）

/**
 * 进程内构建 HTTP 应用：不监听端口、不预热真实 CLI。
 * @returns {Promise<{
 *   server: import('node:http').Server, router, engine, keyStore, ctx, cfg, prefix,
 *   listen({ port?, bind?, host? }): Promise<{ port: number }>,   // port 0 = 随机
 *   close(): Promise<void>,
 * }>}
 */
export async function createApp({
  cfg,                 // 合并后的配置对象（DEFAULT_CONFIG ⊕ 文件配置），需含 dataDir
  dataDir,             // 数据目录
  engine,              // 引擎实例（测试注入 FakeEngine；缺省由 cfg 构造真实引擎）
  keyStore,            // 可选；缺省 new ApiKeyStore(dataDir, cfg.apiKeys)
  log,                 // 可选 (level, msg, extra?) => {}
  deps,                // 可选测试接缝：{ onenatRelay, onenatFactory }
}) 
```

- `server/service.mjs` 变成薄壳：解析参数 → 读配置 → 构造真实引擎 → `createApp()` → `listen()` → 信号处理。**行为不得改变**（启动日志、SIGTERM 处理、launchd 用法全部保持）。
- 路由注册顺序、`ctx` 字段保持现状（兄弟插件现有 `registerXxxRoutes(router, engine, cfg, ctx)` 签名不变）。

### 4.2 `test/fake-engine.mjs`

`export class FakeEngine extends EventEmitter`，实现本插件路由层实际调用的全部引擎方法（方法面以 `server/routes/*.mjs` 里的调用为准），行为确定：
- `createSession({ workspacePath, mode, model, thoughtLevel, … })` → 返回与真实引擎同形的 `result`（含 `session`、`requestedMode`）；sessionId 形如 `sess_fake_<n>`。
- `listSessions()` / `readSession(id)` / `closeSession(id)` / `sessionCwd(id)` / `events(id, sinceSeq)` / `ring`（`Map`）/ `ringEventSeq` / `modeState` / `effectiveMode` / `setMode` / `setPlanMode` / `goalAction` / `compactSession` / `setModel` / `setEffort` / `renameSession` 等按需提供。
- `send(sessionId, content, extra)`：把一组确定性事件写入 `ring` 后 resolve（事件形状与真实引擎一致）；`fake.queuePrompt(sessionId, events)` 可自定义下一轮事件。
- `waitTurn(sessionId, …)`：立即 resolve。
- `listQuestions(id)` 读 `fake.questions`（`Map<sessionId, batches[]>`）；`answerQuestion(batchId, body)` 与真实引擎同形返回。
- `modelCatalog()` / 提供方列表：固定两三档模型。
- 额外暴露 `fake.calls`（记录每次方法调用）供单测断言。

### 4.3 `test/harness.mjs`

```js
export async function startHarness({ dataDir, cfg: overrides = {}, deps = {} } = {}) 
// → { base /* http://127.0.0.1:<port><prefix> */, cfg, dataDir, engine /* FakeEngine */, keyStore, app,
//     call(method, path, { body, headers, raw, signal } = {}) → { status, headers, json?, text? },
//     sse(path, { method, body, headers, onEvent }) → Promise<event[] /* 立即收集直至流关闭 */,
//     adminHeaders() /* 回环下为空对象 */, 
//     close() }
```
- 默认 `dataDir = mkdtemp(os.tmpdir()/…-)`；`cfg.port = 0`；`cfg.allowRemote = false`；真实 CLI 路径被替换成不存在的路径，确保测试不会误启真实引擎。
- `deps.onenatRelay` 缺省时注入 `FakeOnenatRelay`（实现 `status()/startDeviceAuth()/cancelDeviceAuth()/start()/stop()/unbind()/checkClientUpdate()/installClient()/upgradeClient()/clientLogs()/localSetupToken(req)/localSetupAuthorized(req)`，返回第 3.7 节形状）。

### 4.4 npm scripts（三个插件一致；`node --test` 在 Node 22+ 不接受目录参数，故用无参自动发现）

```json
"test": "node --test",
"test:contract": "node test/contract/run.mjs --target ."
```
- 测试文件一律 `*.test.mjs`；夹具（`harness.mjs` / `fake-engine.mjs` / `fake-onenat.mjs`）不得以 `.test.` 命名。
- `test/contract/` 是契约包的自包含快照（零依赖，含同一份 `run.mjs`），由合并项目的 `scripts/sync-contract.mjs` 同步，头部注释写明来源与版本。`test/` 不随 npm 包发布。

### 4.5 共享模块 vendoring：`server/shared/` 与 `server/onenat-relay/`

为避免三个插件各写一份而走样，宿主无关的同步代码只写一次，放在合并项目里，再字节相同地拷进每个插件：

| 合并项目位置 | vendoring 目标 | 内容 |
| --- | --- | --- |
| `packages/web-service-shared/src/` | `<插件>/server/shared/` | `system-prompt-store.mjs`、`routes/system-prompt.mjs`、`routes/model-config.mjs`、`routes/openapi.mjs`（共享路由的 OpenAPI 声明）、`relay-keys.mjs`、`VERSION.mjs` |
| `packages/onenat-relay/src/` | `<插件>/server/onenat-relay/` | 第 5 节的 relay / tunnel / routes / page / cli / openapi |

- 各插件**只做接线**，不得修改 vendored 文件；需要新能力就改合并项目里的源并用 `scripts/sync-shared.mjs` 重新分发。
- `createSystemPromptService({ store?, dataDir?, maxChars?, sendJson, onApply?, onDelete?, log? })` → `{ store, parseCreateInput, applyOnCreate, status, purge, registerRoutes }`
- `createModelConfigService({ runtime, rejectAdmin, inspect, sendJson, log? })` → `{ registerRoutes, runtime }`；`runtime` 取 `'zcode' | 'claude-code' | 'codex'`。
- `createRelayKeyProvider({ store, dataDir, keyNote?, log? })` → 第 5.1 节的 keys 适配器（`ensureReady/sealSecret/openSecret/ensureManagedApiKey/revokeManagedKey`），架在各插件同形的 `ApiKeyStore` 上。
- 共享路由的 OpenAPI 声明：`modelConfigPaths` / `sessionSystemPromptPaths`（`routes/openapi.mjs`）与 `onenatRelayPaths`（`onenat-relay/openapi.mjs`），见 3.5。
- `scripts/sync-shared.mjs --target <插件目录> [--target …] [--check]`：`--check` 时任一文件与源不一致即退出码 1。

---

## 5. oneNat Relay 共享模块（`onenat-relay`）

来源：dsh `src/onenat-relay.ts`、`src/onenat-tunnel.ts`、`src/onenat-cli.ts`、`src/onenat-relay-page.ts`（0.10.4）。改写为零依赖 ESM（`.mjs`，Node ≥18），**宿主无关**；三个 CLI 型插件各 vendoring 一份字节相同的拷贝到 `server/onenat-relay/`，合并项目内放在 `packages/onenat-relay/`（单一事实来源，`scripts/sync-shared.mjs` 负责分发）。

```
server/onenat-relay/
  index.mjs    统一导出
  VERSION.mjs  { name, version, source }
  relay.mjs    OnenatRelay, cleanOnenatServerUrl, DEFAULT_ONENAT_URL, ONENAT_PROJECT_URL
  tunnel.mjs   OnenatTunnel, installOnenatClient, onenatReleaseAsset, compareVersionTags
  routes.mjs   registerOnenatRelayRoutes(router, { relay, rejectAdmin, readJsonBody, sendJson })
  page.mjs     renderOnenatRelayTab(opts) —— 设置页「公网中继 · oneNat」标签页片段（HTML + 脚本）
  cli.mjs      createOnenatCli({ appName, binName, resolveDataDir, ... }) → login|status|logout|logs
```

### 5.1 宿主适配接口

```js
new OnenatRelay({
  dir,                    // 数据目录；中继状态存于 `${dir}/onenat-relay/`
  defaultServerUrl,       // 缺省 https://natpass.yikaihui.com（可被宿主配置 defaultOnenatUrl 覆盖）
  appType,                // 缺省 'dsh-web-service'：oneNat 服务端 app_type 白名单只认 API 协议族，
                          // 三个兄弟插件与之同接口，故同属该协议族（见 onenat/apps_store.go appValidType）
  keys: {                 // 宿主用自家 ApiKeyStore 实现
    ensureReady(): Promise<void>,
    sealSecret(plain: string): Promise<string>,     // 设备令牌静态加密
    openSecret(sealed: string): Promise<string>,
    ensureManagedApiKey(): Promise<{ id: string, plaintext: string }>,  // 幂等；托管 Key；顺带开启鉴权
    revokeManagedKey(id: string): Promise<void>,
  },
  getLocalPort(): number,   // 本地 HTTP 服务端口（隧道回源）
  getMainPort(): number,    // 本机同源免令牌判定用的端口（兄弟插件 = getLocalPort）
  startService(): Promise<{ ok: true, message: string } | { ok: false, error: string }>,  // 如实：监听后才 ok
  fetch?, tunnel?,
  log?(message: string),    // 单参：onenat-client 的每行输出；宿主 log 是 (level, msg, extra)，须包一层
})
```

公开方法与 dsh 一致：`status()`、`startDeviceAuth({serverUrl,name})`、`cancelDeviceAuth()`、`start()`、`stop()`、`unbind()`、`restore()`、`checkClientUpdate()`、`installClient({force})`、`upgradeClient(force)`、`clientLogs()`、`close()`、`localSetupToken(req)`、`localSetupAuthorized(req)`。状态文件 `onenat-relay/relay.json`、`onenat-relay/managed-key.json`、客户端目录 `onenat-relay/onenat/` 与 dsh 同布局。

### 5.2 宿主接线（每个 CLI 型插件）

1. 配置新增 `defaultOnenatUrl`（缺省同上）。
2. `createApp()` 里构造 relay（`deps.onenatFactory`/`deps.onenatRelay` 可注入），`registerOnenatRelayRoutes(...)`，`close()` 时 `relay.close()`；`service.mjs` 的 SIGTERM/SIGINT 必须经 `app.close()` 关停（否则已绑定时受管的 onenat-client 不会被停掉）。
3. 设置页 `routes/keys-page.mjs` 改为双标签：「基础服务」+「公网中继 · oneNat」（用 `page.mjs` 的片段）；已绑定在线时在「基础服务」区直显完整公网 API 地址（`https://<节点>.natpass.yikaihui.com/api/v1`）+ 一键复制，curl 示例在线时自动用公网地址。
4. `package.json` 新增 `bin`：`<engine>-onenat` → `server/onenat-cli.mjs`（`login|status|logout|logs`，`--server/--name/--port/--json`）。
5. 启动时若未绑定 oneNat，打印一行提示指向 `<engine>-onenat login`。
6. `GET /system/status` 增加 `capabilities.onenatRelay: true`；relay 状态可经 `GET /onenat-relay` 读取。
7. OpenAPI：`...onenatRelayPaths({ ok, err, body, obj, security: bearer })` 并入 `paths`（3.5）。

### 5.3 `PUT /api-keys/port`（三兄弟统一口径）

CLI 型插件由 launchd/systemd 托管常驻，无法像 dsh 那样「停止后仍可达」或立即重挂监听，统一采用 dsh 对「不支持动态启停的环境」的形状：

- `fixedPort: 0` → `501 { ok:false, code:'NOT_SUPPORTED', error:'当前运行环境不支持动态启停监听端口（本服务由 launchd/systemd 托管常驻，不支持通过接口停止；如需停用请停止托管服务）' }`（不写配置）。
- 合法 `fixedPort`（1024–65535 的整数）和/或 `bindIp ∈ {127.0.0.1, 0.0.0.0}` → 写 `<dataDir>/config.json` → `200 { ok:true, data: { ...serviceState(), message, requiresRestart: true } }`。**只写盘、不改内存配置**：重启前 `/system/status`、`/api-keys/service` 如实回报当前仍在监听的旧端口。
- 两者皆缺 → `400 BAD_REQUEST`（`请求体需提供 fixedPort（1024-65535 的整数，或 0 停止服务）和/或 bindIp（127.0.0.1 或 0.0.0.0）`）；非法 → `400 BAD_REQUEST`（`fixedPort 必须是 1024-65535 的整数，或 0（停止服务）` / `bindIp 仅支持 127.0.0.1（仅本机可达）或 0.0.0.0（局域网可达）`）；写盘失败 → `500 SERVICE_START_FAILED`。
- `GET /api-keys/service`、`GET /api-keys/port` 回 `{ running, port, bindIp, listeningPort, lanIps, urls, exposedToLan, autoStart, manager }`，端口必须是**当前实际监听端口**（随机端口 `--port 0` 亦然）。

---

## 6. 版本、变更记录与文档

| 包 | 当前 | 本轮目标 |
| --- | --- | --- |
| zcode-web-service | 0.3.1 | **0.4.0** |
| claude-code-web-service | 0.2.1（仓库有提交，npm/GitHub 只到 0.2.0） | **0.3.0** |
| codex-web-service | — | **0.1.0**（新包，npm 名与 GitHub 仓 `toddpan/codex-web-service` 均可用） |
| agent-web-service（合并项目根 / 伞包） | — | **0.1.0** |
| dsh-web-service | 0.10.4 | 不变（基准；原样并入合并项目） |
| web-service-contract（契约套件，私有包） | — | **0.1.1**（113 项检查；0.1.0 为 112 项，0.1.1 增「OpenAPI 声明响应码与契约表逐条相等」） |

- 每个包：`CHANGELOG.md`（新增条目置顶，格式参照 dsh：版本 + 日期 + 要点）、`README.md` 增补「接口对齐 dsh-web-service 0.10.4」一节与 oneNat 用法；`package.json` 补齐 `repository`/`bugs`/`homepage`（claude-code 目前缺失）。
- 说明「本包接口由 `web-service-contract` 一致性套件保证」。
- Git：直接提交到各自 `main`，提交信息中文、动词开头（参照各仓历史风格），打 tag `vX.Y.Z`。

## 7. 并行协作红线（给所有执行智能体）

- **不 publish、不 push、不打 tag、不建 GitHub 仓库**——发布由主会话统一执行。
- 只改自己被分配的仓库；需要别的仓库配合的事项写进最终报告。
- 不运行任何会访问真实 oneNat / 真实 agent 模型的端到端调用；真实 CLI 仅用于只读冒烟（`--version`、握手）。
- 交付前必须：`node --check` 全部改动文件、`npm test` 全绿、`npm pack --dry-run` 成功且 `files` 覆盖新增目录（如 `server/onenat-relay/`、`test/` 是否随包发布按既有 `files` 白名单——`test/` 不发布）。
- 最终报告列出：改动文件清单、测试命令与结果（通过/失败数）、未完成项与风险。
