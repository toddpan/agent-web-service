// routes/plugins.mjs — 本节点已装 ZCODE 插件清单（GET /plugins，形状对齐 dsh-web-service /plugins）
//
// 数据源（按序扫描、逐条读 plugin.json，去重取最新版本）：
//  1. ~/.zcode/cli/plugins/cache/<owner>/<name>/<version>/.zcode-plugin/plugin.json——ZCode 宿主插件管理器落盘清单（首选）
//  2. cfg.pluginDirs（服务配置 zcode.plugins.dirs，逗号分隔；可补 marketplace.json 之外的第三方安装位）
//  3. 与服务同级或上一级的 `.zcode-plugin/plugin.json`（以插件源仓库形态运行的兜底——marketplace.json source 指出的本地仓库）
//
// 每条带 `family:'zcode'`——控制台「从节点导入插件」用家族属性与目标 AGENT (DSH / ZCODE / 未来扩展) 做适用匹配。
// `sourcePath` 为节点上的绝对目录（含 .zcode-plugin/plugin.json 的装树根），供导入端在节点上打包。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { sendJson } from '../http.mjs'

const ZCODE_PLUGIN_ROOTS_PRIMARY = join(homedir(), '.zcode', 'cli', 'plugins', 'cache')

export function registerPluginRoutes(router, cfg) {
  const extraDirs = (cfg.pluginDirs || []).slice()

  router.get('/plugins', async (_req, res) => {
    try {
      // 同名去重：保留版本号最高的一条（消费端展示「插件」名录，不再按版本分列）
      const rank = (v) => String(v || '0').split(/[.\-+]/).map((n) => parseInt(n, 10) || 0)
      const newer = (a, b) => {
        const ra = rank(a), rb = rank(b)
        for (let i = 0; i < 4; i++) if ((ra[i] || 0) !== (rb[i] || 0)) return (ra[i] || 0) > (rb[i] || 0)
        return false // 相等 → 保留先入者
      }
      const byName = new Map()
      const push = (entry) => {
        if (!entry?.name) return
        const cur = byName.get(entry.name)
        if (cur) {
          if (newer(entry.version, cur.version)) byName.set(entry.name, entry) // 换新版本引用源
          return
        }
        byName.set(entry.name, entry)
      }

      // 1) 宿主缓存：cache/<owner>/<name>/<version>/.zcode-plugin/plugin.json
      try {
        for (const owner of safeRead(ZCODE_PLUGIN_ROOTS_PRIMARY)) {
          const ownerDir = join(ZCODE_PLUGIN_ROOTS_PRIMARY, owner)
          for (const name of safeRead(ownerDir)) {
            const nameDir = join(ownerDir, name)
            const versions = safeRead(nameDir).filter((v) => /^\d+\.\d+\.[^\/]+$/.test(v) || /^\d/.test(v))
            // 记录所有版本（消费端按需选择；多数场景取第一条即可）
            for (const version of versions) {
              const dir = join(nameDir, version)
              const manifest = readZcodePluginManifest(dir)
              if (!manifest) continue
              push({
                name: manifest.name || name,
                version: manifest.version || version,
                displayName: manifest.displayName,
                description: manifest.description,
                sourcePath: dir,
              })
            }
          }
        }
      } catch { /* 缓存目录不存在则跳过 */ }

      // 2) 配置的额外目录（每个是一条插件目录：直接读 .zcode-plugin/plugin.json）
      for (const dir of extraDirs) {
        if (!dir || !existsSync(dir)) continue
        const manifest = readZcodePluginManifest(dir)
        if (manifest) push({ name: manifest.name, version: manifest.version, displayName: manifest.displayName, description: manifest.description, sourcePath: dir })
      }

      // 3) 当前进程工作目录树上找插件源目录（以插件仓库形态运行时的兜底）
      const near = nearestZcodeManifest(process.cwd())
      const near2 = nearestZcodeManifest(dirname(new URL(import.meta.url).pathname))
      for (const cand of [near, near2]) {
        if (cand?.manifest) {
          push({ name: cand.manifest.name, version: cand.manifest.version, displayName: cand.manifest.displayName, description: cand.manifest.description, sourcePath: cand.dir })
        }
      }

      const plugins = [...byName.values()]
      return sendJson(res, 200, { ok: true, data: { count: plugins.length, family: 'zcode', plugins } })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `读取插件清单失败: ${err?.message || err}`, code: 'INTERNAL_ERROR' })
    }
  })
}

/** 读 <dir>/.zcode-plugin/plugin.json（存在且有效则返回 manifest） */
function readZcodePluginManifest(dir) {
  const p = join(dir, '.zcode-plugin', 'plugin.json')
  if (!existsSync(p)) return null
  try {
    const m = JSON.parse(readFileSync(p, 'utf8'))
    return m && typeof m.name === 'string' ? m : null
  } catch {
    return null
  }
}

/** 从 <dir> 向上最多 3 级找 .zcode-plugin/plugin.json */
function nearestZcodeManifest(startDir) {
  let dir = startDir
  for (let i = 0; i < 3; i++) {
    const manifest = readZcodePluginManifest(dir)
    if (manifest) return { dir, manifest }
    dir = dirname(dir)
  }
  return null
}

/** readdir 异常吞掉（缺目录/无权限都视为空） */
function safeRead(dirPath) {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}
