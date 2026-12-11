/**
 * 联动动作的能力白名单与绑定校验（纯函数，无 DB / Nuxt / Node 运行时依赖）。
 *
 * 这里是“哪个动作能打到哪类设备”的唯一真相：
 * - 管理端保存/发布规则时用它做严格校验（capabilities 必须显式包含所需能力）；
 * - 执行引擎运行时用它做宽松校验（老设备 capabilities 为空时按 kind 放行，
 *   避免历史数据把新引擎整体卡死）。
 *
 * 安全硬约束（设计 §5.5、§8.5）：
 * - door.unlock / door.hold 只能绑定正向触发：face.verified / access.verified / manual；
 *   负向触发（face.rejected、device.offline、door.forced 等）一律拒绝。
 * - door.unlock 的目标必须是 kind=door（P0 不走终端继电器）。
 */
import type {
  AutomationActionType,
  AutomationTriggerType,
  DeviceKind,
} from '../../../shared/automation'

/** 设备 kind → 默认能力白名单；管理端下拉与设备创建用它做初值（设计 §4.1） */
export const DEVICE_CAPABILITIES_BY_KIND: Record<DeviceKind, string[]> = {
  terminal: ['face.verify', 'face.identify', 'relay.pulse'],
  door: ['door.unlock', 'door.hold', 'door.state'],
  lamp: ['lamp.on', 'lamp.off', 'lamp.toggle', 'lamp.set'],
  speaker: ['speaker.tts', 'speaker.play'],
  display: ['display.show'],
  sensor: ['sensor.door', 'sensor.motion'],
  gateway: ['gateway.bridge'],
}

/** 动作 → 目标设备必须具备的能力；null 表示不需要目标设备（delay/webhook） */
export const ACTION_REQUIRED_CAPABILITY: Record<AutomationActionType, string | null> = {
  'door.unlock': 'door.unlock',
  'door.hold': 'door.hold',
  'lamp.on': 'lamp.on',
  'lamp.off': 'lamp.off',
  'lamp.toggle': 'lamp.toggle',
  'lamp.set': 'lamp.set',
  'speaker.tts': 'speaker.tts',
  'speaker.play': 'speaker.play',
  'display.show': 'display.show',
  'webhook.post': null,
  'delay': null,
  'relay.pulse': 'relay.pulse',
}

/**
 * 动作 → 允许的目标 device.kind 白名单；null 表示不绑定设备（delay/webhook）。
 * relay.pulse 是 §6.6 的本地自执行保留动作，P0 不启用，只允许 terminal/gateway。
 */
export const ACTION_ALLOWED_KINDS: Record<AutomationActionType, readonly DeviceKind[] | null> = {
  'door.unlock': ['door'],
  'door.hold': ['door'],
  'lamp.on': ['lamp'],
  'lamp.off': ['lamp'],
  'lamp.toggle': ['lamp'],
  'lamp.set': ['lamp'],
  'speaker.tts': ['speaker'],
  'speaker.play': ['speaker'],
  'display.show': ['display'],
  'webhook.post': null,
  'delay': null,
  'relay.pulse': ['terminal', 'gateway'],
}

/** 允许绑定 door.unlock / door.hold 的正向触发（设计 §5.5） */
export const POSITIVE_TRIGGER_TYPES: readonly AutomationTriggerType[] = [
  'face.verified',
  'access.verified',
  'manual',
]

const DOOR_ACTION_TYPES: readonly AutomationActionType[] = ['door.unlock', 'door.hold']

/** 手动控制支持的动作；webhook/delay/relay 不允许后台手动触发 */
const MANUAL_ACTION_TYPES: readonly AutomationActionType[] = [
  'door.unlock',
  'door.hold',
  'lamp.on',
  'lamp.off',
  'lamp.toggle',
  'lamp.set',
  'speaker.tts',
  'speaker.play',
  'display.show',
]

export function isPositiveTrigger(type: AutomationTriggerType | string): boolean {
  return (POSITIVE_TRIGGER_TYPES as readonly string[]).includes(type)
}

export function isDoorAction(type: AutomationActionType | string): boolean {
  return (DOOR_ACTION_TYPES as readonly string[]).includes(type)
}

export function isManualActionSupported(type: AutomationActionType | string): boolean {
  return (MANUAL_ACTION_TYPES as readonly string[]).includes(type)
}

/** 动作允许的目标 kind 列表；null = 不绑定设备 */
export function allowedKindsForAction(type: AutomationActionType): readonly DeviceKind[] | null {
  return ACTION_ALLOWED_KINDS[type] ?? null
}

export function requiredCapabilityForAction(type: AutomationActionType): string | null {
  return ACTION_REQUIRED_CAPABILITY[type] ?? null
}

/** 只按 kind 判断动作能否打到该设备（不看 capabilities） */
export function isActionAllowedForKind(type: AutomationActionType, kind: DeviceKind): boolean {
  const allowed = allowedKindsForAction(type)
  if (allowed === null) return false
  return allowed.includes(kind)
}

/** 动作是否允许绑定到某个触发类型（door.* 只能正向触发） */
export function canBindActionToTrigger(
  actionType: AutomationActionType,
  triggerType: AutomationTriggerType,
): boolean {
  if (isDoorAction(actionType) && !isPositiveTrigger(triggerType)) return false
  return true
}

export interface ValidationDevice {
  id: number
  kind: DeviceKind
  /** 设备能力；NULL 视为 []（设计 §9.5） */
  capabilities?: string[] | null
  status?: string | null
}

export interface ActionBindingInput {
  triggerType: AutomationTriggerType
  actionType: AutomationActionType
  device?: ValidationDevice | null
}

export interface ValidationResult {
  ok: boolean
  errors: string[]
}

function requiredDevice(input: ActionBindingInput): boolean {
  return allowedKindsForAction(input.actionType) !== null
}

/**
 * 严格校验（管理端保存/发布用）：
 * - 需要设备的动作必须指定设备，且设备启用、kind 命中、capabilities 显式包含所需能力；
 * - door.* 只能绑定正向触发。
 */
export function validateActionBinding(input: ActionBindingInput): ValidationResult {
  const errors: string[] = []
  const { triggerType, actionType, device } = input

  if (!canBindActionToTrigger(actionType, triggerType)) {
    errors.push(`${actionType} 只能绑定正向触发（face.verified / access.verified / manual），不能绑定 ${triggerType}`)
  }

  if (isDoorAction(actionType) && device && device.kind !== 'door') {
    errors.push(`${actionType} 的目标设备 ${device.id} 必须是 kind=door`)
  }

  if (!requiredDevice(input)) return { ok: errors.length === 0, errors }

  if (!device) {
    errors.push(`动作 ${actionType} 必须指定目标设备`)
    return { ok: false, errors }
  }

  if (device.status && device.status !== 'active') {
    errors.push(`目标设备 ${device.id} 未启用`)
  }

  if (!isActionAllowedForKind(actionType, device.kind)) {
    errors.push(`动作 ${actionType} 不能用于 kind=${device.kind} 的设备 ${device.id}`)
  }

  const capability = requiredCapabilityForAction(actionType)
  if (capability) {
    const capabilities = Array.isArray(device.capabilities) ? device.capabilities : []
    if (!capabilities.includes(capability)) {
      errors.push(`目标设备 ${device.id} 未配置能力 ${capability}（capabilities 为空或缺失）`)
    }
  }

  return { ok: errors.length === 0, errors }
}

/**
 * 运行时宽松校验（执行引擎用）：
 * kind 必须命中；capabilities 非空时必须包含所需能力，为空时按 kind 放行（兼容老数据）。
 */
export function canDispatchAction(
  device: ValidationDevice,
  actionType: AutomationActionType,
): boolean {
  if (device.status && device.status !== 'active') return false
  if (!isActionAllowedForKind(actionType, device.kind)) return false
  const capability = requiredCapabilityForAction(actionType)
  if (!capability) return true
  const capabilities = Array.isArray(device.capabilities) ? device.capabilities : []
  if (capabilities.length === 0) return true
  return capabilities.includes(capability)
}

export interface RuleBindingInput {
  triggerType: AutomationTriggerType
  actions: Array<{ type: AutomationActionType; deviceId?: number | null }>
  devices: ValidationDevice[]
}

/** 规则级绑定校验：一次检查整条动作链（管理端发布前调用） */
export function validateRuleBindings(input: RuleBindingInput): ValidationResult {
  const errors: string[] = []
  const byId = new Map(input.devices.map((device) => [device.id, device]))

  for (const action of input.actions) {
    const device = action.deviceId != null ? byId.get(action.deviceId) : null
    const result = validateActionBinding({
      triggerType: input.triggerType,
      actionType: action.type,
      device: device ?? null,
    })
    errors.push(...result.errors)
  }

  return { ok: errors.length === 0, errors }
}
