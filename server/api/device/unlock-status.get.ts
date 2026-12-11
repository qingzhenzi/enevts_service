import type { UnlockStatusResponse } from '~~/shared/automation'
import { readUnlockStatus } from '~~/server/utils/automation/engine'
import { registerUnlockWaiter } from '~~/server/utils/automation/channel'
import { log } from '~~/server/utils/trace'

/**
 * 终端长轮询开锁结果（设计 §6.7.4）。
 *
 * GET /api/device/unlock-status?actionId=...&waitMs=3000
 * - 复用设备令牌 + HMAC；`PATH_WITH_QUERY` 由现有签名逻辑自动包含 query；
 * - 只允许发起该 action 的终端查询（run.sourceDeviceId === 当前设备）；
 * - waitMs 0–5000，默认 0（立即返回）；>0 时挂起，ack/nack/unknown 立即唤醒；
 * - 过期 410；响应 Cache-Control: no-store。
 */
const MAX_WAIT_MS = 5_000
const MAX_ACTION_ID_LENGTH = 128

function toResponse(lookup: NonNullable<Awaited<ReturnType<typeof readUnlockStatus>>>): UnlockStatusResponse {
  return {
    actionId: lookup.actionId,
    status: lookup.status,
    at: lookup.at,
    reason: lookup.reason,
  }
}

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'cache-control', 'no-store')

  const device = await requireDevice(event, { touchSession: false })
  const query = getQuery(event)

  const actionId = typeof query.actionId === 'string' ? query.actionId.trim() : ''
  if (!actionId || actionId.length > MAX_ACTION_ID_LENGTH) {
    throw createError({ statusCode: 400, message: 'actionId 必填，且不超过 128 个字符' })
  }

  const rawWait = Number(query.waitMs)
  const waitMs = Number.isFinite(rawWait) && rawWait > 0
    ? Math.min(Math.floor(rawWait), MAX_WAIT_MS)
    : 0

  const initial = await readUnlockStatus(actionId, device.id)
  if (!initial) {
    // 不区分“不存在”和“不是自己的”，避免跨设备探测
    throw createError({
      statusCode: 404,
      message: '开锁动作不存在',
      data: { code: 'unlock_action_not_found' },
    })
  }
  if (initial.gone) {
    throw createError({
      statusCode: 410,
      message: '开锁记录已过期',
      data: { code: 'unlock_action_gone' },
    })
  }

  let response = toResponse(initial)

  if (waitMs > 0 && response.status === 'pending') {
    response = await new Promise<UnlockStatusResponse>((resolve) => {
      let settled = false
      let unsubscribe: (() => void) | null = null
      let timer: ReturnType<typeof setTimeout> | undefined

      const finish = (result: UnlockStatusResponse) => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        unsubscribe?.()
        resolve(result)
      }

      unsubscribe = registerUnlockWaiter(actionId, (result) => finish(result))

      timer = setTimeout(() => {
        void (async () => {
          try {
            const latest = await readUnlockStatus(actionId, device.id)
            finish(latest ? toResponse(latest) : response)
          } catch (err) {
            log.warn('device.unlock_status.wait_reread_failed', {
              device: device.publicId,
              actionId,
              message: (err as Error).message,
            })
            finish(response)
          }
        })()
      }, waitMs)
      timer.unref?.()
    })
  }

  return response
})
