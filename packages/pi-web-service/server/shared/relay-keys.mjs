// relay-keys.mjs — oneNat Relay 的 keys 适配器（宿主无关），架在各 CLI 型插件自家的 ApiKeyStore 上
// （zcode / claude-code / codex 的 server/keys-store.mjs 接口同形：list/create/reveal/verifyDataToken/
// setAuthEnabled/revoke）。对应 dsh-web-service@0.10.4 src/onenat-relay.ts 里对 ApiKeyStore 的用法：
//   sealCredential/openCredential → sealSecret/openSecret（设备令牌静态加密：AES-256-GCM，本机密钥文件 0600）
//   managedKey()                  → ensureManagedApiKey（找/建托管 Key 并开启鉴权；managed-key.json 的记账由 relay 负责）
//   revoke(id)                    → revokeManagedKey（解绑时吊销托管 Key）
// 接口约定见 docs/INTERFACE-CONTRACT.md 5.1 与 packages/onenat-relay/README.md 1.1。
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'

const SEAL_VERSION = 'v1'
/** 绑定密文用途，防止密文被挪用到别的字段 */
const SEAL_AAD = Buffer.from('web-service-shared/relay-seal/v1', 'utf8')

const b64 = (buf) => Buffer.from(buf).toString('base64url')
const unb64 = (s) => Buffer.from(s, 'base64url')

/** 托管 Key 的展示名/备注（与 dsh 文案一致；宿主可覆盖备注里的产品名） */
export const MANAGED_KEY_NAME = 'oneNat Relay（自动托管）'

/**
 * @param {object} opts
 * @param {object} opts.store       插件的 ApiKeyStore（list/create/reveal/verifyDataToken/setAuthEnabled/revoke/ensureReady）
 * @param {string} opts.dataDir     插件数据目录（relay 状态在 dataDir/onenat-relay/，封印密钥在 dataDir/relay-seal.key）
 * @param {string} [opts.keyNote]   托管 Key 备注
 * @param {(level:string, msg:string, extra?:unknown)=>void} [opts.log]
 */
export function createRelayKeyProvider({ store, dataDir, keyNote, log = () => {} }) {
  if (!store || typeof store.list !== 'function') throw new Error('createRelayKeyProvider requires an ApiKeyStore')
  if (!dataDir) throw new Error('createRelayKeyProvider requires dataDir')
  const relayDir = path.join(dataDir, 'onenat-relay')
  const managedKeyFile = path.join(relayDir, 'managed-key.json')
  const sealKeyFile = path.join(dataDir, 'relay-seal.key')
  const note = keyNote || 'oneNat 公网中继自动托管的访问密钥，用于外部授权方调用本机 API'

  /** 本机封印密钥：32 字节随机，0600，惰性创建（wx 防并发重复生成） */
  function sealKey() {
    if (!existsSync(sealKeyFile)) {
      mkdirSync(dataDir, { recursive: true })
      try {
        writeFileSync(sealKeyFile, randomBytes(32), { mode: 0o600, flag: 'wx' })
      } catch (e) {
        if (e?.code !== 'EEXIST') throw e
      }
      try { chmodSync(sealKeyFile, 0o600) } catch { /* best-effort */ }
    }
    const key = readFileSync(sealKeyFile)
    if (key.length !== 32) throw new Error('relay-seal.key 长度非法（应为 32 字节）')
    return key
  }

  /** 加密静态秘密；返回 'v1.<iv>.<tag>.<ct>'（base64url）。任何失败返回 undefined（relay 会退回明文落盘并打警告） */
  async function sealSecret(plain) {
    if (typeof plain !== 'string' || !plain) return undefined
    try {
      const key = sealKey()
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      cipher.setAAD(SEAL_AAD)
      const ct = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return [SEAL_VERSION, b64(iv), b64(tag), b64(ct)].join('.')
    } catch (e) {
      log('warn', `relay sealSecret failed: ${e?.message || e}`)
      return undefined
    }
  }

  /** 解密封印秘密；密文损坏/密钥不符/版本未知时返回 undefined */
  async function openSecret(sealed) {
    if (typeof sealed !== 'string' || !sealed) return undefined
    try {
      const [version, iv, tag, ct] = sealed.split('.')
      if (version !== SEAL_VERSION || !iv || !tag || !ct) return undefined
      const key = sealKey()
      const decipher = createDecipheriv('aes-256-gcm', key, unb64(iv))
      decipher.setAAD(SEAL_AAD)
      decipher.setAuthTag(unb64(tag))
      return Buffer.concat([decipher.update(unb64(ct)), decipher.final()]).toString('utf8')
    } catch {
      return undefined
    }
  }

  /** 读取 relay 记账的托管 Key id（managed-key.json 由 relay 写入/删除） */
  async function rememberedManagedKeyId() {
    try {
      const id = JSON.parse(await readFile(managedKeyFile, 'utf8')).id
      return typeof id === 'string' && id ? id : undefined
    } catch {
      return undefined
    }
  }

  /**
   * 找/建托管 Key 并确保鉴权开启（幂等）。relay 在每次 connect 时调用，
   * 随后把返回的 id 记到 managed-key.json；解绑时 revokeManagedKey(id)。
   */
  async function ensureManagedApiKey() {
    store.ensureReady()
    const id = await rememberedManagedKeyId()
    if (id) {
      const known = store.list().find(k => k.id === id && k.managed !== false && !k.custom && k.status === 'active' && !k.expiresAt)
      if (known) {
        const revealed = await store.reveal(id)
        if (revealed?.plaintext && store.verifyDataToken(revealed.plaintext).ok) {
          await store.setAuthEnabled(true)
          return { id, plaintext: revealed.plaintext }
        }
      }
    }
    const created = await store.create({ name: MANAGED_KEY_NAME, note })
    await store.setAuthEnabled(true)
    return { id: created.view.id, plaintext: created.plaintext }
  }

  /** 解绑时吊销托管 Key（Key 可能已被手动删除：吞掉 not-found） */
  async function revokeManagedKey(id) {
    if (typeof id !== 'string' || !id) return
    store.ensureReady()
    await store.revoke(id)
  }

  return {
    ensureReady: async () => { store.ensureReady() },
    sealSecret,
    openSecret,
    ensureManagedApiKey,
    revokeManagedKey,
    // 供测试/诊断
    managedKeyFile,
    sealKeyFile,
    rememberedManagedKeyId,
  }
}
