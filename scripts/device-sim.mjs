#!/usr/bin/env node
/**
 * 设备模拟器：按真实协议发送心跳和打卡。
 *
 * 用法：
 *   DEVICE_TOKEN=evt_xxx DEVICE_HMAC_SECRET=evt_hmac_xxx \
 *   BASE_URL=http://localhost:3001 PERSON_UID=E1001 \
 *   node scripts/device-sim.mjs
 *
 * 可选环境变量：
 *   HEARTBEAT_SEC=60   心跳间隔（默认 60）
 *   CHECKIN_SEC=0      打卡间隔；0 表示不自动打卡
 *   CHECKIN_ONCE=1     启动后立即打一次卡
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'

const baseUrl = process.env.BASE_URL || 'http://localhost:3001'
const token = process.env.DEVICE_TOKEN || ''
const secret = process.env.DEVICE_HMAC_SECRET || ''
const personUid = process.env.PERSON_UID || 'E1001'
const heartbeatSec = Number(process.env.HEARTBEAT_SEC || 60)
const checkinSec = Number(process.env.CHECKIN_SEC || 0)
const checkinOnce = process.env.CHECKIN_ONCE === '1'

if (!token || !secret) {
  console.error('缺少 DEVICE_TOKEN 或 DEVICE_HMAC_SECRET')
  console.error('先在后台创建设备，把返回的令牌和签名密钥填进环境变量')
  process.exit(1)
}

function signedHeaders(method, path, body = '') {
  const timestamp = String(Math.floor(Date.now() / 1000))
  const nonce = randomBytes(12).toString('hex')
  const bodyHash = createHash('sha256').update(body).digest('hex')
  const payload = `${method}\n${path}\n${timestamp}\n${nonce}\n${bodyHash}`
  const signature = createHmac('sha256', secret).update(payload).digest('hex')

  return {
    authorization: `Bearer ${token}`,
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  }
}

async function call(path, body = '') {
  const headers = signedHeaders('POST', path, body)
  if (body) headers['content-type'] = 'application/json'

  const response = await fetch(new URL(path, baseUrl), {
    method: 'POST',
    headers,
    body: body || undefined,
  })

  const text = await response.text()
  let data
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = text
  }

  return { status: response.status, data }
}

async function heartbeat() {
  const { status, data } = await call('/api/device/heartbeat')

  if (status === 200) {
    console.log(`[${new Date().toISOString()}] heartbeat ${status} 在线`)
  } else {
    console.error(`[${new Date().toISOString()}] heartbeat ${status}`, data?.message || data)
  }
}

async function checkin() {
  const body = JSON.stringify({
    personUid,
    occurredAt: new Date().toISOString(),
    clientEventId: randomUUID(),
    meta: { source: 'device-sim' },
  })

  const { status, data } = await call('/api/device/events', body)

  if (status === 201 || status === 200) {
    console.log(
      `[${new Date().toISOString()}] checkin ${status} person=${personUid} event=${data?.eventId} dedup=${data?.deduplicated}`,
    )
  } else {
    console.error(`[${new Date().toISOString()}] checkin ${status}`, data?.message || data, data?.data || '')
  }
}

console.log(`目标 ${baseUrl}，人员 ${personUid}，心跳 ${heartbeatSec}s`)
await heartbeat()

if (checkinOnce) await checkin()

if (checkinSec > 0) {
  setInterval(checkin, checkinSec * 1000)
}

const timer = setInterval(heartbeat, Math.max(5, heartbeatSec) * 1000)

process.on('SIGINT', () => {
  clearInterval(timer)
  console.log('\n已停止')
  process.exit(0)
})
