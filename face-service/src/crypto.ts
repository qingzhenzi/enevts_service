import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'

const KDF_SALT = 'enevts/face'
const KDF_INFO = 'enevts/face/template-kek/v1'
const IV_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32

export interface TemplatePayload {
  v: 1
  dim: number
  embedding: number[]
  model: string
  createdAt: string
}

export class TemplateCryptoError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'TemplateCryptoError'
    this.code = code
  }
}

/** 主密钥 → KEK；换主密钥时旧 KEK 保留在 previousMasterKeys 里做解密回退 */
export function deriveKek(masterKey: Buffer): Buffer {
  if (masterKey.length !== KEY_BYTES) {
    throw new TemplateCryptoError('bad_master_key', 'FACE_MASTER_KEY 必须是 32 字节')
  }
  return Buffer.from(hkdfSync(
    'sha256',
    masterKey,
    Buffer.from(KDF_SALT, 'utf8'),
    Buffer.from(KDF_INFO, 'utf8'),
    KEY_BYTES,
  ))
}

function seal(plaintext: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
}

function open(blob: Buffer, key: Buffer): Buffer {
  if (blob.length < IV_BYTES + TAG_BYTES + 1) {
    throw new TemplateCryptoError('bad_ciphertext', '模板密文格式无效')
  }
  const iv = blob.subarray(0, IV_BYTES)
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
  const ciphertext = blob.subarray(IV_BYTES + TAG_BYTES)

  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()])
  } catch {
    throw new TemplateCryptoError('decrypt_failed', '模板解密失败（密钥不匹配或数据被篡改）')
  }
}

function wipe(buffer: Buffer | null | undefined) {
  if (buffer) buffer.fill(0)
}

function assertEmbedding(value: unknown): number[] {
  if (!Array.isArray(value) || value.length < 32 || value.length > 4096) {
    throw new TemplateCryptoError('bad_template', '模板向量维度异常')
  }
  return value.map((item) => {
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw new TemplateCryptoError('bad_template', '模板向量包含非法数值')
    }
    return item
  })
}

/**
 * 信封加密：每个 subject 一个随机 DEK，DEK 被 KEK 包裹，模板被 DEK 加密。
 * 数据库泄露但没有 KMS/主密钥时，拿不到任何可用向量。
 */
export function encryptTemplate(payload: TemplatePayload, kek: Buffer): {
  keyWrapped: string
  ciphertext: string
} {
  const dek = randomBytes(KEY_BYTES)
  let plaintext: Buffer | null = null

  try {
    plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
    return {
      keyWrapped: seal(dek, kek).toString('base64url'),
      ciphertext: seal(plaintext, dek).toString('base64url'),
    }
  } finally {
    wipe(dek)
    wipe(plaintext)
  }
}

export interface DecryptedTemplate {
  payload: TemplatePayload
  /** 命中哪一把 KEK：0=当前主密钥，>0=previous 列表下标 */
  kekIndex: number
}

export function decryptTemplate(
  keyWrapped: string,
  ciphertext: string,
  keks: Buffer[],
): DecryptedTemplate {
  if (!keks.length) throw new TemplateCryptoError('bad_master_key', '没有可用的模板主密钥')

  const wrapped = Buffer.from(keyWrapped, 'base64url')
  const encrypted = Buffer.from(ciphertext, 'base64url')

  let dek: Buffer | null = null
  let kekIndex = -1

  for (let i = 0; i < keks.length; i++) {
    try {
      dek = open(wrapped, keks[i]!)
      kekIndex = i
      break
    } catch {
      // 继续尝试上一把主密钥
    }
  }

  if (!dek || kekIndex < 0) {
    throw new TemplateCryptoError('decrypt_failed', '模板解密失败（主密钥不匹配）')
  }

  let plaintext: Buffer | null = null
  try {
    plaintext = open(encrypted, dek)
    let parsed: unknown
    try {
      parsed = JSON.parse(plaintext.toString('utf8'))
    } catch {
      throw new TemplateCryptoError('bad_template', '模板 JSON 无法解析')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new TemplateCryptoError('bad_template', '模板结构无效')
    }

    const row = parsed as Record<string, unknown>
    if (row.v !== 1 || typeof row.model !== 'string' || typeof row.createdAt !== 'string') {
      throw new TemplateCryptoError('bad_template', '模板版本或元数据无效')
    }

    const embedding = assertEmbedding(row.embedding)
    if (row.dim !== embedding.length) {
      throw new TemplateCryptoError('bad_template', '模板维度与 dim 不一致')
    }

    return {
      payload: {
        v: 1,
        dim: embedding.length,
        embedding,
        model: row.model,
        createdAt: row.createdAt,
      },
      kekIndex,
    }
  } finally {
    wipe(dek)
    wipe(plaintext)
  }
}

/** 模板版本只增不减，方便审计和缓存失效 */
export function nextTemplateVersion(existing?: number | null) {
  const now = Math.floor(Date.now() / 1000)
  return Math.max(now, (Number(existing) || 0) + 1)
}

/** 删除时尽量把内存里的密钥材料抹掉（JS 无法保证 GC 前不被复制，但能减少窗口） */
export function wipeKeyMaterial(...values: Array<Buffer | null | undefined>) {
  for (const value of values) wipe(value)
}

export function constantTimeTextEqual(a: string, b: string) {
  const left = Buffer.from(a, 'utf8')
  const right = Buffer.from(b, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}
