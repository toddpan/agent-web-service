// engines.mjs — agent-web-service 家族引擎表（数据驱动，供 bin/agent-web-service.mjs 使用）
//
// 两个字段约定：
//   kind: 'cli'       —— 独立 CLI 型插件（server/service.mjs 独立进程），本启动器托管 start/status/onenat/contract
//   kind: 'dsh-plugin' —— 装进 DSH（DeepSeek Harness）宿主的插件形态，本启动器不托管，只给出安装提示
//
// 检测约定：agent CLI 检测只做只读 `--version` 探测；不做任何模型回合、不访问网络。
import { spawnSync } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, readFileSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本文件所在目录（lib/）与合并项目根（发布布局与源码仓布局下都成立） */
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = path.resolve(LIB_DIR, '..')

export const KIND_CLI = 'cli'
export const KIND_DSH_PLUGIN = 'dsh-plugin'

/**
 * 引擎表。字段说明：
 *   id          引擎 id（--engine <id> 用）
 *   kind        cli | dsh-plugin
 *   pkg         npm 包名（同时是 packages/ 下的目录名与 node_modules 里的名字）
 *   host        宿主名称
 *   home        数据目录相对 $HOME 的片段（dsh-plugin 为 null：数据目录由宿主管理）
 *   defaultPort 默认端口；null = 待确认/不适用
 *   onenatCli   oneNat 终端 CLI 的 bin 名
 *   detect      agent CLI 推测方式；kind=dsh-plugin 时为 null
 *     - appPath:  macOS APP 内置 CLI 的绝对路径（存在即视为已安装）
 *     - binName:  PATH 上寻找的可执行名
 *   notes       面向用户的补充说明（engines 输出展示）
 */
export const ENGINES = [
  {
    id: 'zcode',
    appKey: 'zcode',
    appName: 'ZCode',
    shortPrefix: 'zc',
    kind: KIND_CLI,
    pkg: 'zcode-web-service',
    host: 'ZCode',
    home: ['.zcode', 'zcode-web-service'],
    defaultPort: 3081,
    onenatCli: 'zcode-onenat',
    detect: {
      appPath: '/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs',
      binName: 'zcode',
    },
    notes: '',
  },
  {
    id: 'claude-code',
    appKey: 'claude-code',
    appName: 'Claude Code',
    shortPrefix: 'cc',
    kind: KIND_CLI,
    pkg: 'claude-code-web-service',
    host: 'Claude Code',
    home: ['.claude', 'claude-code-web-service'],
    defaultPort: 3082,
    onenatCli: 'claude-code-onenat',
    detect: {
      binName: 'claude',
    },
    notes: '',
  },
  {
    id: 'codex',
    appKey: 'codex',
    appName: 'Codex',
    shortPrefix: 'cdx',
    kind: KIND_CLI,
    pkg: 'codex-web-service',
    host: 'Codex',
    home: ['.codex', 'codex-web-service'],
    defaultPort: 3083,
    onenatCli: 'codex-onenat',
    detect: {
      binName: 'codex',
    },
    notes: '',
  },
  {
    id: 'pi',
    appKey: 'pi',
    appName: 'PI',
    shortPrefix: 'pi',
    kind: KIND_CLI,
    pkg: 'pi-web-service',
    host: 'PI',
    home: ['.pi', 'pi-web-service'],
    defaultPort: 3091,
    onenatCli: 'pi-onenat',
    detect: {
      binName: 'pi',
    },
    notes: '',
  },
  {
    id: 'opencode',
    appKey: 'opencode',
    appName: 'OpenCode',
    shortPrefix: 'oc',
    kind: KIND_CLI,
    pkg: 'opencode-cli-web-service',
    host: 'opencode',
    home: ['.opencode', 'opencode-web-service'],
    defaultPort: 3084,
    onenatCli: 'opencode-onenat',
    detect: {
      binName: 'opencode',
      extraPaths: [path.join(os.homedir(), '.opencode', 'bin', 'opencode')],
    },
    notes: '',
  },
  {
    id: 'antigravity',
    appKey: 'antigravity',
    appName: 'Antigravity',
    shortPrefix: 'ag',
    kind: KIND_CLI,
    pkg: 'antigravity-web-service',
    host: 'Antigravity',
    home: ['.antigravity', 'antigravity-web-service'],
    defaultPort: 3085,
    onenatCli: 'antigravity-onenat',
    detect: {
      binName: 'agy',
      extraPaths: [path.join(os.homedir(), '.local', 'bin', 'agy')],
    },
    notes: '',
  },
  {
    id: 'dsh',
    appKey: 'dsh',
    appName: 'DSH',
    shortPrefix: 'dsh',
    kind: KIND_DSH_PLUGIN,
    pkg: 'dsh-web-service',
    host: 'DSH（DeepSeek Harness）',
    home: null,
    defaultPort: null,
    onenatCli: 'dsh-onenat',
    detect: null,
    notes: '插件形态：装进 DSH 宿主运行（使用独立 oneNat 隧道），不在 agent-web-service Hub 内托管；安装详见 packages/dsh-web-service/INSTALL.md',
  },
]

/** CLI 型引擎（本启动器托管） */
export function cliEngines() {
  return ENGINES.filter(e => e.kind === KIND_CLI)
}

/** 引擎 id → 引擎表项；找不到返回 undefined */
export function engineById(id) {
  return ENGINES.find(e => e.id === id)
}

/** 引擎数据目录（$HOME + home 片段）；dsh-plugin 无数据目录 → null */
export function engineDataDir(engine) {
  if (!engine.home) return null
  return path.join(os.homedir(), ...engine.home)
}

/** 在 PATH 上找可执行文件（fs.accessSync X_OK，逐目录探测；不依赖 which 二进制） */
export function findExecutable(binName) {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean)
  const exts = process.platform === 'win32' ? ['.cmd', '.exe', ''] : ['']
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, binName + ext)
      try {
        accessSync(full, fsConstants.X_OK)
        if (statSync(full).isFile()) return full
      } catch { /* 继续找下一个候选 */ }
    }
  }
  return null
}

/** 解析包目录：从本文件位置逐级向上找 node_modules/<pkg>/package.json，回退 <根>/packages/<pkg> */
export function resolvePackageDir(pkgName) {
  let dir = PROJECT_ROOT
  while (true) {
    const candidate = path.join(dir, 'node_modules', pkgName, 'package.json')
    if (existsSync(candidate)) return path.dirname(candidate)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const fallback = path.join(PROJECT_ROOT, 'packages', pkgName)
  if (existsSync(path.join(fallback, 'package.json'))) return fallback
  return null
}

/** 已安装包信息：{ dir, version } 或 null */
export function installedPackage(engine) {
  const dir = resolvePackageDir(engine.pkg)
  if (!dir) return null
  let version = '?'
  try {
    version = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')).version || '?'
  } catch { /* 保持 '?' */ }
  return { dir, version }
}

/**
 * 只读探测 agent CLI（只允许 --version；不做模型回合、不访问网络）。
 * 返回 { found, path, version, via }；found=false 时 path/version/via 为 null。
 */
export function detectAgentCli(engine) {
  if (!engine.detect) return { found: false, path: null, version: null, via: null }
  // 1) APP 内置路径（zcode 专属捷径）
  if (engine.detect.appPath && existsSync(engine.detect.appPath)) {
    const version = probeVersion([process.execPath, engine.detect.appPath])
    return { found: true, path: engine.detect.appPath, version, via: 'app' }
  }
  // 2) PATH 上的 binName
  const bin = findExecutable(engine.detect.binName)
  if (bin) {
    const version = probeVersion([bin, '--version'])
    return { found: true, path: bin, version, via: 'path' }
  }
  // 3) 额外固定安装路径（如 ~/.opencode/bin/opencode）
  for (const extra of engine.detect.extraPaths || []) {
    if (extra && existsSync(extra)) {
      const version = probeVersion([extra, '--version'])
      return { found: true, path: extra, version, via: 'extra' }
    }
  }
  return { found: false, path: null, version: null, via: null }
}

/** 运行 `<cmd...> --version` 取首行版本（超时 5s；stdout/stderr 都看；失败返回 null） */
function probeVersion(cmd) {
  try {
    const r = spawnSync(cmd[0], cmd.slice(1), {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
    })
    const text = `${r.stdout || ''}\n${r.stderr || ''}`.trim()
    if (!text) return null
    const first = text.split('\n')[0].trim()
    // 直接跑 APP 内置 .cjs 可能打出依赖解析错误——那不是版本，视为「未取得版本」
    if (/^error/i.test(first) || /cannot find package/i.test(first)) return null
    return first.slice(0, 60)
  } catch {
    return null
  }
}

/** 缺省引擎：第一个「agent CLI 已检测到」的 CLI 型引擎；都没有 → null */
export function defaultEngine() {
  for (const engine of cliEngines()) {
    if (detectAgentCli(engine).found) return engine
  }
  return null
}

/** 根 package.json 的版本（伞包版本） */
export function umbrellaVersion() {
  try {
    return JSON.parse(readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8')).version || '?'
  } catch {
    return '?'
  }
}
