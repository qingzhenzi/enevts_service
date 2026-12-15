import { describe, expect, it } from 'vitest'
import {
  auditActionLabel,
  auditTargetTypeLabel,
  describeAuditRequest,
} from '../../shared/audit'

describe('audit request mapping', () => {
  it('maps admin mutations to actions and targets', () => {
    expect(describeAuditRequest('POST', '/api/admin/users')).toEqual({
      action: 'user.create',
      targetType: 'user',
      targetId: null,
    })
    expect(describeAuditRequest('PATCH', '/api/admin/users/12/role')).toEqual({
      action: 'user.role.update',
      targetType: 'user',
      targetId: '12',
    })
    expect(describeAuditRequest('DELETE', '/api/admin/devices/3/tokens/9')).toEqual({
      action: 'device.token.revoke',
      targetType: 'device',
      targetId: '3',
    })
    expect(describeAuditRequest('POST', '/api/admin/devices/3/actions')).toEqual({
      action: 'device.action',
      targetType: 'device',
      targetId: '3',
    })
  })

  it('maps auth mutations and ignores reads', () => {
    expect(describeAuditRequest('POST', '/api/auth/password/login')?.action).toBe('auth.login')
    expect(describeAuditRequest('PATCH', '/api/me')?.action).toBe('profile.update')
    expect(describeAuditRequest('GET', '/api/admin/users')).toBeNull()
    expect(describeAuditRequest('GET', '/api/admin/audit')).toBeNull()
  })

  it('keeps unknown admin mutations auditable via fallback', () => {
    expect(describeAuditRequest('POST', '/api/admin/widgets/42/refresh')).toEqual({
      action: 'widgets.mutation',
      targetType: 'widgets',
      targetId: '42',
    })
  })

  it('has readable labels', () => {
    expect(auditActionLabel('user.create')).toBe('创建用户')
    expect(auditActionLabel('unknown.action')).toBe('unknown.action')
    expect(auditTargetTypeLabel('device')).toBe('设备')
    expect(auditTargetTypeLabel(null)).toBe('—')
  })
})
