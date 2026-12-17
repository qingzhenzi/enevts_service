import { formatTerminalBrand } from '~~/shared/terminal'
import { getAppSettings } from '../../utils/settings'

export default defineEventHandler(async (event) => {
  // 轻量配置读取，不刷新在线会话；心跳仍负责设备在线状态。
  await requireDevice(event, { touchSession: false })
  const settings = await getAppSettings()

  return {
    ok: true,
    brandMark: formatTerminalBrand(settings.terminalBrand),
  }
})
