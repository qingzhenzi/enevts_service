#!/usr/bin/env node
/**
 * 生成人脸服务所需的四把密钥 + 一个模板主密钥。
 *
 * 输出到 data/face-keys.env（已被 .gitignore 忽略），权限 600。
 * 私钥只应出现在对应服务的环境变量里：
 * - 控制面：FACE_TICKET_PRIVATE_KEY + FACE_RESULT_PUBLIC_KEY
 * - 人脸服务：FACE_TICKET_PUBLIC_KEY + FACE_RESULT_PRIVATE_KEY + FACE_MASTER_KEY
 *
 * 用法：node scripts/face-keys.mjs [--out data/face-keys.env] [--force]
 */
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { generateKeyPairSync, randomBytes } from 'node:crypto'

const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const out = resolve(outIndex >= 0 ? (args[outIndex + 1] ?? 'data/face-keys.env') : 'data/face-keys.env')
const force = args.includes('--force')

if (existsSync(out) && !force) {
  console.error(`[face-keys] 文件已存在：${out}`)
  console.error('[face-keys] 如需覆盖请加 --force；覆盖会导致已签发的票据/已加密模板失效。')
  process.exit(1)
}

function keyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return {
    privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url'),
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
  }
}

const ticket = keyPair() // 控制面签票 → 人脸服务验票
const result = keyPair() // 人脸服务签回执 → 控制面验回执
const masterKey = randomBytes(32).toString('base64url')
const stamp = new Date().toISOString().slice(0, 10)

const controlSection = `# ===== 控制面（Nuxt / enevts_service）=====
FACE_ENABLED=true
FACE_SERVICE_URL=http://127.0.0.1:3100
# 终端实际访问的地址；留空则用 FACE_SERVICE_URL
FACE_DEVICE_URL=
FACE_TICKET_PRIVATE_KEY=${ticket.privateKey}
FACE_RESULT_PUBLIC_KEY=${result.publicKey}
FACE_TICKET_KID=face-ticket-${stamp}
FACE_RESULT_KID=face-result-${stamp}
FACE_IDENTIFY_ENABLED=false
FACE_DEFAULT_GROUP=default
`

const serviceSection = `# ===== 人脸服务（face-service）=====
FACE_HOST=127.0.0.1
FACE_PORT=3100
FACE_DB_PATH=./data/face.db
FACE_PROVIDER=http
FACE_ENGINE_URL=http://127.0.0.1:3200
FACE_ENGINE_TOKEN=
FACE_TICKET_PUBLIC_KEY=${ticket.publicKey}
FACE_TICKET_KID=face-ticket-${stamp}
FACE_RESULT_PRIVATE_KEY=${result.privateKey}
FACE_RESULT_KID=face-result-${stamp}
FACE_MASTER_KEY=${masterKey}
FACE_IDENTIFY_ENABLED=false
FACE_IDENTIFY_THRESHOLD=0.55
FACE_IDENTIFY_TOP_K=1
FACE_IDENTIFY_MAX_TEMPLATES=2000
FACE_DEFAULT_GROUP=default
`

const content = `# 由 scripts/face-keys.mjs 生成，${new Date().toISOString()}
# 不要提交到 git；私钥只放在对应服务，两个服务不要共享全部密钥。
# 实际部署请使用 face-control.env 和 face-service.env 两个文件，分别注入。
#
${controlSection}
${serviceSection}`

mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, content, { encoding: 'utf8', mode: 0o600 })
chmodSync(out, 0o600)

const controlOut = resolve(dirname(out), 'face-control.env')
const serviceOut = resolve(dirname(out), 'face-service.env')
writeFileSync(controlOut, controlSection, { encoding: 'utf8', mode: 0o600 })
writeFileSync(serviceOut, serviceSection, { encoding: 'utf8', mode: 0o600 })
chmodSync(controlOut, 0o600)
chmodSync(serviceOut, 0o600)

console.log(`[face-keys] 已写入 ${out}（完整参考，权限 600）`)
console.log(`[face-keys] 已写入 ${controlOut}（只给控制面）`)
console.log(`[face-keys] 已写入 ${serviceOut}（只给人脸服务）`)
console.log('[face-keys] 不要把完整参考文件同时挂给两个服务；按文件名分别注入。')
