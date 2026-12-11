import { afterEach, describe, expect, it } from 'vitest'
import {
  emitAutomationRun,
  subscribeAutomation,
  type AutomationStreamEvent,
} from '../../server/utils/automation/events'

// 事件总线是进程内单例（挂 globalThis），每个用例必须取消自己的订阅，
// 否则会污染后续用例的接收数组。
const cleanups: Array<() => void> = []

function subscribe(listener: (event: AutomationStreamEvent) => void): () => void {
  const unsubscribe = subscribeAutomation(listener)
  cleanups.push(unsubscribe)
  return unsubscribe
}

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
})

function sampleEvent(overrides: Partial<AutomationStreamEvent> = {}): AutomationStreamEvent {
  return {
    type: 'run.updated',
    runId: 42,
    ruleId: 7,
    status: 'succeeded',
    reason: null,
    sourceDeviceId: 3,
    deviceIds: [8, 9],
    at: '2026-12-10T10:00:00.000Z',
    ...overrides,
  }
}

describe('automation events 总线', () => {
  it('订阅者收到事件，所有字段原样透传', () => {
    const received: AutomationStreamEvent[] = []
    subscribe((event) => received.push(event))

    const event = sampleEvent()
    emitAutomationRun(event)

    expect(received).toEqual([event])
    expect(received[0]).toMatchObject({
      type: 'run.updated',
      runId: 42,
      ruleId: 7,
      status: 'succeeded',
      reason: null,
      sourceDeviceId: 3,
      deviceIds: [8, 9],
      at: '2026-12-10T10:00:00.000Z',
    })
  })

  it('reason / ruleId / sourceDeviceId 为 null 时也原样透传', () => {
    const received: AutomationStreamEvent[] = []
    subscribe((event) => received.push(event))

    const event = sampleEvent({
      runId: 43,
      ruleId: null,
      reason: 'late_ack',
      sourceDeviceId: null,
      deviceIds: [],
      status: 'partial',
    })
    emitAutomationRun(event)

    expect(received).toHaveLength(1)
    expect(received[0]).toEqual(event)
  })

  it('取消订阅后不再收到事件，重复取消是安全的', () => {
    const received: AutomationStreamEvent[] = []
    const unsubscribe = subscribe((event) => received.push(event))

    emitAutomationRun(sampleEvent({ runId: 100 }))
    unsubscribe()
    unsubscribe()

    emitAutomationRun(sampleEvent({ runId: 101 }))

    expect(received.map((event) => event.runId)).toEqual([100])
  })

  it('多个订阅者各自独立收到同一事件', () => {
    const first: number[] = []
    const second: number[] = []
    const unsubscribeFirst = subscribe((event) => first.push(event.runId))
    subscribe((event) => second.push(event.runId))

    emitAutomationRun(sampleEvent({ runId: 201 }))
    unsubscribeFirst()
    emitAutomationRun(sampleEvent({ runId: 202 }))

    expect(first).toEqual([201])
    expect(second).toEqual([201, 202])
  })

  it('单个订阅者抛错被隔离：不影响其他订阅者，也不影响后续事件', () => {
    const calls: string[] = []
    subscribe(() => {
      calls.push('throw')
      throw new Error('subscriber boom')
    })
    subscribe(() => {
      calls.push('ok')
    })

    expect(() => emitAutomationRun(sampleEvent({ runId: 301 }))).not.toThrow()
    expect(calls).toEqual(['throw', 'ok'])

    expect(() => emitAutomationRun(sampleEvent({ runId: 302 }))).not.toThrow()
    expect(calls).toEqual(['throw', 'ok', 'throw', 'ok'])
  })

  it('订阅者在回调里取消自己不会让后续订阅者漏收', () => {
    const received: string[] = []
    let unsubscribeSelf: (() => void) | null = null

    unsubscribeSelf = subscribe((event) => {
      received.push(`self:${event.runId}`)
      unsubscribeSelf?.()
    })
    subscribe((event) => received.push(`next:${event.runId}`))

    emitAutomationRun(sampleEvent({ runId: 401 }))

    expect(received).toEqual(['self:401', 'next:401'])
  })

  it('没有订阅者时发布事件不抛错', () => {
    expect(() => emitAutomationRun(sampleEvent({ runId: 501 }))).not.toThrow()
  })
})
