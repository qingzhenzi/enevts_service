import { defineWebSocketHandler } from 'h3'
import { wsHub } from '~~/server/utils/automation/ws-hub'
import { log } from '~~/server/utils/trace'

/**
 * 设备下行 WebSocket（设计 §7.3）。
 *
 * - 只支持 Node preset（Nitro experimental.websocket）；serverless 不可用。
 * - 连接后 3s 内必须发 hello（设备令牌 + HMAC），否则 4001 关闭。
 * - 帧：hello / hello.ok / command / ack / state / ping / pong。
 * - 上行 `ack` 按 actionId resolve 对应的 in-flight 请求（门锁开锁同步等它）。
 *
 * 注意：鉴权、限流、nonce 防重放都在 ws-hub 内复用现有设备身份体系，
 * 本文件只做 crossws 生命周期适配，不在这里写业务逻辑。
 */
export default defineWebSocketHandler({
  open(peer) {
    wsHub.onOpen(peer as any)
  },

  async message(peer, message) {
    let text = ''
    try {
      text = message.text()
    } catch {
      log.warn('automation.ws.message_decode_failed', { peerId: peer.id })
      return
    }

    try {
      await wsHub.handleMessage(peer as any, text)
    } catch (err) {
      // 单帧处理失败不能把连接打挂
      log.error('automation.ws.message_failed', {
        peerId: peer.id,
        message: (err as Error).message,
      })
    }
  },

  close(peer) {
    wsHub.onClose(peer as any)
  },

  error(peer, error) {
    log.warn('automation.ws.error', {
      peerId: peer.id,
      message: (error as Error)?.message,
    })
  },
})
