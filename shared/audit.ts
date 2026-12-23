export interface AuditDescriptor {
  action: string
  targetType: string | null
  targetId: string | null
}

interface AuditRule {
  method: string
  pattern: RegExp
  action: string
  targetType: string
  targetIdGroup?: number
}

const MUTATION_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE'])

const RULES: AuditRule[] = [
  { method: 'POST', pattern: /^\/api\/admin\/devices$/, action: 'device.create', targetType: 'device' },
  { method: 'PATCH', pattern: /^\/api\/admin\/devices\/(\d+)$/, action: 'device.update', targetType: 'device', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/devices\/(\d+)\/credentials$/, action: 'device.credentials.rotate', targetType: 'device', targetIdGroup: 1 },
  { method: 'DELETE', pattern: /^\/api\/admin\/devices\/(\d+)\/tokens\/(\d+)$/, action: 'device.token.revoke', targetType: 'device', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/devices\/(\d+)\/actions$/, action: 'device.action', targetType: 'device', targetIdGroup: 1 },

  { method: 'POST', pattern: /^\/api\/admin\/persons$/, action: 'person.create', targetType: 'person' },
  { method: 'PATCH', pattern: /^\/api\/admin\/persons\/(\d+)$/, action: 'person.update', targetType: 'person', targetIdGroup: 1 },
  { method: 'DELETE', pattern: /^\/api\/admin\/persons\/(\d+)\/face$/, action: 'person.face.delete', targetType: 'person', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/persons\/(\d+)\/face\/enroll-code$/, action: 'person.face.enroll_code', targetType: 'person', targetIdGroup: 1 },
  // 设备侧人脸登记链路（低频、权责相关）：票据签发与登记完成要留痕；
  // 高频的 verify/identify 挑战与结果不进审计表（在打卡记录/事件与人脸服务审计中）。
  { method: 'POST', pattern: /^\/api\/device\/face\/enroll-ticket$/, action: 'person.face.enroll_ticket', targetType: 'person' },
  { method: 'POST', pattern: /^\/api\/device\/face\/enroll-result$/, action: 'person.face.enroll', targetType: 'person' },
  { method: 'PATCH', pattern: /^\/api\/admin\/face\/identify$/, action: 'face.identify.update', targetType: 'face' },
  // 管理员手动考勤标记（请假等）：与机器签到并存、不相互阻挡，留痕便于追溯
  { method: 'POST', pattern: /^\/api\/admin\/attendance\/marks$/, action: 'attendance.mark', targetType: 'person' },
  { method: 'DELETE', pattern: /^\/api\/admin\/attendance\/marks\/(\d+)$/, action: 'attendance.mark.delete', targetType: 'attendance_mark', targetIdGroup: 1 },

  { method: 'POST', pattern: /^\/api\/admin\/automation\/rules$/, action: 'automation.rule.create', targetType: 'rule' },
  { method: 'PATCH', pattern: /^\/api\/admin\/automation\/rules\/(\d+)$/, action: 'automation.rule.update', targetType: 'rule', targetIdGroup: 1 },
  { method: 'DELETE', pattern: /^\/api\/admin\/automation\/rules\/(\d+)$/, action: 'automation.rule.delete', targetType: 'rule', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/automation\/rules\/(\d+)\/toggle$/, action: 'automation.rule.toggle', targetType: 'rule', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/automation\/rules\/(\d+)\/test$/, action: 'automation.rule.test', targetType: 'rule', targetIdGroup: 1 },

  { method: 'POST', pattern: /^\/api\/admin\/layouts$/, action: 'layout.create', targetType: 'layout' },
  { method: 'PUT', pattern: /^\/api\/admin\/layouts\/(\d+)$/, action: 'layout.update', targetType: 'layout', targetIdGroup: 1 },
  { method: 'DELETE', pattern: /^\/api\/admin\/layouts\/(\d+)$/, action: 'layout.delete', targetType: 'layout', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/layouts\/(\d+)\/publish$/, action: 'layout.publish', targetType: 'layout', targetIdGroup: 1 },
  { method: 'POST', pattern: /^\/api\/admin\/layouts\/(\d+)\/rollback$/, action: 'layout.rollback', targetType: 'layout', targetIdGroup: 1 },

  { method: 'PATCH', pattern: /^\/api\/admin\/settings$/, action: 'settings.update', targetType: 'settings' },

  { method: 'POST', pattern: /^\/api\/admin\/users$/, action: 'user.create', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/admin\/users\/(\d+)\/password$/, action: 'user.password.reset', targetType: 'user', targetIdGroup: 1 },
  { method: 'PATCH', pattern: /^\/api\/admin\/users\/(\d+)\/role$/, action: 'user.role.update', targetType: 'user', targetIdGroup: 1 },
  { method: 'PATCH', pattern: /^\/api\/admin\/users\/(\d+)\/status$/, action: 'user.status.update', targetType: 'user', targetIdGroup: 1 },

  { method: 'POST', pattern: /^\/api\/auth\/setup$/, action: 'auth.setup', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/login$/, action: 'auth.login', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/totp$/, action: 'auth.login.totp', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/change$/, action: 'auth.password.change', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/totp\/init$/, action: 'auth.totp.init', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/totp\/enable$/, action: 'auth.totp.enable', targetType: 'user' },
  { method: 'POST', pattern: /^\/api\/auth\/password\/totp\/disable$/, action: 'auth.totp.disable', targetType: 'user' },
  { method: 'POST', pattern: /^\/auth\/logout$/, action: 'auth.logout', targetType: 'user' },
  { method: 'PATCH', pattern: /^\/api\/me$/, action: 'profile.update', targetType: 'user' },
]

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  'auth.login': '登录',
  'auth.login.totp': '登录（动态码）',
  'auth.login.microsoft': '登录（Microsoft）',
  'auth.logout': '退出登录',
  'auth.setup': '初始化管理员',
  'auth.password.change': '修改密码',
  'auth.totp.init': '初始化动态码',
  'auth.totp.enable': '开启动态码',
  'auth.totp.disable': '关闭动态码',
  'profile.update': '修改个人资料',
  'user.create': '创建用户',
  'user.role.update': '修改用户角色',
  'user.status.update': '启用/停用用户',
  'user.password.reset': '重置用户密码',
  'device.create': '创建设备',
  'device.update': '修改设备',
  'device.credentials.rotate': '重置设备凭据',
  'device.token.revoke': '吊销设备令牌',
  'device.action': '手动控制设备',
  'person.create': '创建人员',
  'person.update': '修改人员',
  'person.face.delete': '删除人脸',
  'person.face.enroll_code': '生成人脸登记码',
  'person.face.enroll_ticket': '签发人脸登记票据',
  'person.face.enroll': '完成人脸登记',
  'face.identify.update': '修改 1:N 识别配置',
  'attendance.mark': '标记考勤原因',
  'attendance.mark.delete': '删除考勤标记',
  'settings.update': '修改系统设置',
  'automation.rule.create': '创建联动规则',
  'automation.rule.update': '修改联动规则',
  'automation.rule.delete': '删除联动规则',
  'automation.rule.toggle': '启停联动规则',
  'automation.rule.test': '测试联动规则',
  'layout.create': '创建场景',
  'layout.update': '修改场景',
  'layout.delete': '删除场景',
  'layout.publish': '发布场景',
  'layout.rollback': '回滚场景',
}

export const AUDIT_ACTION_OPTIONS = Object.entries(AUDIT_ACTION_LABELS)
  .map(([value, label]) => ({ value, label }))

const TARGET_TYPE_LABELS: Record<string, string> = {
  user: '用户',
  device: '设备',
  person: '人员',
  rule: '联动规则',
  layout: '场景',
  settings: '系统设置',
  face: '人脸识别',
  attendance_mark: '考勤标记',
  admin: '管理操作',
  auth: '账号',
}

export const AUDIT_TARGET_TYPE_OPTIONS = Object.entries(TARGET_TYPE_LABELS)
  .map(([value, label]) => ({ value, label }))

export function auditActionLabel(action: string) {
  return AUDIT_ACTION_LABELS[action] ?? action
}

export function auditTargetTypeLabel(type?: string | null) {
  if (!type) return '—'
  return TARGET_TYPE_LABELS[type] ?? type
}

export function describeAuditRequest(method: string, rawPath: string): AuditDescriptor | null {
  const verb = method.toUpperCase()
  if (!MUTATION_METHODS.has(verb)) return null

  const path = (rawPath.split('?', 1)[0] ?? '').replace(/\/+$/, '') || '/'
  for (const rule of RULES) {
    if (rule.method !== verb) continue
    const match = rule.pattern.exec(path)
    if (!match) continue
    return {
      action: rule.action,
      targetType: rule.targetType,
      targetId: rule.targetIdGroup ? (match[rule.targetIdGroup] ?? null) : null,
    }
  }

  // 新增但还没登记到规则表的写接口也要留痕，避免悄悄漏审计。
  if (path.startsWith('/api/admin/')) {
    const rest = path.slice('/api/admin/'.length).split('/')
    const targetType = rest[0] ?? 'admin'
    const firstNumeric = rest.find(segment => /^\d+$/.test(segment)) ?? null
    return { action: `${targetType}.mutation`, targetType, targetId: firstNumeric }
  }

  return null
}
