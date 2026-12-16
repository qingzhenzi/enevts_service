export type CheckinDirection = 'in' | 'out'

/** 同一设备上同一人员的刷脸打卡冷却（服务端强制） */
export const FACE_CHECKIN_COOLDOWN_MS = 60_000

/**
 * 归一化打卡方向。
 * - null：没传
 * - undefined：传了但无法识别（调用方应返回 400）
 */
export function normalizeCheckinDirection(value: unknown): CheckinDirection | null | undefined {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') return undefined

  const normalized = value.trim().toLowerCase()

  if (['in', 'enter', 'checkin', 'check_in', 'arrive', '进入'].includes(normalized)) return 'in'
  if (['out', 'leave', 'checkout', 'check_out', 'exit', '离开'].includes(normalized)) return 'out'

  return undefined
}

export function checkinDirectionLabel(direction?: string | null) {
  if (direction === 'in') return '进入'
  if (direction === 'out') return '离开'
  return '—'
}
