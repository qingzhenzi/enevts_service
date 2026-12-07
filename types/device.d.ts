/** 通过设备令牌认证后的请求主体（不是用户，不进 session） */
interface DevicePrincipal {
  id: number
  publicId: string
  name: string
  tokenId: number
  heartbeatIntervalSec: number
  lastSeenAt: Date | null
}
