/**
 * 登录防护策略（纯函数，方便单测）。
 *
 * 设计取舍：
 * - 正常用户偶尔输错：前 2 次只提示错误，不打扰；
 * - 第 3 次起要求图形验证码（提高自动化成本，但不影响偶尔手滑）；
 * - 第 5 次起进入指数退避锁定：1、2、4、8、15… 分钟，上限 15 分钟；
 * - 同一 IP 的失败累计到 10 次也会触发验证码。
 */
export const CAPTCHA_ACCOUNT_THRESHOLD = 3
export const CAPTCHA_IP_THRESHOLD = 10
export const LOCK_THRESHOLD = 5
export const LOCK_MAX_MINUTES = 15

/** 失败次数对应的锁定时长（分钟）；0 表示不锁。 */
export function lockMinutesFor(failures: number): number {
  if (!Number.isFinite(failures) || failures < LOCK_THRESHOLD) return 0
  return Math.min(LOCK_MAX_MINUTES, 2 ** (failures - LOCK_THRESHOLD))
}

/** 需要图形验证码吗？ */
export function needsCaptcha(accountFailures: number, ipFailures: number): boolean {
  return accountFailures >= CAPTCHA_ACCOUNT_THRESHOLD || ipFailures >= CAPTCHA_IP_THRESHOLD
}

/** 锁定剩余秒数（向上取整，最小 1）。 */
export function lockRemainingSec(lockedUntil: Date | number | null | undefined, now = Date.now()): number {
  if (!lockedUntil) return 0
  const until = lockedUntil instanceof Date ? lockedUntil.getTime() : Number(lockedUntil)
  if (!Number.isFinite(until)) return 0
  return Math.max(0, Math.ceil((until - now) / 1000))
}
