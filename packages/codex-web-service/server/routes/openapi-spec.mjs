// openapi-spec.mjs — OpenAPI 3.0 规范（路径与摘要对齐 dsh-web-service openapi.ts）
//
// 契约 3.5 + v0.1.1 响应码集合检查：
//   - /model-config/*（9）、/sessions/{id}/system-prompt（2）、/onenat-relay/*（11）由共享模块
//     同源生成（server/shared/routes/openapi.mjs、server/onenat-relay/openapi.mjs），不手写；
//   - 其余家族操作的响应码集合与 contract/openapi-responses.json 逐条相等；
//   - 宿主专属操作（hostSpecific 6 条）按 codex 真实行为如实声明（见各条注释）。
import { MODES } from '../engine.mjs'
import { onenatRelayPaths } from '../onenat-relay/index.mjs'
import { modelConfigPaths, sessionSystemPromptPaths } from '../shared/routes/openapi.mjs'

const bearer = [{ bearerAuth: [] }]

function ok(desc = 'ok', schema) {
  return { description: desc, content: { 'application/json': { schema: schema || { type: 'object' } } } }
}
function err(desc) { return { description: desc, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } }
function file(desc = 'file stream') { return { description: desc } }
function body(schema) { return { required: true, content: { 'application/json': { schema } } } }
function obj(props, required) {
  return { type: 'object', properties: props, ...(required ? { required } : {}) }
}

const Error_ = {
  name: 'Error',
  type: 'object',
  properties: { ok: { type: 'boolean' }, error: { type: 'string' }, code: { type: 'string' }, timestamp: { type: 'number' } },
}

/** fs 参数声明（与 dsh openapi.ts 逐项一致，契约套件逐项比对） */
const fsParams = {
  list: [
    { name: 'path', in: 'query', required: false, schema: { type: 'string' }, description: '要浏览的绝对路径；缺省为用户主目录' },
    { name: 'all', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 同时包含文件与子目录；缺省只返回目录' },
    { name: 'files', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: 'all 的等价旧别名，1 = 包含文件' },
  ],
  download: [
    { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件的绝对路径' },
    { name: 'inline', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 内联预览（不触发下载）' },
  ],
  upload: [
    { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '目标目录绝对路径（必须已存在）' },
    { name: 'filename', in: 'query', required: false, schema: { type: 'string' }, description: '原始字节流上传时的文件名' },
  ],
  remove: [
    { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '要删除的文件或目录绝对路径' },
  ],
}

const multipartBody = { content: { 'multipart/form-data': { schema: { type: 'object' } }, 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }

export function buildOpenApiSpec(cfg, version) {
  const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: '会话 ID（thread id，UUIDv7）或工作区路径' }
  const nameParam = { name: 'name', in: 'path', required: true, schema: { type: 'string' } }
  const keyIdParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
  const uploadIdParam = { name: 'uploadId', in: 'path', required: true, schema: { type: 'string' } }

  const paths = {
    '/system/status': { get: { tags: ['system'], summary: '服务与引擎状态', security: bearer, responses: { 200: ok() } } },
    '/system/updates': { get: { tags: ['system'], summary: '检查更新（公开）', security: [], responses: { 200: ok() } } },
    '/ping': { get: { tags: ['system'], summary: '机器指纹（IP/MAC，判定是否本机）', security: bearer, responses: { 200: ok() } } },
    '/healthz': { get: { tags: ['system'], summary: '存活探针（免鉴权）', security: [], responses: { 200: ok() } } },

    '/workspaces': {
      get: { tags: ['workspaces'], summary: '工作区列表', security: bearer, responses: { 200: ok() } },
      post: { tags: ['workspaces'], summary: '登记工作区（目录须存在；幂等）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, title: { type: 'string' } }, ['path'])), responses: { 200: ok('已存在（幂等）'), 201: ok('新建登记') } },
    },
    '/workspaces/{id}': {
      get: { tags: ['workspaces'], summary: '工作区详情', security: bearer, parameters: [idParam], responses: { 200: ok(), 404: err('not found') } },
      put: { tags: ['workspaces'], summary: '修改工作区标题', security: bearer, parameters: [idParam], requestBody: body(obj({ title: { type: 'string' } }, ['title'])), responses: { 200: ok() } },
      delete: { tags: ['workspaces'], summary: '移除工作区登记', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },
    '/workspaces/{id}/sessions': {
      get: { tags: ['workspaces'], summary: '工作区下的会话', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },

    '/sessions': {
      get: { tags: ['sessions'], summary: '会话列表（?search=&workspaceId=&limit=&includeArchived=）', security: bearer, responses: { 200: ok() } },
      post: {
        tags: ['sessions'], summary: '创建会话（codex thread/start；systemPrompt 走原生 developerInstructions）', security: bearer,
        requestBody: body(obj({
          cwd: { type: 'string', description: '工作目录（或 workspacePath/workspaceId）' },
          title: { type: 'string' },
          mode: { type: 'string', enum: [...MODES], description: '权限预设（→ {sandbox, approvalPolicy}）' },
          permission: { type: 'string', description: 'dsh 风格别名：read-only/workspace-write/danger-full-access' },
          provider: { type: 'string', description: 'model provider id（turn 级 modelProvider）' },
          model: { type: 'string', description: '模型 id' },
          reasoningEffort: { type: 'string', description: '推理档位（turn/start 的 effort）' },
          systemPrompt: { type: 'string', description: '会话级追加系统提示词（appendSystemPrompt 等价别名）' },
          appendSystemPrompt: { type: 'string', description: 'systemPrompt 的等价别名' },
          teamMode: { type: 'boolean', description: 'codex 不支持（回 supported:false）' },
          sessionId: { type: 'string' },
        })),
        responses: { 201: ok(), 400: err('bad request / systemPrompt 校验失败') },
      },
    },
    '/sessions/{id}': {
      get: { tags: ['sessions'], summary: '会话详情', security: bearer, parameters: [idParam], responses: { 200: ok(), 404: err('not found') } },
      put: { tags: ['sessions'], summary: '修改会话（标题=thread/name/set 原生 / 模型 / 推理强度 / 权限预设）', security: bearer, parameters: [idParam], requestBody: body(obj({ title: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' }, agentPreset: { type: 'string' }, teamMode: { type: 'boolean' } })), responses: { 200: ok() } },
      delete: { tags: ['sessions'], summary: '关闭会话（thread/archive；连带清理会话级 systemPrompt）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },
    '/sessions/{id}/history': { get: { tags: ['sessions'], summary: '会话历史消息（?maxMessages=&beforeSeq=）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/stats': { get: { tags: ['sessions'], summary: '会话统计（轮次/步数/token 账本）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/todos': { get: { tags: ['sessions'], summary: '任务清单（item/plan/delta 与 turn/plan/updated 聚合）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/skills': { get: { tags: ['sessions'], summary: '会话作用域技能目录', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/permission': {
      get: { tags: ['sessions'], summary: '读取运行权限（codex 预设 → {sandbox, approvalPolicy}）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      put: { tags: ['sessions'], summary: '切换运行权限（preset，下一次 turn/start 生效）', security: bearer, parameters: [idParam], requestBody: body(obj({ preset: { type: 'string' } }, ['preset'])), responses: { 200: ok() } },
    },
    '/sessions/{id}/cancel': { post: { tags: ['sessions'], summary: '取消当前轮次（turn/interrupt）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },

    // 宿主专属（hostSpecific）：goal 是 codex 原生 thread/goal/*——post 201 / put 200，校验失败 400，线程未加载/冲突 409
    '/sessions/{id}/goal': {
      get: { tags: ['sessions'], summary: '读取会话当前长期目标（codex 原生 thread/goal/get；无目标返回 null）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE / 目标状态冲突') } },
      post: {
        tags: ['sessions'], summary: '创建长期目标（codex 原生 thread/goal/set {objective}）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ objective: { type: 'string' }, maxGoalRounds: { type: 'integer', description: 'codex 不支持（目标由 token 预算/运行时推进），传入即忽略' } }, ['objective'])),
        responses: { 201: ok(), 400: err('objective 缺失'), 409: err('SESSION_NOT_LIVE / GOAL_STATE_CONFLICT') },
      },
      put: {
        tags: ['sessions'], summary: '目标生命周期：action ∈ edit(=replace)|replace|set|pause|resume|clear（pause/resume 走 thread/goal/set {status}）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ action: { type: 'string' }, objective: { type: 'string' } }, ['action'])),
        responses: { 200: ok(), 400: err('action 非法 / objective 缺失'), 409: err('SESSION_NOT_LIVE / GOAL_STATE_CONFLICT') },
      },
    },
    '/sessions/{id}/plan': {
      get: { tags: ['sessions'], summary: '查询计划模式状态（v2 协议无计划模式开关：read-only 沙箱预设组合 + 本服务记账，下一轮 turn/start 生效）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE') } },
      put: {
        tags: ['sessions'], summary: '进入/退出计划模式（进入=read-only 沙箱 + on-request 审批；退出恢复基础预设）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ active: { type: 'boolean' } }, ['active'])),
        responses: { 200: ok(), 400: err('active 必须为 boolean'), 409: err('SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/compact': {
      post: {
        tags: ['sessions'], summary: '手动压缩会话历史（codex 原生 thread/compact/start，异步受理）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ instructions: { type: 'string', description: '压缩提示词（可选）' } })),
        responses: { 200: ok('compacted: true, state: accepted（后台执行）'), 409: err('COMPACTION_BUSY / SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/app-registration': {
      // 宿主专属（hostSpecific）：zcode 专属 APP 任务索引，codex 缺省关闭——GET/PUT/DELETE 恒 501 DISABLED；
      // config.appTaskIndex 显式启用后按 zcode 语义返回 200（PUT 可能 409 未持久化 / 503 索引不可用）。
      get: { tags: ['sessions'], summary: '查询会话在 APP 任务索引中的登记状态（zcode 专属能力位，codex 缺省 501 DISABLED）', security: bearer, parameters: [idParam], responses: { 200: ok(), 500: err('internal'), 501: err('DISABLED（缺省）') } },
      put: { tags: ['sessions'], summary: '登记/刷新到 APP 任务索引（codex 缺省 501 DISABLED；启用后 409 未持久化 / 503 索引不可用）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('session not persisted'), 500: err('internal'), 501: err('DISABLED（缺省）'), 503: err('task index unavailable') } },
      delete: { tags: ['sessions'], summary: '从 APP 任务索引摘除（codex 缺省 501 DISABLED）', security: bearer, parameters: [idParam], responses: { 200: ok(), 500: err('internal'), 501: err('DISABLED（缺省）') } },
    },

    '/sessions/{id}/prompt': { post: { tags: ['streaming'], summary: '同步对话（等待本轮完成；停滞看门狗语义——事件持续不会超时）', security: bearer, parameters: [idParam], requestBody: body(obj({ prompt: { type: 'string' }, timeoutMs: { type: 'number', description: '停滞间隔（无事件上限毫秒），默认 cfg.turnStallTimeoutMs' }, stallTimeoutMs: { type: 'number' } }, ['prompt'])), responses: { 200: ok(), 400: err('bad request') } } },
    '/sessions/{id}/prompt-stream': { post: { tags: ['streaming'], summary: 'SSE 流式对话（connected/delta/reasoning/tool_call/usage/turn_end/done；15s : ping 心跳；停滞看门狗：事件持续不会超时）', security: bearer, parameters: [idParam], requestBody: body(obj({ prompt: { type: 'string' }, stallTimeoutMs: { type: 'number', description: '无事件停滞上限毫秒，默认 cfg.turnStallTimeoutMs' } }, ['prompt'])), responses: { 200: file('text/event-stream') } } },
    '/sessions/{id}/events': { get: { tags: ['streaming'], summary: 'SSE 事件广播（扩展：?afterSeq= 续传、?live=false JSON 重放）', security: bearer, parameters: [idParam, { name: 'afterSeq', in: 'query', schema: { type: 'integer' } }, { name: 'live', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } }], responses: { 200: file('text/event-stream') } } },
    '/chat/completions': {
      post: {
        tags: ['streaming'], summary: 'OpenAI 兼容对话', security: bearer,
        requestBody: body(obj({
          model: { type: 'string', description: 'provider/model' },
          messages: { type: 'array', items: { type: 'object', properties: { role: { type: 'string' }, content: {} } } },
          stream: { type: 'boolean' },
          sessionId: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'number', description: '停滞间隔（无事件上限毫秒）' }, stallTimeoutMs: { type: 'number' },
        }, ['messages'])),
        responses: { 200: ok(), 400: err('bad request') },
      },
    },

    '/models': { get: { tags: ['models'], summary: '模型列表（model/list；teamModeSupported 恒 false）', security: bearer, responses: { 200: ok() } } },
    '/models/default': {
      get: { tags: ['models'], summary: '全局默认模型（config/read 的 model / model_provider）', security: bearer, responses: { 200: ok() } },
      // 宿主专属（hostSpecific）：codex 可写全局默认（config/value/write 白名单键）→ 200；
      // 缺 provider/model → 400；config 写入失败 → 500
      put: { tags: ['models'], summary: '修改全局默认模型（config/value/write 白名单键；重启现有会话不影响）', security: bearer, requestBody: body(obj({ provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' } })), responses: { 200: ok('已写入 codex 配置'), 400: err("missing 'provider'/'model'"), 500: err('config write failed') } },
    },
    '/providers': { get: { tags: ['models'], summary: '提供方列表（modelProvider/list，不含凭据）', security: bearer, responses: { 200: ok() } } },
    '/presets': { get: { tags: ['models'], summary: 'Agent 预设（codex 无，恒空）', security: bearer, responses: { 200: ok() } } },
    '/settings': { get: { tags: ['models'], summary: '服务设置视图', security: bearer, responses: { 200: ok() } } },
    '/settings/{namespace}': { patch: { tags: ['models'], summary: '更新设置（namespace=web-service）', security: bearer, parameters: [{ name: 'namespace', in: 'path', required: true, schema: { type: 'string' } }], requestBody: body(obj()), responses: { 200: ok() } } },

    '/fs/list': { get: { tags: ['fs'], summary: '目录列表（?path=&all=1）', security: bearer, parameters: fsParams.list, responses: { 200: ok(), 400: err('not a fully qualified path') } } },
    '/fs/download': { get: { tags: ['fs'], summary: '下载/内联预览绝对路径文件（?path=&inline=1；支持字节区间读）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件的绝对路径' },
      { name: 'inline', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 内联预览（不触发下载）' },
      { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 }, description: '起始字节（与 length 搭配做区间读）' },
      { name: 'length', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '区间字节数；缺省读到文件尾' },
    ], responses: { 200: file(), 206: { description: 'Range 区间读（附 Content-Range）' }, 400: err('bad path'), 404: err('not found'), 416: err('RANGE_NOT_SATISFIABLE：区间越界') } } },
    '/fs/mkdir': { post: { tags: ['fs'], summary: '新建目录 {path,name}', security: bearer, requestBody: body(obj({ path: { type: 'string' }, name: { type: 'string' } }, ['path', 'name'])), responses: { 200: ok(), 400: err('bad path/name'), 409: err('ALREADY_EXISTS') } } },
    '/fs/remove': { delete: { tags: ['fs'], summary: '删除文件/目录（?path=）', security: bearer, parameters: fsParams.remove, responses: { 200: ok(), 400: err('bad path'), 403: err('FORBIDDEN（根目录）'), 404: err('not found') } } },
    '/fs/upload': { post: { tags: ['fs'], summary: '向目录上传文件（?path=，multipart 或原始流 ?filename=）', security: bearer, parameters: fsParams.upload, requestBody: multipartBody, responses: { 200: ok(), 400: err('目录不存在/缺 filename'), 413: err('PAYLOAD_TOO_LARGE') } } },
    // ---------- 文件操作 v2（fs-ops 契约扩展 0.11.0，与 dsh 参照实现逐项一致）----------

    '/fs/move': { post: { tags: ['fs'], summary: '移动文件或目录（原子 rename；to 为目录时追加 basename，返回 data.path 最终路径）', security: bearer, requestBody: body(obj({
      from: { type: 'string', description: '源绝对路径' },
      to: { type: 'string', description: '目标绝对路径（目录则追加 basename）' },
      overwrite: { type: 'boolean', description: '目标已存在时覆盖（缺省 false → 409）' },
      dryRun: { type: 'boolean', description: 'true = 只做校验预览，不执行' },
    }, ['from', 'to'])), responses: { 200: ok('data: {from, path, moved?, dryRun?}'), 400: err('BAD_REQUEST'), 403: err('FORBIDDEN'), 404: err('NOT_FOUND'), 409: err('ALREADY_EXISTS'), 500: err('MOVE_FAILED') } } },
    '/fs/copy': { post: { tags: ['fs'], summary: '拷贝文件或目录（递归；语义同 /fs/move：目录目标追加 basename、overwrite、dryRun、Idempotency-Key）', security: bearer, requestBody: body(obj({
      from: { type: 'string' }, to: { type: 'string' }, overwrite: { type: 'boolean' }, dryRun: { type: 'boolean' },
    }, ['from', 'to'])), responses: { 200: ok('data: {from, path, size?, dryRun?}'), 400: err('BAD_REQUEST'), 404: err('NOT_FOUND'), 409: err('ALREADY_EXISTS'), 500: err('COPY_FAILED') } } },
    '/fs/rename': { post: { tags: ['fs'], summary: '同目录重命名（name 不含路径分隔符；同名条目 409；支持 dryRun 与 Idempotency-Key）', security: bearer, requestBody: body(obj({
      path: { type: 'string' }, name: { type: 'string' }, dryRun: { type: 'boolean' },
    }, ['path', 'name'])), responses: { 200: ok('data: {from, path, renamed}'), 400: err('BAD_REQUEST'), 403: err('FORBIDDEN'), 404: err('NOT_FOUND'), 409: err('ALREADY_EXISTS'), 500: err('RENAME_FAILED') } } },
    '/fs/stat': { get: { tags: ['fs'], summary: '单文件/目录元数据（文件类型附 sha256 与弱 ETag，可配合 /fs/write 条件写）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '目标绝对路径' },
    ], responses: { 200: ok('data: {path, name, type(dir|file|link), size?, mtime, ctime, atime, isSymlink, symlinkTarget?, mode, sha256?, etag?}'), 400: err('BAD_REQUEST'), 404: err('NOT_FOUND'), 500: err('STAT_FAILED') } } },
    '/fs/tree': { get: { tags: ['fs'], summary: '递归列目录（depth/glob/type/since 过滤 + 游标分页；truncated=true 时用 nextCursor 续拉）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '目录绝对路径' },
      { name: 'depth', in: 'query', required: false, schema: { type: 'integer', minimum: 0, maximum: 64 }, description: '递归深度上限；缺省不限' },
      { name: 'glob', in: 'query', required: false, schema: { type: 'string' }, description: '文件名 glob（* ? **）' },
      { name: 'type', in: 'query', required: false, schema: { type: 'string', enum: ['dir', 'file', 'link'] }, description: '条目类型过滤' },
      { name: 'since', in: 'query', required: false, schema: { type: 'integer' }, description: 'mtime ≥ since（epoch ms）' },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 10000 }, description: '缺省 1000' },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' }, description: '上一页返回的 nextCursor（偏移量）' },
    ], responses: { 200: ok('data: {path, entries:[{path,name,type,size?,mtime,depth}], total, truncated, nextCursor?, limit}'), 400: err('BAD_REQUEST / DIRECTORY_UNREADABLE'), 500: err('TREE_FAILED') } } },
    '/fs/edit': { post: { tags: ['fs'], summary: 'search+replace 局部修改文本文件（仅合法 UTF-8；search 为字面量非正则；0 次 409 SEARCH_NOT_FOUND）', security: bearer, requestBody: body(obj({
      path: { type: 'string' }, search: { type: 'string', description: '字面量查找串（非空）' }, replace: { type: 'string' },
      all: { type: 'boolean', description: '缺省 true；false 且出现多次 → 409 AMBIGUOUS_MATCH' }, dryRun: { type: 'boolean' },
    }, ['path', 'search', 'replace'])), responses: { 200: ok('data: {path, replacements, size, dryRun?}'), 400: err('BAD_REQUEST'), 404: err('NOT_FOUND'), 409: err('SEARCH_NOT_FOUND / AMBIGUOUS_MATCH'), 415: err('NOT_TEXT_FILE'), 500: err('EDIT_FAILED') } } },
    '/fs/patch': { post: { tags: ['fs'], summary: '应用 unified diff（逐 hunk 上下文校验，任一不匹配 422 PATCH_CONTEXT_MISMATCH 且不落改动）', security: bearer, requestBody: body(obj({
      path: { type: 'string' }, diff: { type: 'string' }, dryRun: { type: 'boolean' },
    }, ['path', 'diff'])), responses: { 200: ok('data: {path, hunks, size, dryRun?}'), 400: err('BAD_REQUEST / PARSE_FAILED'), 404: err('NOT_FOUND'), 415: err('NOT_TEXT_FILE'), 422: err('PATCH_CONTEXT_MISMATCH'), 500: err('PATCH_FAILED') } } },
    '/fs/append': { post: { tags: ['fs'], summary: '追加写文本（日志场景；createDirs:true 自动建父目录；支持 dryRun 与 Idempotency-Key）', security: bearer, requestBody: body(obj({
      path: { type: 'string' }, content: { type: 'string' }, createDirs: { type: 'boolean' }, dryRun: { type: 'boolean' },
    }, ['path', 'content'])), responses: { 200: ok('data: {path, size, appended, dryRun?}'), 400: err('BAD_REQUEST'), 403: err('FORBIDDEN'), 500: err('APPEND_FAILED') } } },
    '/fs/write': { post: { tags: ['fs'], summary: '条件整文件写（ifMatch = /fs/stat 的 etag 做乐观并发控制；不匹配/目标不存在 → 412 PRECONDITION_FAILED）', security: bearer, requestBody: body(obj({
      path: { type: 'string' }, content: { type: 'string' },
      ifMatch: { type: 'string', description: '期望的当前 ETag（"hex"）' }, createDirs: { type: 'boolean' },
    }, ['path', 'content'])), responses: { 200: ok('data: {path, size, sha256, etag}'), 400: err('BAD_REQUEST'), 403: err('FORBIDDEN'), 412: err('PRECONDITION_FAILED'), 500: err('WRITE_FAILED') } } },
    '/fs/batch': { post: { tags: ['fs'], summary: '批量 move/copy/delete/upload（逐文件结构化 results，单条失败不中断；单次最多 100 条）', security: bearer, requestBody: body(obj({
      operations: { type: 'array', items: { type: 'object', properties: {
        op: { type: 'string', enum: ['move', 'copy', 'delete', 'upload'] },
        from: { type: 'string' }, to: { type: 'string' }, path: { type: 'string' },
        content: { type: 'string', description: 'upload 文本内容（与 contentBase64 二选一）' },
        contentBase64: { type: 'string', description: 'upload Base64 内容（与 content 二选一）' },
        overwrite: { type: 'boolean' }, createDirs: { type: 'boolean' }, dryRun: { type: 'boolean' },
      } }, description: '操作列表' }, dryRun: { type: 'boolean' },
    }, ['operations'])), responses: { 200: ok('data: {total, succeeded, failed, results:[{index, op, ok, path?, error?, code?}]}'), 400: err('BAD_REQUEST'), 500: err('BATCH_FAILED') } } },
    '/fs/archive': { post: { tags: ['fs'], summary: '服务端打包目录 zip/tar.gz（返回归档绝对路径，配合 /fs/download 获取）', security: bearer, requestBody: body(obj({
      path: { type: 'string', description: '要打包的目录绝对路径' },
      format: { type: 'string', enum: ['zip', 'tar.gz'], description: '缺省 zip' },
      name: { type: 'string', description: '归档文件名（缺省 <目录名>-<随机8位><扩展名>）' },
    }, ['path'])), responses: { 200: ok('data: {path, name, format, size, entries}'), 400: err('BAD_REQUEST'), 403: err('FORBIDDEN'), 409: err('ALREADY_EXISTS'), 500: err('ARCHIVE_FAILED') } } },
    '/fs/head': { get: { tags: ['fs'], summary: '读文件前 N 字节（二进制安全；?bytes= 缺省 8192，上限 8MB；附 X-Range-Start/End/Total-Size 头）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件绝对路径' },
      { name: 'bytes', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '读取字节数；缺省 8192' },
    ], responses: { 200: { description: 'application/octet-stream' }, 400: err('BAD_REQUEST'), 404: err('NOT_FOUND') } } },
    '/fs/tail': { get: { tags: ['fs'], summary: '读文件后 N 字节（二进制安全；语义同 /fs/head）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件绝对路径' },
      { name: 'bytes', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '读取字节数；缺省 8192' },
    ], responses: { 200: { description: 'application/octet-stream' }, 400: err('BAD_REQUEST'), 404: err('NOT_FOUND') } } },


    '/sessions/{id}/files': {
      get: { tags: ['files'], summary: '会话工作区目录列表（?path= 相对路径）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      post: { tags: ['files'], summary: '上传文件到会话工作区（multipart 或原始流 ?filename=）', security: bearer, parameters: [idParam], requestBody: multipartBody, responses: { 200: ok() } },
    },
    '/sessions/{id}/files/download': { get: { tags: ['files'], summary: '下载会话工作区文件（?path=&inline=1）', security: bearer, parameters: [idParam], responses: { 200: file() } } },
    '/sessions/{id}/files/resumable': { post: { tags: ['files'], summary: '初始化分片上传（?name=&size=&mimeType=）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/files/resumable/{uploadId}': {
      get: { tags: ['files'], summary: '分片上传进度', security: bearer, parameters: [idParam, uploadIdParam], responses: { 200: ok() } },
      put: { tags: ['files'], summary: '追加分片（?offset=）', security: bearer, parameters: [idParam, uploadIdParam], requestBody: { content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: ok(), 409: err('offset mismatch') } },
      delete: { tags: ['files'], summary: '中止/清理分片上传', security: bearer, parameters: [idParam, uploadIdParam], responses: { 200: ok() } },
    },
    '/sessions/{id}/files/resumable/{uploadId}/complete': { post: { tags: ['files'], summary: '完成分片上传', security: bearer, parameters: [idParam, uploadIdParam], responses: { 200: ok(), 409: err('incomplete') } } },

    '/skills': {
      get: { tags: ['skills'], summary: '技能列表（?root=&cwd=&search=）', security: bearer, responses: { 200: ok() } },
      post: { tags: ['skills'], summary: '上传/创建技能（multipart 压缩包或 JSON）', security: bearer, requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } }, 'application/json': { schema: { type: 'object' } } } }, responses: { 200: ok() } },
    },
    '/skills/{name}': {
      get: { tags: ['skills'], summary: '技能详情（含全文）', security: bearer, parameters: [nameParam], responses: { 200: ok(), 404: err('not found') } },
      put: { tags: ['skills'], summary: '更新技能', security: bearer, parameters: [nameParam], requestBody: body(obj()), responses: { 200: ok() } },
      delete: { tags: ['skills'], summary: '删除技能', security: bearer, parameters: [nameParam], responses: { 200: ok() } },
    },
    '/skills/{name}/body': { get: { tags: ['skills'], summary: 'SKILL.md 原始全文', security: bearer, parameters: [nameParam], responses: { 200: file('markdown') } } },
    '/skills/{name}/archive': { get: { tags: ['skills'], summary: '技能目录归档 (.tgz)', security: bearer, parameters: [nameParam], responses: { 200: file('gzip') } } },

    '/plugins': { get: { tags: ['plugins'], summary: '已装插件清单（codex plugin/list；{count, family, plugins[]}）', security: bearer, responses: { 200: ok() } } },

    '/sessions/{id}/questions': { get: { tags: ['questions'], summary: '挂起的提问/授权批次（source 恒 rest-bridge）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/questions': { get: { tags: ['questions'], summary: '全局挂起批次（附加能力）', security: bearer, responses: { 200: ok() } } },
    '/sessions/{id}/answers': { post: { tags: ['questions'], summary: '答复批次（{action,...} 或 dsh 风格 {answers:[...]}）', security: bearer, parameters: [idParam], requestBody: body(obj()), responses: { 200: ok(), 404: err('batch not found'), 409: err('no pending question') } } },

    '/settings/api-keys': { get: { tags: ['keys'], summary: 'API Key 管理页（公开，双标签：基础服务 / 公网中继）', security: [], responses: { 200: file('text/html') } } },
    '/api-keys': {
      get: { tags: ['keys'], summary: 'Key 列表（本机免令牌；远程需管理令牌）', security: bearer, responses: { 200: ok(), 401: err('admin unauthorized（仅远程）') } },
      post: { tags: ['keys'], summary: '新建 Key → 返回明文', security: bearer, requestBody: body(obj({ name: { type: 'string' }, note: { type: 'string' }, expiresInDays: { type: 'number' }, plaintext: { type: 'string' } })), responses: { 201: ok() } },
    },
    '/api-keys/{id}': {
      patch: { tags: ['keys'], summary: '改名/过期', security: bearer, parameters: [keyIdParam], requestBody: body(obj({ name: { type: 'string' }, note: { type: 'string' }, expiresAt: { type: 'number', nullable: true } })), responses: { 200: ok() } },
      delete: { tags: ['keys'], summary: '删除（仅已吊销）', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } },
    },
    '/api-keys/{id}/rotate': { post: { tags: ['keys'], summary: '轮换 → 返回新明文', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/{id}/reveal': { post: { tags: ['keys'], summary: '复制（取回明文）', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/{id}/revoke': { post: { tags: ['keys'], summary: '吊销（幂等）', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/auth': {
      get: { tags: ['keys'], summary: '鉴权状态', security: bearer, responses: { 200: ok() } },
      put: { tags: ['keys'], summary: '鉴权开关 {enabled, confirm?}', security: bearer, requestBody: body(obj({ enabled: { type: 'boolean' }, confirm: { type: 'string' } })), responses: { 200: ok() } },
    },
    '/api-keys/service': {
      get: { tags: ['keys'], summary: 'API 服务状态（端口/监听范围/可达地址列表；对齐 dsh v0.5.0）', security: bearer, responses: { 200: ok() } },
    },
    '/api-keys/service/free-port': { get: { tags: ['keys'], summary: '建议一个空闲端口（设置/配置参考）', security: bearer, responses: { 200: ok() } } },
    '/api-keys/port': {
      get: { tags: ['keys'], summary: 'dsh 兼容别名，= /api-keys/service', security: bearer, responses: { 200: ok() } },
      put: { tags: ['keys'], summary: 'dsh 兼容别名：写端口/监听范围（写 config.json，重启生效；fixedPort=0 → 501 NOT_SUPPORTED）', security: bearer, requestBody: body(obj({ fixedPort: { type: 'integer', description: '1024-65535' }, bindIp: { type: 'string', enum: ['127.0.0.1', '0.0.0.0'] } })), responses: { 200: ok('requiresRestart: true'), 400: err('缺参/非法值'), 500: err('SERVICE_START_FAILED（配置写入失败）'), 501: err('NOT_SUPPORTED（fixedPort=0，launchd 托管不可停止）') } },
    },
    '/api-keys/service/start': { post: { tags: ['keys'], summary: '启动服务（codex-web-service 由 launchd 托管且已运行 → 恒 501 SERVICE_PROCESS_MANAGED）', security: bearer, responses: { 501: err('service process managed by launchd') } } },
    '/api-keys/service/stop': { post: { tags: ['keys'], summary: '停止服务（同上恒 501；停止请用 launchctl bootout）', security: bearer, responses: { 501: err('service process managed by launchd') } } },

    // ---------- 共享路由（与路由代码同源，不手写） ----------
    ...modelConfigPaths({ ok, err, body, obj, security: bearer }),
    ...sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam }),
    ...onenatRelayPaths({ ok, err, body, obj, security: bearer }),
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'codex-web-service',
      version,
      description: '把 OpenAI Codex CLI 能力开放为 HTTP + SSE API：会话、流式对话、OpenAI 兼容、工作区、模型、文件、技能、提问桥、密钥管理、oneNat 公网中继。接口形状对齐 dsh-web-service。',
    },
    servers: [{ url: `http://127.0.0.1:${cfg.port}/api/v1` }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: '数据面 API Key；管理面接口需另带 X-Admin-Token' },
      },
      schemas: { Error: Error_ },
    },
    security: [{ bearerAuth: [] }],
    tags: [
      { name: 'system' }, { name: 'workspaces' }, { name: 'sessions' }, { name: 'streaming' },
      { name: 'models' }, { name: 'model-config' }, { name: 'fs' }, { name: 'files' }, { name: 'skills' },
      { name: 'plugins' }, { name: 'questions' }, { name: 'keys' }, { name: 'onenat-relay' },
    ],
    paths,
  }
}
