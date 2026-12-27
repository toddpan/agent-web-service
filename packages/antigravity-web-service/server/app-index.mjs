// app-index.mjs — 把 API 创建的会话登记进 ZCode APP 的任务索引（~/.zcode/v2/tasks-index.sqlite）。
//
// 背景：APP 侧栏「项目 → 任务」树读 tasks-index.sqlite，由 APP 进程维护；app-server 通道
// 只写会话库（~/.zcode/cli/db/db.sqlite），因此 API 会话默认不出现在项目节点下。本模块把
// 已落库的会话按 APP 的记录格式补登记进 tasks-index，使其显示在对应项目节点下。
//
// 风险控制：tasks-index 是 APP 私有库（schema 随版本演进）。写入前自动 .backup 到服务数据
// 目录 backups/（保留最近 5 份）；任何 schema 不匹配都会让 sqlite 报错并原样抛出，绝不猜字段。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { existsSync, readdirSync, unlinkSync } from 'node:fs'

const exec = promisify(execFile)

const q = s => "'" + String(s ?? '').replace(/'/g, "''") + "'"

export class AppTaskIndex {
  /**
   * @param {object} opts
   * @param {string} opts.taskIndexPath  APP 任务索引库（默认 ~/.zcode/v2/tasks-index.sqlite）
   * @param {string} opts.cliDbPath      CLI 会话库（默认 ~/.zcode/cli/db/db.sqlite）
   * @param {string} opts.sqliteBin      sqlite3 可执行文件
   * @param {string} opts.backupDir      写前备份目录（<dataDir>/backups）
   * @param {Function} opts.log          (level, msg) => void
   */
  constructor(opts = {}) {
    this.taskIndexPath = opts.taskIndexPath || path.join(os.homedir(), '.zcode', 'v2', 'tasks-index.sqlite')
    this.cliDbPath = opts.cliDbPath || path.join(os.homedir(), '.zcode', 'cli', 'db', 'db.sqlite')
    this.sqliteBin = opts.sqliteBin || 'sqlite3'
    this.backupDir = opts.backupDir
    this.log = opts.log || (() => {})
  }

  async #sql(db, sql) {
    const { stdout } = await exec(this.sqliteBin, [db, `PRAGMA busy_timeout=5000;\n${sql}`], { timeout: 15000 })
    return stdout
  }

  async #rows(db, sql) {
    const { stdout } = await exec(this.sqliteBin, [db, '-json', `PRAGMA busy_timeout=5000;\n${sql}`], { timeout: 15000 })
    const text = stdout.trim()
    return text ? JSON.parse(text) : []
  }

  #assertDbs() {
    const missing = []
    if (!existsSync(this.cliDbPath)) missing.push(`cli db not found: ${this.cliDbPath}`)
    if (!existsSync(this.taskIndexPath)) missing.push(`app task index not found: ${this.taskIndexPath} (open the ZCode APP once to create it)`)
    if (missing.length) { const e = new Error(missing.join('; ')); e.code = 'APP_INDEX_UNAVAILABLE'; throw e }
  }

  /** 写前备份，滚动保留最近 keep 份 */
  async #backup(keep = 5) {
    if (!this.backupDir) return
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const dst = path.join(this.backupDir, `tasks-index-${stamp}.sqlite`)
    await exec(this.sqliteBin, [this.taskIndexPath, `.backup '${dst.replace(/'/g, "''")}'`], { timeout: 15000 })
    const olds = readdirSync(this.backupDir).filter(f => f.startsWith('tasks-index-') && f.endsWith('.sqlite')).sort()
    while (olds.length > keep) unlinkSync(path.join(this.backupDir, olds.shift()))
    this.log('info', `app-index backup: ${dst}`)
  }

  /** 从 CLI 会话库读会话真值（须已发过消息落库） */
  async readCliSession(sessionId) {
    const rows = await this.#rows(this.cliDbPath,
      `SELECT id, directory, title, time_created, time_updated, last_outcome, title_source, permission
       FROM session WHERE id = ${q(sessionId)} LIMIT 1`)
    return rows[0] || null
  }

  /** 目录 → 项目节点（projects/project_roots）；目录尚无节点时新建，返回 projectId 与是否新建 */
  async resolveProject(directory) {
    const found = await this.#rows(this.taskIndexPath,
      `SELECT pr.project_id AS projectId FROM project_roots pr
       JOIN projects p ON p.project_id = pr.project_id AND p.deleted = 0
       WHERE pr.root_path = ${q(directory)}
       ORDER BY pr.is_primary DESC LIMIT 1`)
    if (found[0]?.projectId) return { projectId: found[0].projectId, created: false }

    const now = Date.now()
    const projectId = randomUUID()
    const name = path.basename(directory) || directory
    const maxPos = await this.#rows(this.taskIndexPath, `SELECT IFNULL(MAX(position), -1) AS m FROM projects WHERE host_id='local' AND deleted=0`)
    const position = (Number(maxPos[0]?.m) ?? -1) + 1
    await this.#backup()
    await this.#sql(this.taskIndexPath,
      `BEGIN;
       INSERT INTO projects (project_id, host_id, name, name_overridden, position, pinned, pinned_at, deleted, deleted_at, created_at, updated_at)
       VALUES (${q(projectId)}, 'local', ${q(name)}, 0, ${position}, 0, NULL, 0, NULL, ${now}, ${now});
       INSERT INTO project_roots (project_id, host_id, root_path, position, is_primary)
       VALUES (${q(projectId)}, 'local', ${q(directory)}, 0, 1);
       COMMIT;`)
    this.log('info', `app-index created project node "${name}" (${projectId}) for ${directory}`)
    return { projectId, created: true }
  }

  /** 把会话登记（或幂等刷新）进任务索引，挂在其 cwd 对应的项目节点下 */
  async registerSession(sessionId) {
    this.#assertDbs()
    const s = await this.readCliSession(sessionId)
    if (!s) { const e = new Error('session not found in CLI db (it must have at least one message before registering)'); e.code = 'SESSION_NOT_PERSISTED'; throw e }

    const title = s.title || 'Untitled Session'
    let mode = 'build'
    try { mode = JSON.parse(s.permission || '{}').mode || 'build' } catch { /* keep default */ }
    const { projectId, created: projectCreated } = await this.resolveProject(s.directory)

    const meta = JSON.stringify({
      taskId: s.id, title, workspacePath: s.directory,
      createdAt: s.time_created, updatedAt: s.time_updated,
      mode, status: s.last_outcome || '', titleOverridden: false,
      registeredBy: 'antigravity-web-service',
    })
    await this.#backup()
    await this.#sql(this.taskIndexPath,
      `INSERT OR REPLACE INTO tasks
       (workspace_key, workspace_path, workspace_identity, task_id, title, task_status, provider, mode, model,
        migration_source, forked_from_task_id, created_at, updated_at, unread_at, last_unread_at,
        pinned, archived, deleted, title_overridden, meta_json, searchable_text,
        cron_automation_id, off_peak_task_id, host_id, root_path, project_id,
        execution_directories, sort_order, cli_title, handoff_pending, cli_title_source,
        cli_created_at, cli_updated_at, cli_last_outcome, cli_deleted)
       VALUES (
        ${q(s.directory)}, ${q(s.directory)}, '', ${q(s.id)}, ${q(title)}, ${q(s.last_outcome || '')}, 'glm', ${q(mode)}, '',
        '', '', ${s.time_created}, ${s.time_updated}, NULL, 0,
        0, 0, 0, 0, ${q(meta)}, '',
        '', '', 'local', ${q(s.directory)}, ${q(projectId)},
        '', '', ${q(title)}, 0, ${q(s.title_source || '')},
        ${s.time_created}, ${s.time_updated}, ${q(s.last_outcome || '')}, 0);`)

    this.log('info', `app-index registered ${s.id} -> project ${projectId} (${s.directory})`)
    return {
      sessionId: s.id, title, workspacePath: s.directory, projectId,
      projectCreated, registered: true, taskIndexPath: this.taskIndexPath,
    }
  }

  /** 从任务索引摘除该会话（不动 CLI 会话库，历史仍可 resume） */
  async unregisterSession(sessionId) {
    this.#assertDbs()
    await this.#backup()
    await this.#sql(this.taskIndexPath, `DELETE FROM tasks WHERE task_id = ${q(sessionId)};`)
    this.log('info', `app-index unregistered ${sessionId}`)
    return { sessionId, registered: false, taskIndexPath: this.taskIndexPath }
  }

  /** 当前登记状态 */
  async getSessionRegistration(sessionId) {
    if (!existsSync(this.taskIndexPath)) return { registered: false, taskIndexPath: this.taskIndexPath }
    const rows = await this.#rows(this.taskIndexPath,
      `SELECT t.task_id, t.title, t.project_id AS projectId, p.name AS projectName, t.created_at, t.updated_at
       FROM tasks t LEFT JOIN projects p ON p.project_id = t.project_id
       WHERE t.task_id = ${q(sessionId)} LIMIT 1`)
    if (!rows[0]) return { registered: false, taskIndexPath: this.taskIndexPath }
    return { registered: true, ...rows[0], taskIndexPath: this.taskIndexPath }
  }
}
