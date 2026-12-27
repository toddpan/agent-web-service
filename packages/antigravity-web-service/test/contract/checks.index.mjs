// @web-service-contract v0.1.1 — 自 agent-web-service/packages/web-service-contract 快照（来源: checks.index.mjs）。
// 请勿手改；重新生成请运行 agent-web-service/scripts/sync-contract.mjs <插件目录>。
// checks.index.mjs — 契约检查项汇总 + 微型断言器
//
// 断言器 t（随夹具一起传给每个检查项）：
//   t.ok(cond, msg) / t.eq(a, b, msg) / t.deepEq(a, b, msg) / t.match(str, regex, msg) / t.type(v, typeName, msg)
// 任何断言失败都会 throw，由运行器捕获后记为该检查项失败。
//
// 检查项是「数据」（checks 数组），不直接调用 node:test —— 同一份代码既能被
// run.mjs（跨包运行器）执行，也能被快照后的 vendor/run.test.mjs（node --test）执行。
import { readdirSync } from 'node:fs'

/** 创建微型断言器（每次检查项执行新建一个，错误消息带检查项上下文） */
export function createT(checkName) {
  const fail = (msg) => {
    const e = new Error(msg)
    e.contractCheck = checkName
    throw e
  }
  return {
    ok(cond, msg) { if (!cond) fail(msg || 'expected truthy') },
    eq(actual, expected, msg) {
      if (actual !== expected) fail(`${msg || 'eq'}：actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`)
    },
    deepEq(actual, expected, msg) {
      const a = JSON.stringify(actual)
      const b = JSON.stringify(expected)
      if (a !== b) fail(`${msg || 'deepEq'}：actual=${a} expected=${b}`)
    },
    match(str, regex, msg) {
      if (typeof str !== 'string' || !regex.test(str)) fail(`${msg || 'match'}：${JSON.stringify(String(str))} 不匹配 ${regex}`)
    },
    type(value, typeName, msg) {
      const got = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
      if (got !== typeName) fail(`${msg || 'type'}：期望 ${typeName}，实际 ${got}（${JSON.stringify(value)?.slice(0, 120)}）`)
    },
    fail: (msg) => fail(msg),
  }
}

/** 动态发现 suites/*.check.mjs 并汇总全部检查项（含来源 suite 名） */
export async function loadChecks() {
  const suitesDir = new URL('./suites/', import.meta.url)
  const files = readdirSync(suitesDir).filter((f) => f.endsWith('.check.mjs')).sort()
  const suites = []
  for (const file of files) {
    const mod = await import(new URL(`./suites/${file}`, import.meta.url))
    const checks = mod.checks
    if (!Array.isArray(checks) || !checks.length) throw new Error(`suite ${file} 未导出非空 checks 数组`)
    suites.push({ name: file.replace(/\.check\.mjs$/, ''), file, checks })
  }
  if (!suites.length) throw new Error('未找到任何 suites/*.check.mjs')
  return suites
}
