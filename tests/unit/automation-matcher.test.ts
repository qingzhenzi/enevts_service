import { describe, expect, it } from 'vitest'
import type { AutomationRule } from '../../shared/automation'
import {
  evaluateCondition,
  evaluatePersonMatch,
  evaluateTimeWindow,
  isTriggerMatched,
  matchRules,
} from '../../server/utils/automation/matcher'
import {
  canBindActionToTrigger,
  canDispatchAction,
  isActionAllowedForKind,
  isDoorAction,
  isManualActionSupported,
  validateActionBinding,
  validateRuleBindings,
} from '../../server/utils/automation/capabilities'

function rule(overrides: Partial<AutomationRule> = {}): AutomationRule {
  return {
    id: 1,
    siteId: null,
    name: 'rule',
    enabled: true,
    priority: 100,
    trigger: { type: 'face.verified' },
    conditions: [],
    actions: [],
    cooldownMs: 0,
    maxRunsPerDay: null,
    stopOnError: false,
    version: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

const person = { id: 7, department: '研发部', tags: ['vip'] }

describe('matchRules 触发匹配', () => {
  it('按 type + trigger.params 命中', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', sourceDeviceId: 12, personId: 7, receivedAt: new Date() },
      rules: [
        rule({ id: 1, trigger: { type: 'face.verified', params: { terminalDeviceId: 12 } } }),
        rule({ id: 2, trigger: { type: 'face.verified', params: { terminalDeviceId: 13 } } }),
        rule({ id: 3, trigger: { type: 'access.verified' } }),
      ],
    })

    expect(result.matched.map(r => r.id)).toEqual([1])
    expect(result.reasons.find(r => r.ruleId === 2)?.reason).toBe('trigger_params_mismatch')
    expect(result.reasons.find(r => r.ruleId === 3)?.reason).toBe('trigger_type_mismatch')
  })

  it('decision/personId 参数也参与匹配', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', sourceDeviceId: 1, personId: 7, decision: 'match', receivedAt: new Date() },
      rules: [
        rule({ id: 1, trigger: { type: 'face.verified', params: { decision: 'match' } } }),
        rule({ id: 2, trigger: { type: 'face.verified', params: { personId: 8 } } }),
      ],
    })
    expect(result.matched.map(r => r.id)).toEqual([1])
  })

  it('停用规则不命中并给出 disabled 原因', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', receivedAt: new Date() },
      rules: [rule({ id: 1, enabled: false })],
    })
    expect(result.matched).toHaveLength(0)
    expect(result.reasons[0]?.reason).toBe('disabled')
  })

  it('按 priority DESC, id ASC 排序', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', receivedAt: new Date() },
      rules: [
        rule({ id: 3, priority: 100 }),
        rule({ id: 1, priority: 100 }),
        rule({ id: 2, priority: 300 }),
      ],
    })
    expect(result.matched.map(r => r.id)).toEqual([2, 1, 3])
  })
})

describe('time.window 条件', () => {
  // 2026-12-10 是周四；10:00 Asia/Shanghai == 02:00Z
  const thu10 = new Date('2026-12-10T02:00:00Z')
  // 2026-12-11 是周五；周六 02:00 Asia/Shanghai == 周五 18:00Z
  const sat02 = new Date('2026-12-11T18:00:00Z')

  it('普通窗口 + 星期过滤', () => {
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '09:00', to: '18:00', days: [4] }, thu10)).toBe(true)
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '09:00', to: '18:00', days: [3] }, thu10)).toBe(false)
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '11:00', to: '18:00' }, thu10)).toBe(false)
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '09:00', to: '18:00' }, thu10)).toBe(true)
  })

  it('跨零点 22:00–06:00：凌晨段归属前一天', () => {
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '22:00', to: '06:00', days: [5] }, sat02)).toBe(true)
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '22:00', to: '06:00', days: [6] }, sat02)).toBe(false)
    const sat12 = new Date('2026-12-12T04:00:00Z') // 周六 12:00
    expect(evaluateTimeWindow({ tz: 'Asia/Shanghai', from: '22:00', to: '06:00' }, sat12)).toBe(false)
  })

  it('非法时区回退 defaultTz 而不是抛异常', () => {
    expect(evaluateTimeWindow({ tz: 'Not/AZone', from: '09:00', to: '18:00' }, thu10, 'Asia/Shanghai')).toBe(true)
  })

  it('条件失败时给出 condition_failed 原因，且用 receivedAt 求值', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', receivedAt: thu10 },
      rules: [rule({ id: 1, conditions: [{ type: 'time.window', params: { tz: 'Asia/Shanghai', from: '20:00', to: '22:00' } }] })],
    })
    expect(result.matched).toHaveLength(0)
    expect(result.reasons[0]?.reason).toBe('condition_failed:time.window')
  })
})

describe('person.match / direction / device.state 条件', () => {
  it('personIds/departments/tags 命中', () => {
    const base = { type: 'face.verified' as const, personId: 7, receivedAt: new Date() }
    expect(matchRules({
      trigger: base,
      rules: [rule({ id: 1, conditions: [{ type: 'person.match', params: { personIds: [7] } }] })],
      person,
    }).matched).toHaveLength(1)
    expect(matchRules({
      trigger: base,
      rules: [rule({ id: 1, conditions: [{ type: 'person.match', params: { departments: ['研发部'] } }] })],
      person,
    }).matched).toHaveLength(1)
    expect(matchRules({
      trigger: base,
      rules: [rule({ id: 1, conditions: [{ type: 'person.match', params: { tags: ['staff', 'vip'] } }] })],
      person,
    }).matched).toHaveLength(1)
  })

  it('缺 person 信息时 fail-closed', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', personId: 7, receivedAt: new Date() },
      rules: [rule({ id: 1, conditions: [{ type: 'person.match', params: { departments: ['研发部'] } }] })],
    })
    expect(result.matched).toHaveLength(0)
    expect(result.reasons[0]?.reason).toBe('condition_failed:person.match')
  })

  it('direction 只对带方向的事件生效', () => {
    expect(matchRules({
      trigger: { type: 'access.verified', direction: 'in', receivedAt: new Date() },
      rules: [rule({ id: 1, trigger: { type: 'access.verified' }, conditions: [{ type: 'direction', params: { direction: 'in' } }] })],
    }).matched).toHaveLength(1)

    expect(matchRules({
      trigger: { type: 'access.verified', direction: 'out', receivedAt: new Date() },
      rules: [rule({ id: 1, trigger: { type: 'access.verified' }, conditions: [{ type: 'direction', params: { direction: 'in' } }] })],
    }).matched).toHaveLength(0)

    expect(matchRules({
      trigger: { type: 'access.verified', receivedAt: new Date() },
      rules: [rule({ id: 1, trigger: { type: 'access.verified' }, conditions: [{ type: 'direction', params: { direction: 'in' } }] })],
    }).matched).toHaveLength(0)
  })

  it('device.state 按状态快照判断', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', deviceStates: { 9: 'on' }, receivedAt: new Date() },
      rules: [rule({ id: 1, conditions: [{ type: 'device.state', params: { deviceId: 9, state: 'on' } }] })],
    })
    expect(result.matched).toHaveLength(1)
  })
})

describe('capabilities 白名单与门锁绑定', () => {
  it('door.* 只能绑定正向触发', () => {
    expect(isDoorAction('door.unlock')).toBe(true)
    expect(canBindActionToTrigger('door.unlock', 'face.verified')).toBe(true)
    expect(canBindActionToTrigger('door.unlock', 'access.verified')).toBe(true)
    expect(canBindActionToTrigger('door.unlock', 'manual')).toBe(true)
    expect(canBindActionToTrigger('door.unlock', 'face.rejected')).toBe(false)
    expect(canBindActionToTrigger('door.hold', 'device.offline')).toBe(false)
  })

  it('动作 → kind 白名单', () => {
    expect(isActionAllowedForKind('door.unlock', 'door')).toBe(true)
    expect(isActionAllowedForKind('door.unlock', 'terminal')).toBe(false)
    expect(isActionAllowedForKind('lamp.set', 'lamp')).toBe(true)
    expect(isActionAllowedForKind('speaker.tts', 'lamp')).toBe(false)
  })

  it('手动动作只支持可控类型', () => {
    expect(isManualActionSupported('door.unlock')).toBe(true)
    expect(isManualActionSupported('lamp.on')).toBe(true)
    expect(isManualActionSupported('webhook.post')).toBe(false)
    expect(isManualActionSupported('delay')).toBe(false)
  })

  it('保存校验：能力缺失/kind 不符/负向触发都拒绝', () => {
    expect(validateActionBinding({
      triggerType: 'face.verified',
      actionType: 'door.unlock',
      device: { id: 7, kind: 'door', capabilities: ['door.unlock'], status: 'active' },
    }).ok).toBe(true)

    expect(validateActionBinding({
      triggerType: 'face.verified',
      actionType: 'door.unlock',
      device: { id: 7, kind: 'terminal', capabilities: ['relay.pulse'], status: 'active' },
    }).ok).toBe(false)

    expect(validateActionBinding({
      triggerType: 'face.verified',
      actionType: 'door.unlock',
      device: { id: 7, kind: 'door', capabilities: null, status: 'active' },
    }).ok).toBe(false)

    expect(validateActionBinding({
      triggerType: 'face.rejected',
      actionType: 'door.unlock',
      device: { id: 7, kind: 'door', capabilities: ['door.unlock'], status: 'active' },
    }).ok).toBe(false)
  })

  it('规则级校验汇总错误', () => {
    const result = validateRuleBindings({
      triggerType: 'face.rejected',
      actions: [{ type: 'door.unlock', deviceId: 7 }, { type: 'lamp.set', deviceId: 8 }],
      devices: [
        { id: 7, kind: 'door', capabilities: ['door.unlock'] },
        { id: 8, kind: 'lamp', capabilities: ['lamp.set'] },
      ],
    })
    expect(result.ok).toBe(false)
    expect(result.errors.some(e => e.includes('正向触发'))).toBe(true)
  })

  it('运行时宽松校验兼容老设备空 capabilities', () => {
    expect(canDispatchAction({ id: 7, kind: 'door', capabilities: [], status: 'active' }, 'door.unlock')).toBe(true)
    expect(canDispatchAction({ id: 7, kind: 'door', capabilities: ['door.state'], status: 'active' }, 'door.unlock')).toBe(false)
    expect(canDispatchAction({ id: 7, kind: 'door', capabilities: ['door.unlock'], status: 'disabled' }, 'door.unlock')).toBe(false)
  })
})

describe('触发参数矩阵', () => {
  it('terminalDeviceId / decision / level / irMode / method / direction / actorId 都会参与匹配', () => {
    expect(isTriggerMatched(
      { type: 'face.verified', params: { terminalDeviceId: 12, decision: 'match', level: 'L2', irMode: 'required' } },
      { type: 'face.verified', sourceDeviceId: 12, decision: 'match', level: 'L2', irMode: 'required' },
    )).toBe(true)

    expect(isTriggerMatched(
      { type: 'access.verified', params: { method: 'card', direction: 'in' } },
      { type: 'access.verified', method: 'card', direction: 'in' },
    )).toBe(true)

    expect(isTriggerMatched(
      { type: 'manual', params: { actorId: 5 } },
      { type: 'manual', actorId: 5 },
    )).toBe(true)
  })

  it('任一参数不一致都不命中', () => {
    expect(isTriggerMatched(
      { type: 'face.verified', params: { terminalDeviceId: 12 } },
      { type: 'face.verified', sourceDeviceId: 13 },
    )).toBe(false)

    expect(isTriggerMatched(
      { type: 'face.verified', params: { level: 'L2' } },
      { type: 'face.verified', level: 'L1' },
    )).toBe(false)

    // 触发要求 reason，但事件没有 reason（null）也不命中
    expect(isTriggerMatched(
      { type: 'face.rejected', params: { reason: 'liveness_failed' } },
      { type: 'face.rejected', reason: null },
    )).toBe(false)
  })

  it('params 省略或为空对象表示该类型全部命中，未知参数忽略', () => {
    expect(isTriggerMatched({ type: 'face.verified' }, { type: 'face.verified' })).toBe(true)
    expect(isTriggerMatched({ type: 'face.verified', params: {} }, { type: 'face.verified', sourceDeviceId: 1 })).toBe(true)
    expect(isTriggerMatched(
      { type: 'face.verified', params: { somethingUnknown: 'x' } as any },
      { type: 'face.verified' },
    )).toBe(true)
  })
})

describe('time.window 边界与缺省值', () => {
  const thu10 = new Date('2026-12-10T02:00:00Z') // 周四 10:00 Asia/Shanghai
  const tz = 'Asia/Shanghai'

  it('只给 from：从该时刻到当天结束', () => {
    expect(evaluateTimeWindow({ tz, from: '09:00' }, new Date('2026-12-10T00:59:00Z'))).toBe(false) // 08:59
    expect(evaluateTimeWindow({ tz, from: '09:00' }, new Date('2026-12-10T01:00:01Z'))).toBe(true) // 09:00:01
    expect(evaluateTimeWindow({ tz, from: '09:00' }, new Date('2026-12-10T15:59:00Z'))).toBe(true) // 23:59
  })

  it('只给 to：从 00:00 到该时刻（不含）', () => {
    expect(evaluateTimeWindow({ tz, to: '18:00' }, thu10)).toBe(true)
    expect(evaluateTimeWindow({ tz, to: '10:00' }, thu10)).toBe(false) // 恰好 10:00，不含
    expect(evaluateTimeWindow({ tz, to: '10:01' }, thu10)).toBe(true)
  })

  it('from === to 视为全天；只给 days 只按星期过滤', () => {
    expect(evaluateTimeWindow({ tz, from: '10:00', to: '10:00' }, thu10)).toBe(true)
    expect(evaluateTimeWindow({ tz, days: [4] }, thu10)).toBe(true)
    expect(evaluateTimeWindow({ tz, days: [3] }, thu10)).toBe(false)
    expect(evaluateTimeWindow({}, thu10)).toBe(true)
  })

  it('跨零点两侧的边界：22:00 含、06:00 不含', () => {
    const params = { tz, from: '22:00', to: '06:00' }
    expect(evaluateTimeWindow(params, new Date('2026-12-11T14:00:00Z'))).toBe(true) // 周六 22:00
    expect(evaluateTimeWindow(params, new Date('2026-12-11T13:59:00Z'))).toBe(false) // 周六 21:59
    expect(evaluateTimeWindow(params, new Date('2026-12-11T21:59:00Z'))).toBe(true) // 周日 05:59
    expect(evaluateTimeWindow(params, new Date('2026-12-11T22:00:00Z'))).toBe(false) // 周日 06:00
  })

  it('跨零点的凌晨段按前一天映射星期', () => {
    // 2026-12-14 周一 01:00 +08 == 2026-12-13T17:00Z；归属周日（0）
    const params = { tz, from: '22:00', to: '06:00' }
    expect(evaluateTimeWindow({ ...params, days: [0] }, new Date('2026-12-13T17:00:00Z'))).toBe(true)
    expect(evaluateTimeWindow({ ...params, days: [1] }, new Date('2026-12-13T17:00:00Z'))).toBe(false)
  })

  it('tz 缺省时使用 defaultTz', () => {
    expect(evaluateTimeWindow({ from: '09:00', to: '18:00' }, thu10, tz)).toBe(true)
    expect(evaluateTimeWindow({ from: '01:00', to: '03:00' }, thu10, 'UTC')).toBe(true)
    // 同时非法 tz + 非法 defaultTz 时回退 UTC，不抛异常
    expect(evaluateTimeWindow({ tz: 'X', from: '01:00', to: '03:00' }, thu10, 'Y')).toBe(true)
  })
})

describe('person.match 组合语义与数据回退', () => {
  it('多个维度之间是 AND：personId 命中但部门不命中 → 不命中', () => {
    expect(evaluatePersonMatch(
      { personIds: [7], departments: ['市场部'] },
      { type: 'face.verified', personId: 7 },
      person,
    )).toBe(false)
  })

  it('事件没带 personId 时用 person.id', () => {
    expect(evaluatePersonMatch({ personIds: [7] }, { type: 'face.verified' }, person)).toBe(true)
  })

  it('部门/标签可从事件字段回退', () => {
    expect(evaluatePersonMatch(
      { departments: ['研发部'] },
      { type: 'face.verified', personId: 7, department: '研发部' },
    )).toBe(true)
    expect(evaluatePersonMatch(
      { tags: ['vip'] },
      { type: 'face.verified', personId: 7, tags: ['staff', 'vip'] },
    )).toBe(true)
  })

  it('空参数不限制人群，即使没有 person 信息也放行', () => {
    expect(evaluatePersonMatch({}, { type: 'face.verified' })).toBe(true)
    expect(evaluatePersonMatch(undefined, { type: 'face.verified' })).toBe(true)
  })
})

describe('条件失败关闭与求值顺序', () => {
  it('未知条件类型 / 非法参数一律不命中', () => {
    expect(evaluateCondition({ type: 'unknown' as any }, {
      event: { type: 'face.verified' }, defaultTz: 'Asia/Shanghai', now: new Date(),
    })).toBe(false)

    expect(evaluateCondition({ type: 'direction', params: { direction: 'sideways' as any } }, {
      event: { type: 'access.verified', direction: 'in' }, defaultTz: 'Asia/Shanghai', now: new Date(),
    })).toBe(false)

    expect(evaluateCondition({ type: 'device.state', params: { deviceId: 0, state: 'on' } }, {
      event: { type: 'face.verified', deviceStates: { 0: 'on' } }, defaultTz: 'Asia/Shanghai', now: new Date(),
    })).toBe(false)
  })

  it('多个条件按顺序求值，第一个不命中就给出对应原因', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', personId: 7, direction: 'out', receivedAt: new Date() },
      rules: [rule({
        id: 1,
        conditions: [
          { type: 'person.match', params: { personIds: [7] } },
          { type: 'direction', params: { direction: 'in' } },
          { type: 'time.window', params: { from: '00:00', to: '23:59' } },
        ],
      })],
      person,
    })
    expect(result.matched).toHaveLength(0)
    expect(result.reasons[0]?.reason).toBe('condition_failed:direction')
  })

  it('reasons 按入参顺序返回，matched 单独按优先级排序', () => {
    const result = matchRules({
      trigger: { type: 'face.verified', receivedAt: new Date() },
      rules: [
        rule({ id: 10, priority: 1, enabled: false }),
        rule({ id: 11, priority: 1 }),
        rule({ id: 12, priority: 500 }),
      ],
    })
    expect(result.reasons.map(item => item.ruleId)).toEqual([10, 11, 12])
    expect(result.matched.map(item => item.id)).toEqual([12, 11])
    expect(result.reasons[1]).toMatchObject({ matched: true, reason: 'matched' })
  })
})
