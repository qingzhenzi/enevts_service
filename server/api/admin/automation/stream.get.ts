import { createEventStream } from 'h3'
import { subscribeAutomation } from '~~/server/utils/automation/events'

/**
 * 联动运行实时流（设计 §8.7、§10.1）。
 *
 * GET /api/admin/automation/stream
 * - 只推增量 run.updated 事件，不推全量；全量请走 /api/admin/automation/runs；
 * - 15s 心跳保活，断开时取消总线订阅并清理定时器；
 * - 禁止中间层缓存/缓冲（cache-control: no-store、x-accel-buffering: no）。
 */
const HEARTBEAT_INTERVAL_MS = 15_000

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  setResponseHeaders(event, {
    'cache-control': 'no-store',
    'x-accel-buffering': 'no',
  })

  const stream = createEventStream(event)
  let closed = false

  const push = (message: { event?: string; data: string }) => {
    if (closed) return
    // 连接关闭后 push 会自行忽略；再兜一层 catch，避免 unhandled rejection
    void stream.push(message).catch(() => {})
  }

  const heartbeat = setInterval(() => {
    // h3 的 createEventStream 只暴露 push（不支持 SSE comment 行），
    // 因此用命名 ping 事件代替注释心跳：EventSource 不会把它派发到 onmessage，
    // 既保活又不会被前端误当成 run.updated 解析。
    push({ event: 'ping', data: '' })
  }, HEARTBEAT_INTERVAL_MS)
  ;(heartbeat as unknown as { unref?: () => void }).unref?.()

  const unsubscribe = subscribeAutomation((payload) => {
    // 用默认 message 事件（浏览器 EventSource.onmessage）推 JSON；
    // 事件类型由 payload.type 区分，方便前端按 type 分发。
    push({ data: JSON.stringify(payload) })
  })

  stream.onClosed(() => {
    if (closed) return
    closed = true
    clearInterval(heartbeat)
    unsubscribe()
  })

  // 立即发一个 ping，让浏览器尽快进入 open；不携带任何全量数据
  push({ event: 'ping', data: '' })

  try {
    await stream.send()
  } finally {
    if (!closed) {
      closed = true
      clearInterval(heartbeat)
      unsubscribe()
    }
  }
})
