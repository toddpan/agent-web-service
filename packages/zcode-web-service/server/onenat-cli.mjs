#!/usr/bin/env node
// onenat-cli.mjs — zcode-onenat 终端授权 CLI 包装（login | status | logout | logs）
// 数据目录/端口/管理令牌的解析与 server/service.mjs 同一套：
//   --data-dir → ZCODE_WS_DATA_DIR → ~/.zcode/zcode-web-service；
//   端口取 <dataDir>/config.json 的 port（缺省 3081），管理令牌读 <dataDir>/admin-token。
// 双模式：本机服务在运行 → 热绑定（POST /onenat-relay/device/start + 轮询上线）；
// 服务未运行 → 离线预绑定（直连 oneNat 授权后写 relay.json，宿主启动后 restore() 自动上线）。
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createOnenatCli } from './onenat-relay/cli.mjs'
import { DEFAULT_CONFIG } from './app.mjs'

function parseArgs(argv) {
  const out = {}
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--data-dir') out.dataDir = argv[++i]
  }
  return out
}

const cliArgs = parseArgs(process.argv)
const dataDir = cliArgs.dataDir || process.env.ZCODE_WS_DATA_DIR || path.join(os.homedir(), '.zcode', 'zcode-web-service')
let fileCfg = {}
try {
  const configPath = path.join(dataDir, 'config.json')
  if (existsSync(configPath)) fileCfg = JSON.parse(readFileSync(configPath, 'utf-8'))
} catch { /* 配置损坏按缺省探测 */ }
const port = Number(fileCfg.port) || DEFAULT_CONFIG.port
const bind = typeof fileCfg.bind === 'string' && fileCfg.bind ? fileCfg.bind : DEFAULT_CONFIG.bind

const cli = createOnenatCli({
  appName: 'ZCode Web Service',
  binName: 'zcode-onenat',
  resolveDataDir: () => dataDir,
  loadServiceEndpoint: async () => ({ port, bind }),
  adminToken: async () => (await readFile(path.join(dataDir, 'admin-token'), 'utf8').catch(() => '')).trim(),
  apiPrefix: typeof fileCfg.pathPrefix === 'string' && fileCfg.pathPrefix ? fileCfg.pathPrefix : DEFAULT_CONFIG.pathPrefix,
  defaultServerUrl: typeof fileCfg.defaultOnenatUrl === 'string' && fileCfg.defaultOnenatUrl ? fileCfg.defaultOnenatUrl : undefined,
})
cli.run(process.argv).catch(err => { console.error('✗', err?.message || String(err)); process.exit(1) })
