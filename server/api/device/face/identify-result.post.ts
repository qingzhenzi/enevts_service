import type { UnlockResult } from '~~/shared/automation'
import { triggerAutomation } from '~~/server/utils/automation/engine'
import { currentTrace } from '~~/server/utils/trace'

/**
 * 人脸 1:N 识别回执（设计 §6.7.1、§10.2）。
 *
 * 与 verify-result 使用同一套 unlock 字段与状态；未命中/未配置联动时不返回 unlock。
 * `__challengeId` / `__personId` 是 consumeFaceReceipt 的内部字段，返回前剥离。
 */
export default defineEventHandler(async (event) => {
  const device = await requireDevice(event)
  const body = await readObjectBody(event)

  const receipt = typeof body.receipt === 'string' ? body.receipt.trim() : ''
  if (!receipt || receipt.length > 8_192) {
    throw createError({ statusCode: 400, message: 'receipt 必填，且不超过 8192 个字符' })
  }

  const result = await consumeFaceReceipt({ device, receipt, expectedPurpose: 'identify' })

  const internal = result as typeof result & {
    __challengeId?: string | null
    __personId?: number | null
  }
  const { __challengeId, __personId, ...publicResult } = internal

  let unlock: UnlockResult | null = null

  // 识别失败（no_match / 活体失败 / 已停用）不触发联动，P0 只做正向
  if (result.verified === true && __personId != null) {
    const automation = await triggerAutomation({
      type: 'face.verified',
      sourceDeviceId: device.id,
      personId: __personId,
      triggerRef: __challengeId ?? null,
      traceId: currentTrace()?.traceId,
      payload: {
        endpoint: 'face/identify-result',
        decision: result.decision,
      },
    })
    if (automation.unlock) unlock = automation.unlock
  }

  log.info('device.face.identify_result', {
    device: device.publicId,
    verified: result.verified,
    decision: result.decision,
    unlock: unlock?.status ?? null,
  })

  return unlock ? { ...publicResult, unlock } : publicResult
})
