/** 通过设备令牌认证后的请求主体（不是用户，不进 session） */
interface DevicePrincipal {
  id: number
  publicId: string
  name: string
  tokenId: number
  heartbeatIntervalSec: number
  lastSeenAt: Date | null
  /** 设备级配置，faceGroup 决定 1:N 检索分组 */
  meta?: Record<string, unknown> | null
}
