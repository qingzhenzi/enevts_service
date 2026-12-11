/**
 * 下行通道抽象（设计 §3.4、§7.7 ADR-001）。
 *
 * 业务代码只依赖 `DeviceChannel.deliver/request`；P0 实现是 WS，P2 换 MQTT 时
 * 只需要新增一个 channel 实现，engine 不动。
 *
 * 另外承载「开锁状态长轮询」的进程内 waiter 表：
 * `Map<actionId, Set<resolver>>`，由 engine 在 ack/nack/unknown 时唤醒。
 * （多实例部署时 waiter 只在单机内存里，需要共享 pub/sub，P2 与多实例一起做。）
 */
import type { DeviceTransport, UnlockStatusResponse } from '../../../shared/automation'
import {
  assertTransportSupported,
  wsHub,
  type CommandAck,
  type OutboundCommand,
  type SendHandlers,
} from './ws-hub'

export interface RequestOptions {
  /** 超时后、TTL 内到达的迟到 ack（用于后台 partial(late_ack)，不改写已返回的终端响应） */
  onLateAck?: (ack: CommandAck) => void
}

/** 一条下行通道：`send` 异步投递，`request` 同步等 ack */
export interface DeviceChannel {
  isOnline(deviceId: number): boolean
  send(deviceId: number, command: OutboundCommand, handlers?: SendHandlers): void
  request(
    deviceId: number,
    command: OutboundCommand,
    timeoutMs: number,
    options?: RequestOptions,
  ): Promise<CommandAck>
}

class WsDeviceChannel implements DeviceChannel {
  isOnline(deviceId: number): boolean {
    return wsHub.isOnline(deviceId)
  }

  send(deviceId: number, command: OutboundCommand, handlers: SendHandlers = {}): void {
    wsHub.send(deviceId, command, handlers)
  }

  request(
    deviceId: number,
    command: OutboundCommand,
    timeoutMs: number,
    options: RequestOptions = {},
  ): Promise<CommandAck> {
    return wsHub.request(deviceId, command, timeoutMs, { onLateAck: options.onLateAck })
  }
}

const wsChannel = new WsDeviceChannel()

/**
 * 按 transport 取通道。P0 除 mqtt/local 外都落到 WS（老设备 transport 默认 http，
 * 但被控设备实际都走 WS 下行，这里不因默认值拒绝）。
 */
export function getDeviceChannel(transport?: DeviceTransport | string | null): DeviceChannel {
  assertTransportSupported(transport)
  return wsChannel
}

// ---------------------------------------------------------------------------
// 开锁状态长轮询 waiter
// ---------------------------------------------------------------------------

export type UnlockWaiter = (result: UnlockStatusResponse) => void

const MAX_WAITERS = 5_000
const unlockWaiters = new Map<string, Set<UnlockWaiter>>()

/** 注册 waiter；返回取消函数（请求超时/客户端断开时调用） */
export function registerUnlockWaiter(actionId: string, waiter: UnlockWaiter): () => void {
  if (unlockWaiters.size >= MAX_WAITERS) {
    // 进程内兜底：超过上限时丢掉最早注册的一批，避免恶意长轮询打爆内存
    const oldest = unlockWaiters.keys().next().value
    if (oldest !== undefined) unlockWaiters.delete(oldest)
  }

  let set = unlockWaiters.get(actionId)
  if (!set) {
    set = new Set()
    unlockWaiters.set(actionId, set)
  }
  set.add(waiter)

  return () => {
    const current = unlockWaiters.get(actionId)
    if (!current) return
    current.delete(waiter)
    if (current.size === 0) unlockWaiters.delete(actionId)
  }
}

/** ack/nack/unknown 时唤醒所有等待该 actionId 的长轮询 */
export function notifyUnlockWaiters(actionId: string, result: UnlockStatusResponse): void {
  const set = unlockWaiters.get(actionId)
  if (!set || set.size === 0) return
  unlockWaiters.delete(actionId)
  for (const waiter of set) {
    try {
      waiter(result)
    } catch {
      // waiter 自身错误不能影响主流程
    }
  }
}

/** 测试/诊断用 */
export function unlockWaiterCount(actionId?: string): number {
  if (actionId) return unlockWaiters.get(actionId)?.size ?? 0
  let total = 0
  for (const set of unlockWaiters.values()) total += set.size
  return total
}
