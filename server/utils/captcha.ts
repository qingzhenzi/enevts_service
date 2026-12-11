import { randomUUID } from 'node:crypto'
import svgCaptcha from 'svg-captcha'

/**
 * 图形验证码：服务端生成、答案只存内存（不写 cookie，避免用户自己从 cookie 里读答案）。
 *
 * - 2 分钟过期、最多试 3 次，用掉或过期即删除；
 * - 单实例内存足够；多实例时需要换成共享存储（当前部署是单实例）。
 */
interface CaptchaEntry {
  answer: string
  expiresAt: number
  tries: number
}

const TTL_MS = 120_000
const MAX_TRIES = 3
const MAX_ENTRIES = 5_000

const store = new Map<string, CaptchaEntry>()

function sweep(now: number) {
  if (store.size < MAX_ENTRIES) {
    for (const [id, entry] of store) {
      if (entry.expiresAt <= now) store.delete(id)
    }
    return
  }

  // 极端情况下按过期时间清掉一半
  const sorted = [...store.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)
  for (let i = 0; i < sorted.length / 2; i++) store.delete(sorted[i][0])
}

export function createCaptcha() {
  const now = Date.now()
  sweep(now)

  const captcha = svgCaptcha.create({
    size: 5,
    noise: 3,
    ignoreChars: '0oO1ilI',
    color: true,
    background: '#f2f4f7',
    width: 160,
    height: 50,
    fontSize: 46,
  })

  const id = randomUUID()
  store.set(id, {
    answer: captcha.text.toLowerCase(),
    expiresAt: now + TTL_MS,
    tries: 0,
  })

  return {
    id,
    svg: `data:image/svg+xml;base64,${Buffer.from(captcha.data).toString('base64')}`,
    expiresInSec: Math.floor(TTL_MS / 1000),
  }
}

/** 校验并消费；失败也算一次尝试，超过 3 次要求重新获取。 */
export function verifyCaptcha(id: string, answer: string): boolean {
  const key = String(id ?? '').trim()
  const value = String(answer ?? '').trim().toLowerCase()
  if (!key || !value) return false

  const entry = store.get(key)
  if (!entry) return false
  if (entry.expiresAt <= Date.now()) {
    store.delete(key)
    return false
  }

  entry.tries += 1
  if (entry.tries > MAX_TRIES) {
    store.delete(key)
    return false
  }

  if (entry.answer !== value) return false

  store.delete(key)
  return true
}
