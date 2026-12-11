import type { UnlockResult } from '~~/shared/automation'
import { triggerAutomation } from '~~/server/utils/automation/engine'
import { currentTrace } from '~~/server/utils/trace'

/**
 * 人脸 1:1 回执（设计 §6.7.1）。
 *
 * 命中开锁规则时响应新增 `unlock`；未命中（仅打卡终端）不返回该字段，老终端完全不受影响。
 * `__challengeId` / `__personId` 是 consumeFaceReceipt 的内部字段，只用于联动定位，
 * 返回终端前必须剥离，不能泄露内部 id。
 */
export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const receipt = typeof body.receipt === 'string' ? body.receipt.trim() : ''
  if (!receipt || receipt.length > 8_192) {
    throw createError({ statusCode: 400, message: 'receipt 必填，且不超过 8192 个字符' })
  }

  const result = await consumeFaceReceipt({ device, receipt, expectedPurpose: 'verify' })

  const internal = result as typeof result & {
    __challengeId?: string | null
    __personId?: number | null
  }
  const { __challengeId, __personId, ...publicResult } = internal

  let unlock: UnlockResult | null = null

  // P0 只做正向触发：识别失败不触发联动；enroll 永不触发
  if (result.verified === true && result.decision !== 'enrolled' && __personId != null) {
    const automation = await triggerAutomation({
      type: 'face.verified',
      sourceDeviceId: device.id,
      personId: __personId,
      triggerRef: __challengeId ?? null,
      traceId: currentTrace()?.traceId,
      payload: {
        endpoint: 'face/verify-result',
        decision: result.decision,
      },
    })
    if (automation.unlock) unlock = automation.unlock
  }

  log.info('device.face.verify_result', {
    device: device.publicId,
    verified: result.verified,
    decision: result.decision,
    unlock: unlock?.status ?? null,
  })

  return unlock ? { ...publicResult, unlock } : publicResult
})
