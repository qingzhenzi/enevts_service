import { formatTerminalBrand } from '~~/shared/terminal'
import { getAppSettings } from '../../utils/settings'

export default defineEventHandler(async (event) => {
  const device = await requireDevice(event, { forceTouch: true })
  const settings = await getAppSettings()

  return {
    ok: true,
    // 设备可据此校准本地时钟，减少 occurredAt 漂移
    serverTime: new Date().toISOString(),
    device: {
      publicId: device.publicId,
      name: device.name,
      // 终端只拿自己的显示/策略配置；不包含任何密钥。
      meta: device.meta ?? null,
    },
    config: {
      heartbeatIntervalSec: device.heartbeatIntervalSec,
      brandMark: formatTerminalBrand(settings.terminalBrand),
    },
  }
})
