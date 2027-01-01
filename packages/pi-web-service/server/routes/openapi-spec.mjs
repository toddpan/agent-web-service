// openapi-spec.mjs — OpenAPI 3.0 规范（路径与摘要对齐 dsh-web-service openapi.ts）
// 契约 3.5：每个家族操作声明的响应码集合必须与 packages/web-service-contract 的
// contract/openapi-responses.json operations 表逐条相等（hostSpecific 三条如实声明）；
// 共享路由（/model-config/*、/sessions/{id}/system-prompt、/onenat-relay/*）的声明一律
// 由共享模块生成（...modelConfigPaths / ...sessionSystemPromptPaths / ...onenatRelayPaths），不手写。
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
    '/system/status': { get: { tags: ['system'], summary: '服务与引擎状态（含 capabilities 家族扩展位）', security: bearer, responses: { 200: ok() } } },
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
        tags: ['sessions'], summary: '创建会话（spawn 新的 pi --mode rpc 子进程）', security: bearer,
        requestBody: body(obj({
          cwd: { type: 'string', description: '工作目录（必填，或 workspacePath/workspaceId）' },
          title: { type: 'string' }, mode: { type: 'string', enum: [...MODES], description: '工具白名单模式' },
          permission: { type: 'string', description: 'dsh 风格别名：workspace-write/danger-full-access/read-only' },
          provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string', enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], description: 'pi thinking 级别' },
          sessionId: { type: 'string', description: '自定义会话 ID（sess_ 前缀），或传既有 id/磁盘会话 id 以恢复' },
          teamMode: { type: 'boolean', description: '团队协作模式（3.2；pi 恒不支持，回 {supported:false}）' },
          systemPrompt: { type: 'string', description: "会话级追加系统提示（3.1，先校验再建会话；'' 与未提供等价）" },
          appendSystemPrompt: { type: 'string', description: 'systemPrompt 的等价别名；二者同时提供且值不同 → 400' },
        })),
        responses: { 201: ok('data 含 systemPrompt/systemPromptApplied；入参带 teamMode 时回 data.teamMode'), 400: err('bad request / SYSTEM_PROMPT_*') },
      },
    },
    '/sessions/{id}': {
      get: { tags: ['sessions'], summary: '会话详情（恒带 teamMode 与 systemPrompt 元数据）', security: bearer, parameters: [idParam], responses: { 200: ok(), 404: err('not found') } },
      put: {
        tags: ['sessions'], summary: '修改会话（标题/模型/thinking 级别/权限模式；权限模式切换会自动重启会话进程）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ title: { type: 'string' }, provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' }, agentPreset: { type: 'string' }, teamMode: { type: 'boolean', description: '3.2；pi 恒回 {supported:false, applied:false, reason:"host-not-supported"}' } })),
        responses: { 200: ok() },
      },
      delete: { tags: ['sessions'], summary: '关闭会话（子进程退出；pi 磁盘会话保留；连带清理会话级 systemPrompt）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
    },
    '/sessions/{id}/history': { get: { tags: ['sessions'], summary: '会话历史消息（?maxMessages=&beforeSeq=）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/stats': { get: { tags: ['sessions'], summary: '会话统计（轮次/token 账本；pi 侧尽力而为字段置 0）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/todos': { get: { tags: ['sessions'], summary: '任务清单（pi 无 todo 运行时：恒为空列表）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/skills': { get: { tags: ['sessions'], summary: '会话作用域技能目录（?root=user|agents|project|custom）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/permission': {
      get: { tags: ['sessions'], summary: '读取运行权限（工具白名单模式）', security: bearer, parameters: [idParam], responses: { 200: ok() } },
      put: { tags: ['sessions'], summary: '切换运行权限（preset，支持 dsh 别名；active 会话自动重启进程恢复）', security: bearer, parameters: [idParam], requestBody: body(obj({ preset: { type: 'string' } }, ['preset'])), responses: { 200: ok() } },
    },
    '/sessions/{id}/goal': {
      get: { tags: ['sessions'], summary: '读取长期目标（pi 无目标运行时：已知会话恒 null；未知会话 409）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE') } },
      post: {
        tags: ['sessions'], summary: '创建长期目标（pi 无目标运行时：校验后恒 501 SERVICE_UNAVAILABLE）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ objective: { type: 'string' } }, ['objective'])),
        responses: { 400: err('objective 缺失'), 501: err('SERVICE_UNAVAILABLE：goals service unavailable on this host') },
      },
      put: {
        tags: ['sessions'], summary: '目标生命周期（pi 无目标运行时：action 校验后恒 501 SERVICE_UNAVAILABLE）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ action: { type: 'string' }, objective: { type: 'string' } }, ['action'])),
        responses: { 400: err('action 非法 / objective 缺失'), 501: err('SERVICE_UNAVAILABLE：goals service unavailable on this host') },
      },
    },
    '/sessions/{id}/plan': {
      get: { tags: ['sessions'], summary: '计划模式状态（pi 无 plan 叠加模式：已知会话恒 false；未知会话 409；只读规划可用 read-only 模式）', security: bearer, parameters: [idParam], responses: { 200: ok(), 409: err('SESSION_NOT_LIVE') } },
      put: {
        tags: ['sessions'], summary: '进入/退出计划模式（pi 无叠加模式：回显入参 + supported:false 文档化降级）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ active: { type: 'boolean' } }, ['active'])),
        responses: { 200: ok('active 回显；pi 无叠加模式时 supported:false + note'), 400: err('active 必须为 boolean'), 409: err('SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/compact': {
      post: {
        tags: ['sessions'], summary: '手动压缩会话历史（pi compact 同步执行，完成后返回；customInstructions 透传）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ instructions: { type: 'string', description: '压缩提示词（可选）' } })),
        responses: { 200: ok('compacted: true, state: completed'), 409: err('COMPACTION_BUSY / SESSION_NOT_LIVE') },
      },
    },
    '/sessions/{id}/cancel': { post: { tags: ['sessions'], summary: '取消当前轮次（pi abort）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/sessions/{id}/app-registration': {
      get: { tags: ['sessions'], summary: 'APP 任务索引登记状态（pi-web-service 无 APP 索引：恒 501 DISABLED）', security: bearer, parameters: [idParam], responses: { 501: err('DISABLED') } },
      put: { tags: ['sessions'], summary: '登记到 APP 任务索引（pi-web-service 无 APP 索引：恒 501 DISABLED）', security: bearer, parameters: [idParam], responses: { 501: err('DISABLED') } },
      delete: { tags: ['sessions'], summary: '从 APP 任务索引摘除（pi-web-service 无 APP 索引：恒 501 DISABLED）', security: bearer, parameters: [idParam], responses: { 501: err('DISABLED') } },
    },

    '/sessions/{id}/prompt': {
      post: {
        tags: ['streaming'], summary: '同步对话（等本轮 pi agent_settled 结束后一次性返回；停滞看门狗语义）', security: bearer, parameters: [idParam],
        requestBody: body(obj({
          prompt: { type: 'string' },
          images: { type: 'array', items: { type: 'object' }, description: 'pi images（data URL）' },
          timeoutMs: { type: 'number', description: '停滞间隔（无事件上限毫秒），默认 cfg.promptTimeoutMs' },
        }), ['prompt']),
        responses: { 200: ok('content/reasoning/usage/resultType/durationMs/toolCalls'), 400: err('bad request') },
      },
    },
    '/sessions/{id}/prompt-stream': {
      post: {
        tags: ['streaming'], summary: 'SSE 流式对话（connected/delta/reasoning/tool_call/tool_result/usage/turn_end/done）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ prompt: { type: 'string' }, images: { type: 'array', items: { type: 'object' } }, timeoutMs: { type: 'number' } }), ['prompt']),
        responses: { 200: { description: 'text/event-stream' } },
      },
    },
    '/sessions/{id}/events': { get: { tags: ['streaming'], summary: 'SSE 事件广播（?afterSeq= 断线续传；?live=false JSON 内存重放）', security: bearer, parameters: [idParam, { name: 'afterSeq', in: 'query', schema: { type: 'integer' } }, { name: 'live', in: 'query', schema: { type: 'string' } }], responses: { 200: { description: 'text/event-stream' } } } },
    '/chat/completions': {
      post: {
        tags: ['streaming'], summary: 'OpenAI 兼容（sessionId 复用服务会话；cwd 新建）；流式/非流式', security: bearer,
        requestBody: body(obj({
          messages: { type: 'array', items: { type: 'object' } },
          model: { type: 'string', description: 'provider/model' },
          stream: { type: 'boolean' }, cwd: { type: 'string' }, sessionId: { type: 'string' }, timeoutMs: { type: 'number' },
        }), ['messages']),
        responses: { 200: ok(), 400: err('bad request') },
      },
    },

    '/models': { get: { tags: ['models'], summary: 'pi 模型目录（get_available_models；data 含 teamModeSupported，3.2）', security: bearer, responses: { 200: ok() } } },
    '/models/default': {
      get: { tags: ['models'], summary: '默认模型（目录会话视角的当前选择；服务 defaultModel 覆写优先）', security: bearer, responses: { 200: ok() } },
      put: { tags: ['models'], summary: '设置默认模型（写入服务配置 config.json；影响之后创建的会话，pi 自身默认不经本服务修改）', security: bearer, requestBody: body(obj({ provider: { type: 'string' }, model: { type: 'string' } })), responses: { 200: ok(), 400: err("Missing required fields 'provider' and 'model'"), 500: err('config 写盘失败') } },
    },
    '/providers': { get: { tags: ['models'], summary: '提供方列表', security: bearer, responses: { 200: ok() } } },
    '/presets': { get: { tags: ['models'], summary: 'pi 无 agentPresets（空列表）', security: bearer, responses: { 200: ok() } } },
    '/settings': { get: { tags: ['models'], summary: '服务设置视图', security: bearer, responses: { 200: ok() } } },
    '/settings/{namespace}': { patch: { tags: ['models'], summary: '更新服务设置（web-service 命名空间安全子集）', security: bearer, parameters: [nameParam], requestBody: body(obj()), responses: { 200: ok() } } },

    // ---------- fs（参数声明与 dsh 逐项一致，契约 3.5）----------

    '/fs/list': { get: { tags: ['fs'], summary: '目录列表（绝对路径；缺省只返回目录，all=1/files=1 含文件，上限 2000 条）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: false, schema: { type: 'string' }, description: '要浏览的绝对路径；缺省为用户主目录' },
      { name: 'all', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 同时包含文件与子目录；缺省只返回目录' },
      { name: 'files', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: 'all 的等价旧别名，1 = 包含文件' },
    ], responses: { 200: ok(), 400: err('path 非绝对路径') } } },
    '/fs/download': { get: { tags: ['fs'], summary: '下载/内联预览绝对路径文件（inline=1 时 Content-Disposition 为 inline；支持字节区间读）', security: bearer, parameters: [
      { name: 'path', in: 'query', required: true, schema: { type: 'string' }, description: '文件的绝对路径' },
      { name: 'inline', in: 'query', required: false, schema: { type: 'string', enum: ['0', '1'] }, description: '1 = 内联预览（不触发下载）' },
      { name: 'offset', in: 'query', required: false, schema: { type: 'integer', minimum: 0 }, description: '起始字节（与 length 搭配做区间读）' },
      { name: 'length', in: 'query', required: false, schema: { type: 'integer', minimum: 1 }, description: '区间字节数；缺省读到文件尾' },
    ], responses: { 200: { description: 'file stream' }, 206: { description: 'Range 区间读（附 Content-Range）' }, 400: err('path 缺失/相对路径/指向目录'), 404: err('not found'), 416: err('RANGE_NOT_SATISFIABLE：区间越界') } } },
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

    // ---------- 会话工作区文件（含 dsh 0.9.x 分片上传）----------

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

    // ---------- 技能 ----------

    '/skills': {
      get: { tags: ['skills'], summary: '技能目录（?root=&cwd=&search=）', security: bearer, responses: { 200: ok() } },
      post: { tags: ['skills'], summary: '新建技能目录（JSON frontmatter 校验，或 multipart 压缩包安装）', security: bearer, requestBody: { content: { 'application/json': { schema: { type: 'object' } }, 'multipart/form-data': { schema: { type: 'object' } } } }, responses: { 200: ok() } },
    },
    '/skills/{name}': {
      get: { tags: ['skills'], summary: '技能详情（含全文）', security: bearer, parameters: [nameParam], responses: { 200: ok(), 404: err('not found') } },
      put: { tags: ['skills'], summary: '更新技能 frontmatter/正文', security: bearer, parameters: [nameParam], requestBody: body(obj()), responses: { 200: ok() } },
      delete: { tags: ['skills'], summary: '删除技能目录', security: bearer, parameters: [nameParam], responses: { 200: ok() } },
    },
    '/skills/{name}/body': { get: { tags: ['skills'], summary: 'SKILL.md 原始全文（text/markdown + attachment）', security: bearer, parameters: [nameParam], responses: { 200: { description: 'markdown' } } } },
    '/skills/{name}/archive': { get: { tags: ['skills'], summary: '技能目录归档 (.tgz)', security: bearer, parameters: [nameParam], responses: { 200: { description: 'gzip' } } } },

    // ---------- 提问桥 ----------

    '/sessions/{id}/questions': { get: { tags: ['questions'], summary: '挂起的 pi 扩展 UI 请求批次（source 恒 rest-bridge，3.3）', security: bearer, parameters: [idParam], responses: { 200: ok() } } },
    '/questions': { get: { tags: ['questions'], summary: '全局挂起批次（控制台轮询；附加能力）', security: bearer, responses: { 200: ok() } } },
    '/sessions/{id}/answers': {
      post: {
        tags: ['questions'], summary: '提交答复（{action} 或 {answers:[{selected[],custom?}]}，均可选 batchId）', security: bearer, parameters: [idParam],
        requestBody: body(obj({ batchId: { type: 'string' }, action: { type: 'string' }, answers: { type: 'array', items: { type: 'object' } } })),
        responses: { 200: ok('data.answered = 答复条数'), 404: err('batchId 不存在'), 409: err('NO_PENDING_QUESTION') },
      },
    },

    // ---------- API Key 管理面 ----------

    '/settings/api-keys': { get: { tags: ['api-keys'], summary: 'Key 管理设置页（公开 HTML，仅本机回环）', security: [], responses: { 200: { description: 'text/html' } } } },
    '/api-keys': {
      get: { tags: ['api-keys'], summary: 'Key 列表（管理面）', security: bearer, parameters: [{ name: 'includeRevoked', in: 'query', schema: { type: 'string' } }], responses: { 200: ok(), 401: err('数据面鉴权开启时无 Key 访问管理面') } },
      post: { tags: ['api-keys'], summary: '新建 Key', security: bearer, requestBody: body(obj({ name: { type: 'string' }, note: { type: 'string' }, expiresInDays: { type: 'number' }, plaintext: { type: 'string' } })), responses: { 201: ok() } },
    },
    '/api-keys/{id}': {
      patch: { tags: ['api-keys'], summary: '改名/备注/过期', security: bearer, parameters: [keyIdParam], requestBody: body(obj({ name: { type: 'string' }, note: { type: 'string' }, expiresAt: { type: 'number', nullable: true } })), responses: { 200: ok() } },
      delete: { tags: ['api-keys'], summary: '删除已吊销 Key', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } },
    },
    '/api-keys/{id}/rotate': { post: { tags: ['api-keys'], summary: '轮换', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/{id}/reveal': { post: { tags: ['api-keys'], summary: '取回明文', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/{id}/revoke': { post: { tags: ['api-keys'], summary: '吊销', security: bearer, parameters: [keyIdParam], responses: { 200: ok() } } },
    '/api-keys/auth': {
      get: { tags: ['api-keys'], summary: '鉴权状态', security: bearer, responses: { 200: ok() } },
      put: { tags: ['api-keys'], summary: '开/关鉴权（关闭需 confirm:"disable-auth"）', security: bearer, requestBody: body(obj({ enabled: { type: 'boolean' }, confirm: { type: 'string' } }, ['enabled'])), responses: { 200: ok() } },
    },
    '/api-keys/service': { get: { tags: ['api-keys'], summary: 'API 服务状态（端口为当前实际监听端口）', security: bearer, responses: { 200: ok() } } },
    '/api-keys/service/free-port': { get: { tags: ['api-keys'], summary: '建议空闲端口', security: bearer, responses: { 200: ok() } } },
    '/api-keys/port': {
      get: { tags: ['api-keys'], summary: '兼容 dsh 旧端点 = /api-keys/service', security: bearer, responses: { 200: ok() } },
      put: {
        tags: ['api-keys'], summary: '家族统一口径（契约 5.3）：改服务端口/监听范围只写 config.json 重启生效；fixedPort=0 → 501 NOT_SUPPORTED（launchd 托管无法经接口停止）', security: bearer,
        requestBody: body(obj({ fixedPort: { type: 'integer', description: '1024-65535 的整数，或 0（停止服务——本宿主恒 501）' }, bindIp: { type: 'string', enum: ['127.0.0.1', '0.0.0.0'] } })),
        responses: { 200: ok('serviceState + requiresRestart + message'), 400: err('fixedPort 越界 / bindIp 非法 / 空 body'), 501: err('NOT_SUPPORTED（0=停止）'), 500: err('SERVICE_START_FAILED（写盘失败）') },
      },
    },
    '/api-keys/service/start': { post: { tags: ['api-keys'], summary: 'launchd 托管：SERVICE_PROCESS_MANAGED', security: bearer, responses: { 501: err('managed by launchd') } } },
    '/api-keys/service/stop': { post: { tags: ['api-keys'], summary: 'launchd 托管：SERVICE_PROCESS_MANAGED', security: bearer, responses: { 501: err('managed by launchd') } } },

    '/plugins': { get: { tags: ['plugins'], summary: '本节点已装 pi 包清单（family=pi）', security: bearer, responses: { 200: ok() } } },

    // ---------- 旧一代 oneNat 直连隧道（pi 宿主私有，WorkBuddy 节点接入用；不在家族契约表内）----------

    '/onenat/status': { get: { tags: ['onenat'], summary: 'ONENAT 隧道状态（configured/managed/installed/running/phase/publicUrl/installProgress/settings）', security: bearer, responses: { 200: ok() } } },
    '/onenat/connect': {
      post: {
        tags: ['onenat'], summary: '连接：带 serverUrl/username/password/name 时直连 ONENAT 兜底（ensure），否则按受管配置启动（start）', security: bearer,
        requestBody: body(obj({ serverUrl: { type: 'string' }, username: { type: 'string' }, password: { type: 'string' }, name: { type: 'string' }, subdomain: { type: 'string' }, remotePort: { type: 'number' }, protocol: { type: 'string', enum: ['https', 'tcp'] }, autoStart: { type: 'boolean' } })),
        responses: { 200: ok(), 400: err('bad request') },
      },
    },
    '/onenat/managed': { post: { tags: ['onenat'], summary: '注入受管配置并启动（WorkBuddy provision：{config(YAML≤64KB), clientId, mappingId, tunnelId, …}）', security: bearer, requestBody: body(obj({ config: { type: 'string' }, clientId: { type: 'string' }, mappingId: { type: 'string' }, tunnelId: { type: 'string' }, serverUrl: { type: 'string' }, name: { type: 'string' }, protocol: { type: 'string' }, subdomain: { type: 'string' }, remotePort: { type: 'number' } }, ['config', 'clientId', 'mappingId', 'tunnelId'])), responses: { 200: ok(), 400: err('bad request') } } },
    '/onenat/remote-state': { post: { tags: ['onenat'], summary: '以服务端权威状态更新远端在线视图（{online, public_url?, error?}；不虚构公网 URL）', security: bearer, requestBody: body(obj({ online: { type: 'boolean' }, public_url: { type: 'string' }, error: { type: 'string' } })), responses: { 200: ok() } } },
    '/onenat/start': { post: { tags: ['onenat'], summary: '按已保存受管配置启动客户端', security: bearer, responses: { 200: ok(), 400: err('not managed') } } },
    '/onenat/stop': { post: { tags: ['onenat'], summary: '停止 ONENAT 客户端', security: bearer, responses: { 200: ok() } } },
    '/onenat/update': { get: { tags: ['onenat'], summary: '检查 onenat-client 新版本（GitHub Releases）', security: bearer, responses: { 200: ok('installed/current/latest/updateAvailable') } } },
    '/onenat/install': { post: { tags: ['onenat'], summary: '下载/校验/安装客户端（{force:true} 强制重装；不启动进程）', security: bearer, requestBody: body(obj({ force: { type: 'boolean' } })), responses: { 200: ok(), 400: err('download failed') } } },
    '/onenat/upgrade': { post: { tags: ['onenat'], summary: '升级到最新 release（失败时旧进程照常恢复）', security: bearer, requestBody: body(obj({ force: { type: 'boolean' } })), responses: { 200: ok(), 400: err('upgrade failed') } } },
    '/onenat/logs': { get: { tags: ['onenat'], summary: '客户端最近输出（已脱敏，≤80 行）', security: bearer, responses: { 200: ok('lines[]') } } },


    // 共享路由的声明与路由代码同源（server/shared、server/onenat-relay），兄弟插件间逐字一致
    ...modelConfigPaths({ ok, err, body, obj, security: bearer }),
    ...sessionSystemPromptPaths({ ok, err, body, obj, security: bearer, idParam }),
    ...onenatRelayPaths({ ok, err, body, obj, security: bearer }),
  }

  return {
    openapi: '3.0.3',
    info: {
      title: 'pi-web-service',
      version,
      description: 'PI（pi --mode rpc）的 HTTP + SSE Web 服务封装；接口形状对齐 dsh/zcode-web-service（由 web-service-contract 一致性套件保证）。pi 差异：权限模式=工具白名单；会话级 systemPrompt 经 --append-system-prompt 重启生效；goal/todos/plan 为文档化降级位；事件流为进程内 ring（服务重启后从零）。',
    },
    servers: [{ url: `http://127.0.0.1:${cfg.port}${cfg.pathPrefix || '/api/v1'}` }],
    tags: [
      { name: 'system' }, { name: 'workspaces' }, { name: 'sessions' }, { name: 'streaming' },
      { name: 'models' }, { name: 'model-config' }, { name: 'onenat-relay' },
      { name: 'fs' }, { name: 'files' }, { name: 'skills' }, { name: 'questions' }, { name: 'api-keys' }, { name: 'plugins' }, { name: 'onenat' },
    ],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: 'API Key 或 X-API-Key 头' },
      },
      schemas: { Error: Error_ },
    },
  }
}
