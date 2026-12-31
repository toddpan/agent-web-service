// hub-first-key.test.mjs — setup 首个托管 Key（问题 1 修复）的单元测试
//
// 覆盖三块：
//   1. AgentHub.ensureAllManagedKeys()：为运行中引擎确保托管 Key，返回明文 + keysFile 路径；
//   2. hub→引擎回环管理调用的令牌引导：引擎 admin-token 惰性落盘（首个请求被拒后才存在），
//      hub 首次 401 后重读令牌文件重试一次即可成功（pi/zcode 对齐 dsh 强制校验后的兼容关键）；
//   3. renderFirstApiKeyGuidance()：完成输出包含 Key 文件路径、取值命令与带 Key 的 curl 示例。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 关键：engineDataDir(engine) 按 os.homedir() 解析——每个用例把 HOME 重定向到各自临时目录，
// 使读写只落在测试沙箱内，绝不触碰真实 ~/.pi；且用例间互不共享引擎令牌文件。
const { AgentHub } = await import('../lib/hub.mjs')
const { renderFirstApiKeyGuidance } = await import('../lib/hub-cli.mjs')

const ENGINE_TOKEN = 'a'.repeat(48)
const KEY_PLAINTEXT = `piws_${'b'.repeat(48)}`
const ENGINE_PORT = 45991

/** 每个用例独立 HOME：os.homedir() 每次调用读取 HOME 环境变量（POSIX），运行时切换生效。 */
function freshHome() {
  const home = mkdtempSync(join(tmpdir(), 'hub-first-key-home-'))
  process.env.HOME = home
  return home
}

/** 模拟一个对齐 dsh 安全模型的 pi 引擎：管理令牌强制校验 + admin-token 惰性落盘。 */
function makeFakeEngine(engineDataDir) {
  const calls = []
  let tokenFileCreated = false
  const respond = (status, body) => new Response(JSON.stringify(body), { status })
  const fetch = async (url, init = {}) => {
    const pathname = new URL(url).pathname
    const sentToken = String(init.headers?.['x-admin-token'] || '')
    calls.push({ pathname, method: init.method || 'GET', authed: sentToken === ENGINE_TOKEN })
    if (/\/api-keys/.test(pathname) && !tokenFileCreated) {
      // 与真实引擎一致：管理请求（即使被拒）都会先 ensureReady/ensureAdminToken 落盘令牌；
      // healthz 等数据面探测不落盘——否则 hub 首次管理调用前就能读到令牌，引导路径不触发。
      mkdirSync(engineDataDir, { recursive: true })
      writeFileSync(join(engineDataDir, 'admin-token'), ENGINE_TOKEN, { mode: 0o600 })
      tokenFileCreated = true
    }
    if (pathname.endsWith('/healthz')) return respond(200, { ok: true, version: '0.0.0-test' })
    if (sentToken !== ENGINE_TOKEN) return respond(401, { ok: false, error: 'Unauthorized: 缺少或错误的管理令牌（Admin Token）', code: 'ADMIN_UNAUTHORIZED' })
    if (pathname.endsWith('/api-keys') && (init.method || 'GET') === 'GET') {
      return respond(200, { ok: true, data: { authEnabled: false, keys: [] } })
    }
    if (pathname.endsWith('/api-keys') && init.method === 'POST') {
      return respond(201, { ok: true, data: { key: { id: 'k-test-1' }, plaintext: KEY_PLAINTEXT } })
    }
    if (pathname.endsWith('/api-keys/auth') && init.method === 'PUT') {
      return respond(200, { ok: true, data: { authEnabled: true } })
    }
    return respond(404, { ok: false, error: 'Not Found' })
  }
  return { calls, fetch }
}

function makeHub(home, fakeFetch) {
  return new AgentHub({
    hubDir: join(home, '.agent-web-service'),
    config: { hubPort: 3079, nodeName: 'test-node', defaultOnenatUrl: 'https://onenat.example', engines: { pi: { enabled: true, port: ENGINE_PORT } } },
    fetch: fakeFetch,
    log: () => {},
  })
}

test('ensureAllManagedKeys creates the managed key and reports plaintext + keysFile', async () => {
  const home = freshHome()
  const engineDataDir = join(home, '.pi', 'pi-web-service')
  const fake = makeFakeEngine(engineDataDir)
  const hub = makeHub(home, fake.fetch)
  try {
    const { keys } = await hub.ensureAllManagedKeys()
    assert.equal(keys.length, 1)
    const k = keys[0]
    assert.equal(k.engineId, 'pi')
    assert.equal(k.port, ENGINE_PORT)
    assert.equal(k.plaintext, KEY_PLAINTEXT)
    assert.equal(k.keysFile, engineDataDir + '/api-keys.json')
    assert.equal(k.keyId, 'k-test-1')
    // 引擎收到了：健康探测 + Key 列表 + 创建 + 开启鉴权
    const called = fake.calls.map(c => `${c.method} ${c.pathname}`)
    assert.ok(called.some(c => c === 'GET /api/v1/healthz'))
    assert.ok(called.some(c => c === 'POST /api/v1/api-keys'))
    assert.ok(called.some(c => c === 'PUT /api/v1/api-keys/auth'))
  } finally {
    await hub.close().catch(() => {})
  }
})

test('hub admin calls bootstrap: first 401 (no token file yet) → re-read token → retry succeeds', async () => {
  const home = freshHome()
  const engineDataDir = join(home, '.pi', 'pi-web-service')
  const fake = makeFakeEngine(engineDataDir)
  const hub = makeHub(home, fake.fetch)
  try {
    const { keys } = await hub.ensureAllManagedKeys()
    assert.equal(keys[0]?.plaintext, KEY_PLAINTEXT, '引导重试后应成功创建托管 Key')
    const listCalls = fake.calls.filter(c => c.pathname.endsWith('/api-keys') && c.method === 'GET')
    assert.ok(listCalls.length >= 2, '首次被拒后应重读令牌并重试一次')
    assert.equal(listCalls[0].authed, false, '首次调用时引擎令牌文件尚不存在（无头）')
    assert.equal(listCalls[1].authed, true, '重试时已携带引擎落盘后的真实令牌')
  } finally {
    await hub.close().catch(() => {})
  }
})

test('renderFirstApiKeyGuidance prints key file path, extraction command and Bearer curl example', async () => {
  const lines = []
  const origLog = console.log
  console.log = (msg) => lines.push(String(msg))
  try {
    const items = [{
      engineId: 'pi', appName: 'PI', port: 3091,
      keyId: 'k1', plaintext: KEY_PLAINTEXT,
      keysFile: '/home/u/.pi/pi-web-service/api-keys.json',
      adminTokenFile: '/home/u/.pi/pi-web-service/admin-token',
    }]
    const ok = renderFirstApiKeyGuidance(items)
    assert.equal(ok.length, 1)
  } finally {
    console.log = origLog
  }
  const out = lines.join('\n')
  assert.ok(out.includes('/home/u/.pi/pi-web-service/api-keys.json'), '输出应含 Key 文件路径')
  assert.ok(out.includes("jq -r '[.keys[] | select(.status==\"active\") | .plaintext][0]'"), '输出应含 jq 取值命令')
  assert.ok(out.includes('node -e'), '输出应含 node 取值命令（无 jq 环境兜底）')
  assert.ok(out.includes(`KEY='${KEY_PLAINTEXT}'`), '输出应含可复制的 Key 赋值行')
  assert.ok(out.includes('chat/completions'), '输出应含 chat/completions 示例')
  assert.ok(out.includes('Authorization: Bearer $KEY'), '输出应含带 Key 的 Bearer 头示例')
  // 空输入 / 含失败项时不得打印误导性示例
  const lines2 = []
  console.log = (msg) => lines2.push(String(msg))
  try {
    assert.deepEqual(renderFirstApiKeyGuidance([]), [])
    assert.deepEqual(renderFirstApiKeyGuidance([{ engineId: 'pi', error: 'boom' }]), [])
  } finally {
    console.log = origLog
  }
  assert.equal(lines2.join(''), '', '无可用 Key 时不输出指引')
})
