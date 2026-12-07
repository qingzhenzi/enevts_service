export default defineEventHandler(async (event) => {
  const device = await requireDevice(event, { forceTouch: true })

  return {
    ok: true,
    // 设备可据此校准本地时钟，减少 occurredAt 漂移
    serverTime: new Date().toISOString(),
    device: {
      publicId: device.publicId,
      name: device.name,
    },
    config: {
      heartbeatIntervalSec: device.heartbeatIntervalSec,
    },
  }
})
