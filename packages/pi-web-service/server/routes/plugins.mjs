// routes/plugins.mjs — 本节点已装 PI 包清单（GET /plugins，形状对齐 dsh-web-service /plugins）
//
// 数据源（按序扫描、逐条读 package.json 的 name/version，去重取最新版本）：
//  1. ~/.pi/agent/settings.json 的 packages 数组：npm:... → ~/.pi/agent/npm/node_modules/...，
//     git:... → ~/.pi/agent/git/<host>/<path>，本地路径按 spec 原样解析 —— PI 宿主包管理器登记的装机
//  2. ~/.pi/agent/npm/node_modules/ 下所有带 pi manifest 的包全扫
//  3. 服务配置 pluginDirs（逗号分隔目录，逐个读 package.json 兜底）
//
// 每条带 family:'pi' —— 控制台「从节点导入插件」用 family 属性做适用匹配。
// sourcePath 为节点上的绝对目录根，供导入端在节点上打包。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve as pathResolve } from 'node:path'
import { homedir } from 'node:os'
import { sendJson } from '../http.mjs'

export function registerPluginRoutes(router, cfg) {
  const extraDirs = (cfg.pluginDirs || []).slice()

  router.get('/plugins', async (_req, res) => {
    try {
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

      const piHome = pathResolve(cfg.piHome || process.env.PI_HOME || join(homedir(), '.pi', 'agent'))

      // 1) settings.json packages：按 spec 归位
      try {
        const settings = JSON.parse(readFileSync(join(piHome, 'settings.json'), 'utf8'))
        for (const spec of Array.isArray(settings.packages) ? settings.packages : []) {
          if (typeof spec !== 'string') continue
          const dir = packageDirForSpec(spec, piHome, dirname(cfg.dataDir || piHome))
          if (!dir) continue
          const manifest = readPackageManifest(dir)
          if (manifest?.name) {
            push({
              name: manifest.name,
              version: manifest.version,
              description: manifest.description,
              sourcePath: dir,
              spec,
            })
          }
        }
      } catch { /* settings.json 不存在则跳过 */ }

      // 2) npm 缓存树全扫（settings 未登记但装进来的包）
      try {
        const nm = join(piHome, 'npm', 'node_modules')
        for (const owner of safeRead(nm)) {
          const ownerDir = join(nm, owner)
          if (!existsSync(join(ownerDir, 'package.json'))) {
            // scope 包：owner 是 @scope，一层下去
            for (const name of safeRead(ownerDir)) {
              const manifest = readPackageManifest(join(ownerDir, name))
              if (manifest?.name) push({ name: manifest.name, version: manifest.version, description: manifest.description, sourcePath: join(ownerDir, name) })
            }
            continue
          }
          const manifest = readPackageManifest(ownerDir)
          if (manifest?.name) push({ name: manifest.name, version: manifest.version, description: manifest.description, sourcePath: ownerDir })
        }
      } catch { /* 缓存目录不存在则跳过 */ }

      // 3) 配置的额外目录兜底
      for (const dir of extraDirs) {
        if (!dir || !existsSync(dir)) continue
        const manifest = readPackageManifest(dir)
        if (manifest?.name) push({ name: manifest.name, version: manifest.version, description: manifest.description, sourcePath: dir })
      }

      // 4) 当前进程工作目录树上的包（以包仓库形态运行时的兜底）
      for (const cand of [nearestPackageRoot(process.cwd()), nearestPackageRoot(dirname(new URL(import.meta.url).pathname))]) {
        if (cand?.manifest?.name) {
          push({ name: cand.manifest.name, version: cand.manifest.version, description: cand.manifest.description, sourcePath: cand.dir })
        }
      }

      const plugins = [...byName.values()]
      return sendJson(res, 200, { ok: true, data: { count: plugins.length, family: 'pi', plugins } })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: `读取插件清单失败: ${err?.message || err}`, code: 'INTERNAL_ERROR' })
    }
  })
}

/** 包 spec → 节点上的目录 */
function packageDirForSpec(spec, piHome, fallbackHome) {
  const npm = /^(?:npm:)?((?:@[\w.-]+\/)?[\w.-]+)$/.exec(spec.trim())
  if (npm) return join(piHome, 'npm', 'node_modules', npm[1])
  const git = /^git:(?:[a-z]+:\/\/)?(?:[^/@]+@)?(?:www\.)?([^\s/]+)[/:]([^\s#]+?)(?:\.git)?(?:#.*)?$/.exec(spec.trim())
  if (git) return join(piHome, 'git', git[1], git[2])
  if (!spec.includes(':')) {
    const raw = spec.startsWith('~') ? join(homedir(), spec.slice(1)) : spec
    return pathResolve(raw)
  }
  return undefined
}

/** 读 <dir>/package.json 的 name/version/description（有 pi manifest 的包才收录） */
function readPackageManifest(dir) {
  const p = join(dir, 'package.json')
  if (!existsSync(p)) return null
  try {
    const m = JSON.parse(readFileSync(p, 'utf8'))
    if (!m || typeof m.name !== 'string') return null
    return { name: m.name, version: m.version, description: m.description }
  } catch {
    return null
  }
}

/** 从 <dir> 向上最多 3 级找 package.json */
function nearestPackageRoot(startDir) {
  let dir = startDir
  for (let i = 0; i < 3; i++) {
    const manifest = readPackageManifest(dir)
    if (manifest) return { dir, manifest }
    dir = dirname(dir)
  }
  return null
}

/** readdir 异常吞掉（缺目录/无权限都视为空） */
function safeRead(dirPath) {
  try {
    const out = readdirSync(dirPath)
    return out
  } catch {
    return []
  }
}
