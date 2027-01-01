// openapi-spec.mjs — OpenAPI 3.0 规范（路径与摘要对齐 dsh-web-service openapi.ts）
import { MODES } from '../engine.mjs'
import { onenatRelayPaths } from '../onenat-relay/index.mjs'
import { modelConfigPaths, sessionSystemPromptPaths } from '../shared/routes/openapi.mjs'

const bearer = [{ bearerAuth: [] }]

function ok(desc = 'ok', schema) {
  return { description: desc, content: { 'application/json': { schema: schema || { type: 'object' } } } }
}
function err(desc) { return { description: desc, content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } } }
function body(schema) { return { required: true, content: { 'application/json': { schema } } } }
function obj(props, required) {
  return { type: 'object', properties: props, ...(required ? { required } : {}) }
}

const Error_ = {
  name: 'Error',
  type: 'object',
  properties: { ok: { type: 'boolean' }, error: { type: 'string' }, code: { type: 'string' }, timestamp: { type: 'number' } },
}

export function buildOpenApiSpec(cfg, version) {
  const idParam = { name: 'id', in: 'path', required: true, schema: { type: 'string' }, description: '会话 ID（sess_…）或工作区路径' }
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
      post: { tags: ['workspaces'], summary: '登记工作区（目录须存在；幂等）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, title: { type: 'string' } }, ['path'])), responses: { 200: ok(), 201: ok() } },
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
        tags: ['sessions'], summary: '创建会话', security: bearer,
        requestBody: body(obj({
          cwd: { type: 'string', description: '工作目录（或 workspacePath/workspaceId）' },
          title: { type: 'string' }, mode: { type: 'string', enum: [...MODES] },
          permission: { type: 'string', description: 'dsh 风格别名：workspace-write/danger-full-access/read-only' },
          provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' },
          sessionId: { type: 'string' },
          teamMode: { type: 'boolean', description: '团队协作模式（3.2；ZCode 恒不支持，回 {supported:false}）' },
          systemPrompt: { type: 'string', description: "会话级追加系统提示（3.1，先校验再建会话；'' 与未提供等价）" },
          appendSystemPrompt: { type: 'string', description: 'systemPrompt 的等价别名；二者同时提供且值不同 → 400' },
        })),
        responses: { 201: ok('data 含 systemPrompt/systemPromptApplied；入参带 teamMode 时回 data.teamMode'), 400: err('bad request / SYSTEM_PROMPT_*') },
      },
    },
    '/sessions/{id}': {
      get: { tags: ['sessions'], summary: '会话详情（恒带 teamMode 与 systemPrompt 元数据）', security: bearer, parameters: [idParam], responses: { 200: ok(), 404: err('not found') } },
      put: {
        tags: ['sessions'], summary: '修改会话（标题/模型/推理强度/权限模式/teamMode）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ title: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' }, agentPreset: { type: 'string' }, teamMode: { type: 'boolean', description: '3.2；ZCode 恒回 {supported:false, applied:false, reason:"host-not-supported"}' } })),
        responses: { 200: ok() },
      },
      delete: { tags: ['sessions'], summary: '关闭会话（连带清理会话级 systemPrompt）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },
    '/sessions/{id}/history': { get: { tags: ['sessions'], summary: '会话历史消息（?maxMessages=&beforeSeq=）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/stats': { get: { tags: ['sessions'], summary: '会话统计（轮次/步数/token 账本）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/todos': { get: { tags: ['sessions'], summary: '任务清单', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/skills': { get: { tags: ['sessions'], summary: '会话作用域技能目录', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/permission': {
      get: { tags: ['sessions'], summary: '读取运行权限', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      put: { tags: ['sessions'], summary: '切换运行权限（preset，支持 dsh 别名）', security: bearer, parameters: [idParam], requestBody: body(obj({ preset: { type: 'string' } }, ['preset'])), responses: { 200: ok() } },
    },
    '/sessions/{id}/cancel': { post: { tags: ['sessions'], summary: '取消当前轮次', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/goal': {
      get: { tags: ['sessions'], summary: '读取会话当前长期目标（ZCode session/goal show；无目标返回 null）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE / 目标状态冲突') } },
      post: {
        tags: ['sessions'], summary: '创建并武装长期目标（等价 /goal 设置；立即开始推进）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ objective: { type: 'string' }, maxGoalRounds: { type: 'integer', description: 'ZCode 不支持（目标由 token 预算/迭代自动控制），传入即忽略' } }, ['objective'])),
        responses: { 201: ok(), 400: err('objective 缺失'), 409: err('SESSION_NOT_LIVE / GOAL_STATE_CONFLICT') },
      },
      put: {
        tags: ['sessions'], summary: '目标生命周期：action ∈ edit(=replace)|replace|set|pause|resume|clear（complete/blocked/disarm 在 ZCode 无对应操作）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ action: { type: 'string' }, objective: { type: 'string' } }, ['action'])),
        responses: { 200: ok(), 400: err('action 非法 / objective 缺失'), 404: err('无当前目标'), 409: err('SESSION_NOT_LIVE / GOAL_STATE_CONFLICT') },
      },
    },
    '/sessions/{id}/plan': {
      get: { tags: ['sessions'], summary: '查询计划模式状态（ZCode 中 plan 是叠加在基础模式上的开关，转换立即生效）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE') } },
      put: {
        tags: ['sessions'], summary: '进入/退出计划模式（等价 /plan 命令；退出时恢复基础模式）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ active: { type: 'boolean' } }, ['active'])),
        responses: { 200: ok(), 400: err('active 必须为 boolean'), 409: err('SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/compact': {
      post: {
        tags: ['sessions'], summary: '手动压缩会话历史（等价 /compact 命令；ZCode 异步受理）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ instructions: { type: 'string', description: '压缩提示词（可选）' } })),
        responses: { 200: ok('compacted: true, state: accepted（后台执行）'), 409: err('COMPACTION_BUSY / SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/app-registration': {
      get: { tags: ['sessions'], summary: '查询会话在 APP 任务索引中的登记状态', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      put: { tags: ['sessions'], summary: '登记/刷新到 APP 任务索引（显示在 APP 侧栏项目节点下；需已发过消息，写入前自动备份）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('session not persisted'), 503: err('task index unavailable') } },
      delete: { tags: ['sessions'], summary: '从 APP 任务索引摘除（不影响会话历史）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },

    '/sessions/{id}/prompt': { post: { tags: ['streaming'], summary: '同步对话（等待本轮完成；停滞看门狗语义——事件持续不会超时）', security: bearer, parameters: [idParam], requestBody: body(obj({ prompt: { type: 'string' }, timeoutMs: { type: 'number', description: '停滞间隔（无事件上限毫秒），默认 cfg.turnStallTimeoutMs' }, stallTimeoutMs: { type: 'number' } }, ['prompt'])), responses: { 200: ok(), 400: err('bad request') } } },
    '/sessions/{id}/prompt-stream': { post: { tags: ['streaming'], summary: 'SSE 流式对话（connected/delta/reasoning/tool_call/usage/turn_end/done；15s : ping 心跳；停滞看门狗：事件持续不会超时）', security: bearer, parameters: [idParam], requestBody: body(obj({ prompt: { type: 'string' }, stallTimeoutMs: { type: 'number', description: '无事件停滞上限毫秒，默认 cfg.turnStallTimeoutMs' } }, ['prompt'])), responses: { 200: { description: 'text/event-stream' } } } },
    '/sessions/{id}/events': { get: { tags: ['streaming'], summary: 'SSE 事件广播（扩展：?afterSeq= 续传、?live=false JSON 重放）', security: bearer, parameters: [idParam, { name: 'afterSeq', in: 'query', schema: { type: 'integer' } }, { name: 'live', in: 'query', schema: { type: 'string', enum: ['true', 'false'] } }], responses: { 200: { description: 'text/event-stream' } } } },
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

    '/models': { get: { tags: ['models'], summary: '模型列表（data 含 teamModeSupported，3.2）', security: bearer, responses: { 200: ok() } } },
    '/models/default': {
      get: { tags: ['models'], summary: '全局默认模型（目录会话视角）', security: bearer, responses: { 200: ok() } },
      put: { tags: ['models'], summary: '修改全局默认模型（ZCode 不支持，501）', security: bearer, requestBody: body(obj({ provider: { type: 'string' }, model: { type: 'string' } })), responses: { 400: err('provider/model 缺失'), 501: err('NOT_SUPPORTED：ZCode 全局默认模型由桌面端管理') } },
    },
    '/providers': { get: { tags: ['models'], summary: '提供方列表', security: bearer, responses: { 200: ok() } } },
    '/presets': { get: { tags: ['models'], summary: 'Agent 预设（ZCode 无，恒空）', security: bearer, responses: { 200: ok() } } },
    '/settings': { get: { tags: ['models'], summary: '服务设置视图', security: bearer, responses: { 200: ok() } } },
    '/settings/{namespace}': { patch: { tags: ['models'], summary: '更新设置（namespace=web-service）', security: bearer, parameters: [{ name: 'namespace', in: 'path', required: true, schema: { type: 'string' } }], requestBody: body(obj()), responses: { 200: ok() } } },

    // ---------- model-config（管理员面，契约 3.4，与 dsh 0.10.x 一致）----------

    '/plugins': { get: { tags: ['plugins'], summary: '本节点 ZCode 插件清单（?search=，dsh 同名形状）', security: bearer, responses: { 200: ok() } } },

    // ---------- oneNat 公网中继（管理员面，契约 3.7）----------

    '/fs/list': { get: { tags: ['fs'], summary: '目录列表（绝对路径；缺省只返回目录，all=1/files=1 含文件，上限 2000 条）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: false, schema: { type: 'string' }, description: '要浏览的绝对路径；缺省为用户主目录' },
      { name: 'all', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 同时包含文件与子目录；缺省只返回目录' },
      { name: 'files', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: 'all 的等价旧别名，1 = 包含文件' },
    ], responses: { 200: ok(), 400: err('path 非绝对路径') } } },
    '/fs/download': { get: { tags: ['fs'], summary: '下载/内联预览绝对路径文件（inline=1 时 Content-Disposition 为 inline；支持 ?offset=&length= 与 Range 头字节区间读，206 + Content-Range，越界 416）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件的绝对路径' },
      { name: 'inline', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 内联预览（不触发下载）' },
      { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 }, description: '起始字节偏移（与 Range 头互斥，Range 优先）' },
      { name: 'length', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '读取字节数；缺省读到文件末尾' },
    ], responses: { 200: { description: 'file stream' }, 206: { description: 'Partial Content（字节区间）' }, 400: err('path 缺失/相对路径/指向目录'), 404: err('not found'), 416: err('RANGE_NOT_SATISFIABLE') } } },
    '/fs/mkdir': { post: { tags: ['fs'], summary: '新建目录（path 下新建 name 子目录；同名条目 409 ALREADY_EXISTS）', security: bearer, requestBody: { required: true, content: { 'application/json': { schema: obj({ path: { type: 'string', description: '父目录绝对路径（必须已存在）' }, name: { type: 'string', description: '新目录名：非空、不含路径分隔符、不能是 . 或 ..' } }, ['path', 'name']) } } }, responses: { 200: ok(), 400: err('path 非绝对 / name 非法 / 父目录不存在'), 409: err('ALREADY_EXISTS') } } },
    '/fs/remove': { delete: { tags: ['fs'], summary: '删除文件/目录（绝对路径递归删除；禁删根目录与主目录根 → 403）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '要删除的文件或目录绝对路径' },
    ], responses: { 200: ok(), 400: err('path 缺失或相对路径'), 403: err('FORBIDDEN'), 404: err('not found') } } },
    '/fs/upload': {
      post: {
        tags: ['fs'], summary: '向目录上传文件（multipart 多文件字段，或原始字节流 ?filename=；同名追加 -1/-2 后缀永不覆盖）', security: bearer,
        parameters: [
          { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '目标目录绝对路径（必须已存在）' },
          { name: 'filename', in: 'query', required: false, schema: { type: 'string' }, description: '原始字节流上传时的文件名' },
        ],
        requestBody: { required: true, content: { 'multipart/form-data': { schema: { type: 'object', properties: { files: { type: 'array', items: { type: 'string', format: 'binary' }, description: '一个或多个文件字段（字段名任意，带 filename 即保存）' } } } }, 'application/octet-stream': { schema: { type: 'string', format: 'binary', description: '原始字节流，配合 ?filename= 或 X-Filename 头使用' } } } },
        responses: { 200: ok('count/files[]'), 400: err('path 非绝对 / 目录不存在 / 请求体为空'), 413: err('超过 maxUploadBytes 上限') },
      },
    },

    // ---------- 文件操作 v2（fs-ops 契约扩展，对齐 dsh-web-service 0.11.0 参照实现）----------
    '/fs/move': { post: { tags: ['fs'], summary: '移动文件或目录（原子 rename；to 为目录时追加 basename；overwrite / dryRun / Idempotency-Key）', security: bearer, requestBody: body(obj({ from: { type: 'string', description: '源绝对路径' }, to: { type: 'string', description: '目标绝对路径（目录则追加 basename）' }, overwrite: { type: 'boolean' }, dryRun: { type: 'boolean' } }, ['from', 'to'])), responses: { 200: ok('data: {from, path, moved?, dryRun?}'), 400: err('路径非绝对 / 目标父目录不存在'), 403: err('FORBIDDEN'), 404: err('NOT_FOUND'), 409: err('ALREADY_EXISTS') } } },
    '/fs/copy': { post: { tags: ['fs'], summary: '拷贝文件或目录（递归；语义同 /fs/move）', security: bearer, requestBody: body(obj({ from: { type: 'string' }, to: { type: 'string' }, overwrite: { type: 'boolean' }, dryRun: { type: 'boolean' } }, ['from', 'to'])), responses: { 200: ok('data: {from, path, size?, dryRun?}'), 400: err(), 404: err(), 409: err() } } },
    '/fs/rename': { post: { tags: ['fs'], summary: '同目录重命名（name 不含路径分隔符；同名 409；dryRun / Idempotency-Key）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, name: { type: 'string' }, dryRun: { type: 'boolean' } }, ['path', 'name'])), responses: { 200: ok('data: {from, path, renamed}'), 400: err(), 403: err(), 404: err(), 409: err() } } },
    '/fs/stat': { get: { tags: ['fs'], summary: '单文件/目录元数据（size/mtime/ctime/atime/mode/type/symlink；文件含 sha256 与 etag）', security: bearer, parameters: [{ name: 'path', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: ok(), 400: err(), 404: err() } } },
    '/fs/tree': { get: { tags: ['fs'], summary: '递归列目录（depth/glob/type/since 过滤 + cursor 游标分页；limit 缺省 1000 上限 10000）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'depth', in: 'query', required: false, schema: { type: 'integer', minimum: 0, maximum: 64 } },
      { name: 'glob', in: 'query', required: false, schema: { type: 'string' }, description: '文件名 glob（* ? **）' },
      { name: 'type', in: 'query', required: false, schema: { type: 'string', enum: ['dir', 'file', 'link'] } },
      { name: 'since', in: 'query', required: false, schema: { type: 'integer' }, description: 'mtime ≥ since（epoch ms）' },
      { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 10000 } },
      { name: 'cursor', in: 'query', required: false, schema: { type: 'string' } },
    ], responses: { 200: ok('data: {path, entries, total, truncated, nextCursor?, limit}'), 400: err() } } },
    '/fs/edit': { post: { tags: ['fs'], summary: 'search+replace 局部修改（UTF-8 文本，search 为字面量；0 次 409 / 多次且 all:false 409 / 二进制 415）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, search: { type: 'string' }, replace: { type: 'string' }, all: { type: 'boolean', description: '缺省 true' }, dryRun: { type: 'boolean' } }, ['path', 'search', 'replace'])), responses: { 200: ok('data: {path, replacements, size, dryRun?}'), 400: err(), 404: err(), 409: err('SEARCH_NOT_FOUND / AMBIGUOUS_MATCH'), 415: err('NOT_TEXT_FILE') } } },
    '/fs/patch': { post: { tags: ['fs'], summary: '应用 unified diff（逐 hunk 上下文校验；不匹配 422 且不落盘）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, diff: { type: 'string' }, dryRun: { type: 'boolean' } }, ['path', 'diff'])), responses: { 200: ok('data: {path, hunks, size, dryRun?}'), 400: err('PARSE_FAILED'), 404: err(), 415: err(), 422: err('PATCH_CONTEXT_MISMATCH') } } },
    '/fs/append': { post: { tags: ['fs'], summary: '追加写文本（日志场景；createDirs 自动建父目录）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, content: { type: 'string' }, createDirs: { type: 'boolean' }, dryRun: { type: 'boolean' } }, ['path', 'content'])), responses: { 200: ok('data: {path, size, appended, dryRun?}'), 400: err(), 403: err() } } },
    '/fs/write': { post: { tags: ['fs'], summary: '条件整文件写（ifMatch 传 /fs/stat 的 etag 做乐观并发；不匹配 412 PRECONDITION_FAILED）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, content: { type: 'string' }, ifMatch: { type: 'string', description: '期望的当前 ETag（"hex"）' }, createDirs: { type: 'boolean' } }, ['path', 'content'])), responses: { 200: ok('data: {path, size, sha256, etag}'), 400: err(), 403: err(), 412: err('PRECONDITION_FAILED') } } },
    '/fs/batch': { post: { tags: ['fs'], summary: '批量 move/copy/delete/upload（≤100 条，逐条结构化 results；单条失败不影响其余）', security: bearer, requestBody: body(obj({ operations: { type: 'array', items: { type: 'object', description: 'move/copy: {op,from,to,overwrite?}；delete: {op,path}；upload: {op,path,content?/contentBase64?,overwrite?,createDirs?,dryRun?}（upload 单条 ≤1MiB、单批总和 ≤10MiB）', properties: { op: { type: 'string', enum: ['move', 'copy', 'delete', 'upload'] }, from: { type: 'string' }, to: { type: 'string' }, path: { type: 'string' }, content: { type: 'string', description: 'upload 文本内容（与 contentBase64 二选一）' }, contentBase64: { type: 'string', description: 'upload Base64 内容（与 content 二选一）' }, overwrite: { type: 'boolean' }, createDirs: { type: 'boolean' }, dryRun: { type: 'boolean' } } } }, dryRun: { type: 'boolean' } }, ['operations'])), responses: { 200: ok('data: {total, succeeded, failed, results}'), 400: err('operations 为空或超 100 条') } } },
    '/fs/archive': { post: { tags: ['fs'], summary: '服务端打包目录 zip/tar.gz（归档落在目录旁，配合 /fs/download 下载）', security: bearer, requestBody: body(obj({ path: { type: 'string' }, format: { type: 'string', enum: ['zip', 'tar.gz'] }, name: { type: 'string' } }, ['path'])), responses: { 200: ok('data: {path, name, format, size, entries}'), 400: err('format 非法 / 非目录'), 403: err(), 409: err('同名归档已存在') } } },
    '/fs/head': { get: { tags: ['fs'], summary: '读文件前 N 字节（二进制安全；bytes 缺省 8192 上限 8MiB；X-Range-* 头标注区间）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'bytes', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
    ], responses: { 200: { description: 'application/octet-stream' }, 400: err(), 404: err() } } },
    '/fs/tail': { get: { tags: ['fs'], summary: '读文件后 N 字节（二进制安全；参数与响应同 /fs/head）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' } },
      { name: 'bytes', in: 'query', required: false, schema: { type: 'integer', minimum: 1 } },
    ], responses: { 200: { description: 'application/octet-stream' }, 400: err(), 404: err() } } },

    '/sessions/{id}/files': {
      get: { tags: ['files'], summary: '会话工作区目录列表（?path= 相对路径）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      post: { tags: ['files'], summary: '上传文件到会话工作区（multipart 或原始流 ?filename=）', security: bearer, parameters: [idParam], requestBody: { content: { 'multipart/form-data': { schema: { type: 'object' } }, 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } }, responses: { 200: ok() } },
    },
    '/sessions/{id}/files/download': { get: { tags: ['files'], summary: '下载会话工作区文件（?path=&inline=1）', security: bearer, parameters: [idParam], responses: { 200: { description: 'file stream' } } } },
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
    '/skills/{name}/body': { get: { tags: ['skills'], summary: 'SKILL.md 原始全文', security: bearer, parameters: [nameParam], responses: { 200: { description: 'markdown' } } } },
    '/skills/{name}/archive': { get: { tags: ['skills'], summary: '技能目录归档 (.tgz)', security: bearer, parameters: [nameParam], responses: { 200: { description: 'gzip' } } } },

    '/sessions/{id}/questions': { get: { tags: ['questions'], summary: '挂起的提问/授权批次', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/questions': { get: { tags: ['questions'], summary: '全局挂起批次（附加能力）', security: bearer, responses: { 200: ok() } } },
    '/sessions/{id}/answers': { post: { tags: ['questions'], summary: '答复批次（{action,...} 或 dsh 风格 {answers:[...]}）', security: bearer, parameters: [idParam], requestBody: body(obj()), responses: { 200: ok(), 404: err('not found'), 409: err('no pending question') } } },

    '/settings/api-keys': { get: { tags: ['keys'], summary: 'API Key 管理页（公开）', security: [], responses: { 200: { description: 'text/html' } } } },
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
      put: {
        tags: ['keys'], summary: 'dsh 兼容旧端点：改服务端口/监听范围（写入 config.json，重启后生效；fixedPort=0 → 501 NOT_SUPPORTED，launchd 托管无法经接口停止）', security: bearer,
        requestBody: body(obj({ fixedPort: { type: 'integer', description: '1024-65535 的整数，或 0（停止服务——本宿主恒 501）' }, bindIp: { type: 'string', enum: ['127.0.0.1', '0.0.0.0'] } })),
        responses: { 200: ok('serviceState + requiresRestart + message'), 400: err('fixedPort 越界 / bindIp 非法 / 空 body'), 501: err('NOT_SUPPORTED（0=停止）'), 500: err('SERVICE_START_FAILED（写盘失败）') },
      },
    },
    '/api-keys/service/start': { post: { tags: ['keys'], summary: '启动服务（ZCode 由 launchd 托管且已运行 → 恒 501 SERVICE_PROCESS_MANAGED）', security: bearer, responses: { 501: err('service process managed by launchd') } } },
    '/api-keys/service/stop': { post: { tags: ['keys'], summary: '停止服务（同上恒 501；停止请用 launchctl bootout）', security: bearer, responses: { 501: err('service process managed by launchd') } } },
    // 共享路由的声明与路由代码同源（server/shared、server/onenat-relay），兄弟插件间逐字一致
    ...modelConfigPaths({ ok, err, body, obj, security: bearer }),
    ...sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam }),
    ...onenatRelayPaths({ ok, err, body, obj, security: bearer }),
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'zcode-web-service',
      version,
      description: '把 ZCode 能力开放为 HTTP + SSE API：会话、流式对话、OpenAI 兼容、工作区、模型、文件、技能、提问桥、密钥管理。接口形状对齐 dsh-web-service。',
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
      { name: 'models' }, { name: 'model-config' }, { name: 'plugins' }, { name: 'onenat-relay' },
      { name: 'fs' }, { name: 'files' }, { name: 'skills' },
      { name: 'questions' }, { name: 'keys' },
    ],
    paths,
  }
}