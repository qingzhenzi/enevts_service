/**
 * 联动实时流事件总线（设计 §8.7）。
 *
 * 纯 Node 进程内发布/订阅：
 * - 不 import Nuxt / Nitro / DB，单测可以直接 import；
 * - 订阅者异常必须隔离，任何一个订阅者抛错都不能影响引擎和别的订阅者；
 * - 只承载增量事件（run.updated），全量数据仍由 REST 列表接口提供。
 *
 * 总线挂在 globalThis 上而不是模块局部变量：Nitro 打包 / dev HMR 可能让
 * engine 和 API 路由拿到不同的模块实例，挂 globalThis 才能保证它们是同一个总线。
 */

export interface AutomationStreamEvent {
  type: 'run.updated'
  runId: number
  ruleId: number | null
  status: string
  reason: string | null
  sourceDeviceId: number | null
  deviceIds: number[]
  at: string
}

export type AutomationStreamListener = (event: AutomationStreamEvent) => void

interface AutomationStreamBus {
  listeners: Set<AutomationStreamListener>
}

const globalRef = globalThis as typeof globalThis & {
  __automationStreamBus?: AutomationStreamBus
}

const bus: AutomationStreamBus = (globalRef.__automationStreamBus ??= {
  listeners: new Set<AutomationStreamListener>(),
})

/**
 * 订阅联动运行事件。
 *
 * 返回取消订阅函数；重复调用取消函数是安全的。取消只影响本次订阅，
 * 不会清掉其他订阅者。
 */
export function subscribeAutomation(listener: AutomationStreamListener): () => void {
  if (typeof listener !== 'function') return () => {}

  bus.listeners.add(listener)
  let subscribed = true

  return () => {
    if (!subscribed) return
    subscribed = false
    bus.listeners.delete(listener)
  }
}

/**
 * 发布一条联动运行事件。
 *
 * 遍历订阅者快照，因此订阅者在回调里取消订阅不会让后面的订阅者漏收。
 * 每个订阅者单独 try/catch：异常只吞掉并继续投递给下一个订阅者。
 */
export function emitAutomationRun(event: AutomationStreamEvent): void {
  for (const listener of [...bus.listeners]) {
    try {
      listener(event)
    } catch {
      // 订阅者（SSE 连接等）异常不能影响联动执行主流程
    }
  }
}
