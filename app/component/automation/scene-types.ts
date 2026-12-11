/**
 * 场景编排（画布）的前端共享类型与纯函数。
 *
 * - 只依赖 shared/automation.ts、shared/layout.ts，不 import Nuxt / Vue 运行时；
 * - 规则/设备/布局的 API 形状在这里收敛，页面与画布组件共用；
 * - 连线不落库：由 enabled 的 automation_rules 推导（设计 §8.4）。
 */
import type {
  AutomationAction,
  AutomationActionType,
  AutomationRule,
  AutomationTriggerType,
  DeviceKind,
} from '~~/shared/automation'
import type { LayoutDoc, LayoutNode, LayoutViewport } from '~~/shared/layout'

/** GET /api/admin/devices 的条目（只列画布用得到的字段） */
export interface SceneDevice {
  id: number
  name: string
  publicId: string
  kind: DeviceKind
  status: string
  online?: boolean
  capabilities?: string[]
  location?: string | null
  transport?: string | null
  lastSeenAt?: string | null
}

/** 规则动作 + 服务端附带的设备名 */
export interface SceneRuleAction extends AutomationAction {
  deviceName?: string | null
}

/** GET /api/admin/automation/rules 的条目（loadRuleView 形状） */
export interface SceneRule extends Omit<AutomationRule, 'actions'> {
  actions: SceneRuleAction[]
  triggerDevice?: { id: number, name: string, kind: string, status: string } | null
}

export interface SceneLayoutSummary {
  id: number
  siteId?: number | null
  name: string
  width: number
  height: number
  backgroundUrl: string | null
  version: number
  status: 'draft' | 'published' | string
  publishedAt?: string | null
  updatedAt?: string
}

export interface SceneLayout extends SceneLayoutSummary {
  doc: LayoutDoc
}

export interface SceneVersion {
  version: number
  publishedAt?: string | null
  publishedBy?: number | null
}

/** 一对设备之间的合并连线：rules.length > 1 时显示角标 */
export interface CanvasEdge {
  id: string
  sourceId: number
  targetId: number
  rules: SceneRule[]
  actionTypes: AutomationActionType[]
  enabled: boolean
}

/**
 * 画布当前选择：
 * - `node`：单选（检查器按它显示）；
 * - `nodes`：多选（Shift 加选 / 框选）；`primaryDeviceId` 是最后点击的节点，
 *   检查器继续显示它，避免多选时右侧面板来回跳；
 * - `edge`：连线选择，保持原有语义。
 */
export type SceneSelection =
  | { type: 'node', deviceId: number }
  | { type: 'nodes', deviceIds: number[], primaryDeviceId: number }
  | { type: 'edge', sourceId: number, targetId: number }
  | null

export const NODE_WIDTH = 200
export const NODE_HEIGHT = 76
export const DEFAULT_GRID = 8
export const MIN_ZOOM = 0.25
export const MAX_ZOOM = 2

export const KIND_ORDER: DeviceKind[] = ['terminal', 'door', 'lamp', 'speaker', 'display', 'sensor', 'gateway']

export const KIND_LABELS: Record<string, string> = {
  terminal: '识别终端',
  door: '门锁',
  lamp: '灯 / 继电器',
  speaker: '音响 / 播报器',
  display: '屏 / 广告机',
  sensor: '传感器',
  gateway: '边缘网关',
}

/** 设备库分组标题用的短名 */
export const KIND_SHORT_LABELS: Record<string, string> = {
  terminal: '终端',
  door: '门锁',
  lamp: '灯',
  speaker: '音响',
  display: '屏',
  sensor: '传感器',
  gateway: '网关',
}

export const KIND_MARKS: Record<string, string> = {
  terminal: '识',
  door: '门',
  lamp: '灯',
  speaker: '音',
  display: '屏',
  sensor: '感',
  gateway: '网',
}

/** 规则保存时服务端按 kind 补的默认能力（见 server/utils/automation/capabilities.ts） */
export const DEFAULT_CAPABILITIES: Record<string, string[]> = {
  terminal: ['face.verify', 'face.identify', 'relay.pulse'],
  door: ['door.unlock', 'door.hold', 'door.state'],
  lamp: ['lamp.on', 'lamp.off', 'lamp.toggle', 'lamp.set'],
  speaker: ['speaker.tts', 'speaker.play'],
  display: ['display.show'],
  sensor: ['sensor.door', 'sensor.motion'],
  gateway: ['gateway.bridge'],
}

/** 画布上“拖一条线”可生成的动作（设计 §8.3） */
export const TARGET_ACTION_TYPES: Record<string, AutomationActionType[]> = {
  door: ['door.unlock'],
  lamp: ['lamp.on', 'lamp.off', 'lamp.toggle', 'lamp.set'],
  speaker: ['speaker.tts', 'speaker.play'],
  display: ['display.show'],
}

export const ACTION_LABELS: Record<string, string> = {
  'door.unlock': '门锁：开锁（脉冲，等 ack）',
  'door.hold': '门锁：常开（仅超管）',
  'lamp.on': '灯：开',
  'lamp.off': '灯：关',
  'lamp.toggle': '灯：切换',
  'lamp.set': '灯：设亮度',
  'speaker.tts': '音响：语音播报',
  'speaker.play': '音响：播放音效',
  'display.show': '屏：显示模板',
  'webhook.post': 'Webhook',
  'delay': '延迟',
  'relay.pulse': '继电器脉冲',
}

/** 连线标签上的短动作名 */
export const ACTION_SHORT_LABELS: Record<string, string> = {
  'door.unlock': '开锁',
  'door.hold': '常开',
  'lamp.on': '开灯',
  'lamp.off': '关灯',
  'lamp.toggle': '切换灯',
  'lamp.set': '调灯',
  'speaker.tts': '播报',
  'speaker.play': '音效',
  'display.show': '显示',
  'webhook.post': 'Webhook',
  'delay': '延迟',
  'relay.pulse': '继电器',
}

export const TRIGGER_LABELS: Record<string, string> = {
  'face.verified': '人脸核验通过',
  'face.rejected': '人脸核验拒绝',
  'access.verified': '刷卡/密码验证通过',
  'door.opened': '门被打开',
  'door.closed': '门已关闭',
  'door.held': '门长时间未关',
  'device.online': '设备上线',
  'device.offline': '设备离线',
  'schedule.tick': '定时触发',
  'manual': '后台手动',
}

export function deviceKind(device?: Partial<SceneDevice> | null): DeviceKind {
  const kind = device?.kind
  if (kind && KIND_ORDER.includes(kind)) return kind
  return 'terminal'
}

export function kindLabel(kind?: string | null): string {
  return KIND_LABELS[kind ?? 'terminal'] ?? String(kind ?? '识别终端')
}

export function actionLabel(type?: string | null): string {
  return ACTION_LABELS[type ?? ''] ?? String(type ?? '—')
}

export function actionShortLabel(type?: string | null): string {
  return ACTION_SHORT_LABELS[type ?? ''] ?? String(type ?? '动作')
}

export function triggerLabel(type?: string | null): string {
  return TRIGGER_LABELS[type ?? ''] ?? String(type ?? '—')
}

export function capabilitiesOf(device?: Partial<SceneDevice> | null): string[] {
  const declared = Array.isArray(device?.capabilities)
    ? device!.capabilities!.filter((cap): cap is string => typeof cap === 'string' && Boolean(cap))
    : []
  return declared.length ? declared : (DEFAULT_CAPABILITIES[deviceKind(device)] ?? [])
}

export function isTerminal(device?: Partial<SceneDevice> | null) {
  return deviceKind(device) === 'terminal'
}

/** 该设备能不能作为被控目标（画布左侧输入端口） */
export function isActionTarget(device?: Partial<SceneDevice> | null) {
  return Boolean(TARGET_ACTION_TYPES[deviceKind(device)])
}

/** 画布上该设备可生成的动作类型；已声明能力时以能力为准 */
export function actionTypesForDevice(device?: Partial<SceneDevice> | null): AutomationActionType[] {
  const candidates = TARGET_ACTION_TYPES[deviceKind(device)] ?? []
  if (!candidates.length) return []
  const declared = Array.isArray(device?.capabilities)
    ? device!.capabilities!.filter((cap): cap is string => typeof cap === 'string')
    : []
  // 未声明能力时服务端按 kind 默认能力放行，这里保持一致
  if (!declared.length) return [...candidates]
  return candidates.filter(type => declared.includes(type))
}

export function deviceStatusMeta(device?: Partial<SceneDevice> | null): { label: string, class: string, online: boolean } {
  if (!device) return { label: '设备已删除', class: 'badge-danger', online: false }
  if (device.status !== 'active') return { label: '已停用', class: 'badge-danger', online: false }
  if (device.online) return { label: '在线', class: 'badge-ok', online: true }
  return { label: '离线', class: 'badge-muted', online: false }
}

/** 动作参数的可读摘要 */
export function actionParamsSummary(type: string, params?: Record<string, unknown> | null): string {
  const p = params ?? {}
  switch (type) {
    case 'door.unlock':
      return `脉冲 ${Number(p.durationMs ?? 3000)}ms · 等门锁 ack`
    case 'door.hold':
      return `保持 ${Number(p.durationMs ?? 60000)}ms`
    case 'lamp.set': {
      const on = p.on !== false ? '点亮' : '关闭'
      return `${on}${p.brightness !== undefined ? ` · 亮度 ${Number(p.brightness)}` : ''}`
    }
    case 'speaker.tts':
      return `“${String(p.text ?? '')}”${p.volume !== undefined ? ` · 音量 ${Number(p.volume)}` : ''}`
    case 'speaker.play':
      return `音效 ${String(p.soundId ?? '')}`
    case 'display.show':
      return `模板 ${String(p.templateId ?? '')}${p.text ? ` · ${String(p.text)}` : ''}`
    case 'lamp.on':
      return '开灯'
    case 'lamp.off':
      return '关灯'
    case 'lamp.toggle':
      return '切换状态'
    default:
      return '—'
  }
}

/** 规则里和目标设备相关的动作 */
export function actionsForDevice(rule: SceneRule, deviceId: number): SceneRuleAction[] {
  return (rule.actions ?? []).filter(action => Number(action.deviceId) === deviceId)
}

export function ruleTriggerDeviceId(rule: SceneRule): number | null {
  const value = Number(rule.trigger?.params?.terminalDeviceId)
  return Number.isInteger(value) && value > 0 ? value : null
}

export function ruleActionDeviceIds(rule: SceneRule): number[] {
  const ids = new Set<number>()
  for (const action of rule.actions ?? []) {
    const id = Number(action.deviceId)
    if (Number.isInteger(id) && id > 0) ids.add(id)
  }
  return [...ids]
}

export function ruleRefsDevice(rule: SceneRule, deviceId: number) {
  return ruleTriggerDeviceId(rule) === deviceId || ruleActionDeviceIds(rule).includes(deviceId)
}

export function emptyDoc(): LayoutDoc {
  return {
    nodes: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    grid: DEFAULT_GRID,
  }
}

export function cloneDoc(doc: LayoutDoc): LayoutDoc {
  return JSON.parse(JSON.stringify(doc)) as LayoutDoc
}

export function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max)
}

export function snapValue(value: number, grid = DEFAULT_GRID, disabled = false) {
  if (disabled) return Math.round(value)
  const size = Number.isFinite(grid) && grid >= 2 ? grid : DEFAULT_GRID
  return Math.round(value / size) * size
}

/** 画布坐标系里的矩形；框选与节点命中都用它 */
export interface CanvasRect {
  x: number
  y: number
  w: number
  h: number
}

/** 批量移动用的最小节点形状（不依赖 LayoutNode，方便纯函数测试） */
export interface MovableCanvasNode {
  nodeId: string
  x: number
  y: number
  w: number
  h: number
}

export interface MoveNodesBounds {
  /** 画布宽高 */
  width: number
  height: number
  /** 吸附网格；默认 DEFAULT_GRID */
  grid?: number
  /** false = 关闭吸附（Alt 拖动 / 方向键微移） */
  snap?: boolean
}

export interface MovedNodePosition {
  nodeId: string
  x: number
  y: number
}

/**
 * 由两个对角点构造矩形。
 * 框选从任意方向拖出时（右下 → 左上）宽高必须为正，因此这里统一归一化。
 */
export function rectFromPoints(x1: number, y1: number, x2: number, y2: number): CanvasRect {
  const ax = Number.isFinite(x1) ? x1 : 0
  const ay = Number.isFinite(y1) ? y1 : 0
  const bx = Number.isFinite(x2) ? x2 : 0
  const by = Number.isFinite(y2) ? y2 : 0
  return {
    x: Math.min(ax, bx),
    y: Math.min(ay, by),
    w: Math.abs(bx - ax),
    h: Math.abs(by - ay),
  }
}

/**
 * 两个矩形是否相交（含边界与角点）。
 *
 * 框选语义：橡皮筋边缘刚好压到节点边缘也算选中，避免“差 1px 选不到”。
 * 宽或高为 0 的矩形（纯点击、退化区域）不参与相交。
 */
export function rectsIntersect(a: CanvasRect, b: CanvasRect): boolean {
  if (!a || !b) return false
  if (![a.x, a.y, a.w, a.h, b.x, b.y, b.w, b.h].every(Number.isFinite)) return false
  if (a.w <= 0 || a.h <= 0 || b.w <= 0 || b.h <= 0) return false
  return a.x <= b.x + b.w
    && a.x + a.w >= b.x
    && a.y <= b.y + b.h
    && a.y + a.h >= b.y
}

/**
 * 多选批量移动：整组边界 clamp + 网格吸附（§8.2）。
 *
 * 规则：
 * - 先按整组包围盒把 dx/dy 夹到画布内，尽量保持节点间相对位置；
 * - 再对每个节点吸附到 grid（snap=false 时只取整，用于方向键 1px 微移）；
 * - 最后逐节点再 clamp 一次，处理吸附后越界或节点本身比画布还大的情况；
 * - 返回所有输入节点的目标坐标（含未变化的），由调用方决定是否 emit。
 */
export function moveNodesWithinBounds(
  nodes: readonly MovableCanvasNode[],
  dx: number,
  dy: number,
  bounds: MoveNodesBounds,
): MovedNodePosition[] {
  const list = Array.isArray(nodes)
    ? nodes.filter(node => node
      && Number.isFinite(node.x)
      && Number.isFinite(node.y)
      && Number.isFinite(node.w)
      && Number.isFinite(node.h))
    : []
  if (!list.length) return []

  const width = Number.isFinite(bounds?.width) ? Math.max(0, Number(bounds.width)) : 0
  const height = Number.isFinite(bounds?.height) ? Math.max(0, Number(bounds.height)) : 0
  const grid = Number.isFinite(bounds?.grid) && Number(bounds.grid) >= 2
    ? Number(bounds.grid)
    : DEFAULT_GRID
  const snapping = bounds?.snap !== false
  const deltaX = Number.isFinite(dx) ? dx : 0
  const deltaY = Number.isFinite(dy) ? dy : 0

  const minX = Math.min(...list.map(node => node.x))
  const minY = Math.min(...list.map(node => node.y))
  const maxRight = Math.max(...list.map(node => node.x + node.w))
  const maxBottom = Math.max(...list.map(node => node.y + node.h))

  // 已有节点在画布外时不允许继续往外拖；在画布内时按整组包围盒限制位移
  const minDeltaX = minX >= 0 ? -minX : 0
  const minDeltaY = minY >= 0 ? -minY : 0
  const maxDeltaX = Math.max(minDeltaX, width - maxRight)
  const maxDeltaY = Math.max(minDeltaY, height - maxBottom)
  const clampedDx = clamp(deltaX, minDeltaX, maxDeltaX)
  const clampedDy = clamp(deltaY, minDeltaY, maxDeltaY)

  return list.map((node) => {
    const rawX = node.x + clampedDx
    const rawY = node.y + clampedDy
    const maxNodeX = Math.max(0, width - node.w)
    const maxNodeY = Math.max(0, height - node.h)
    return {
      nodeId: node.nodeId,
      x: clamp(snapValue(rawX, grid, !snapping), 0, maxNodeX),
      y: clamp(snapValue(rawY, grid, !snapping), 0, maxNodeY),
    }
  })
}

function finiteNumber(value: unknown, fallback: number) {
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** 服务端/历史 doc 的防御性归一化：不信任任何字段 */
export function normalizeDoc(raw: unknown): LayoutDoc {
  const source = raw && typeof raw === 'object' ? raw as Record<string, any> : {}
  const seen = new Set<number>()
  const nodes: LayoutNode[] = []

  if (Array.isArray(source.nodes)) {
    for (const item of source.nodes) {
      if (!item || typeof item !== 'object') continue
      const deviceId = Number(item.deviceId)
      if (!Number.isInteger(deviceId) || deviceId <= 0) continue
      if (seen.has(deviceId)) continue
      seen.add(deviceId)
      nodes.push({
        id: typeof item.id === 'string' && item.id ? item.id : `node-${deviceId}`,
        deviceId,
        kind: typeof item.kind === 'string' && item.kind ? item.kind : 'terminal',
        x: clamp(Math.round(finiteNumber(item.x, 0)), -100_000, 100_000),
        y: clamp(Math.round(finiteNumber(item.y, 0)), -100_000, 100_000),
        w: clamp(Math.round(finiteNumber(item.w, NODE_WIDTH)), 80, 480),
        h: clamp(Math.round(finiteNumber(item.h, NODE_HEIGHT)), 48, 320),
        ...(Number.isFinite(Number(item.rotation)) ? { rotation: Number(item.rotation) } : {}),
        ...(Number.isFinite(Number(item.z)) ? { z: Number(item.z) } : {}),
        ...(optionalString(item.label) ? { label: optionalString(item.label)! } : {}),
        ...(optionalString(item.icon) ? { icon: optionalString(item.icon)! } : {}),
      })
    }
  }

  const viewportSource = source.viewport && typeof source.viewport === 'object' ? source.viewport : {}
  const viewport: LayoutViewport = {
    x: finiteNumber(viewportSource.x, 0),
    y: finiteNumber(viewportSource.y, 0),
    zoom: clamp(finiteNumber(viewportSource.zoom, 1), MIN_ZOOM, MAX_ZOOM),
  }

  const gridRaw = finiteNumber(source.grid, DEFAULT_GRID)
  const grid = gridRaw >= 4 && gridRaw <= 64 ? Math.round(gridRaw) : DEFAULT_GRID

  const backgroundSource = source.background && typeof source.background === 'object' ? source.background : null
  const backgroundUrl = backgroundSource ? optionalString(backgroundSource.url) : undefined
  const doc: LayoutDoc = { nodes, viewport, grid }
  if (backgroundUrl) {
    doc.background = {
      url: backgroundUrl,
      opacity: clamp(finiteNumber(backgroundSource?.opacity, 0.4), 0, 1),
    }
  }
  return doc
}

/** 节点是否已在画布上（按设备去重） */
export function hasNodeForDevice(nodes: LayoutNode[], deviceId: number) {
  return nodes.some(node => Number(node.deviceId) === deviceId)
}

export function triggerTypeForCanvas(): AutomationTriggerType {
  return 'face.verified'
}

/** 检查器：选中节点的聚合信息 */
export interface SceneNodeDetail {
  device: SceneDevice | null
  node: LayoutNode
  rules: SceneRule[]
  edgeCount: number
}

/** 检查器：选中连线的聚合信息 */
export interface SceneEdgeDetail {
  source: SceneDevice | null
  target: SceneDevice | null
  rules: SceneRule[]
  actionTypes: AutomationActionType[]
}

/** 画布连线弹窗提交：创建一条单动作规则 */
export interface SceneConnectionPayload {
  name: string
  type: AutomationActionType
  params: Record<string, unknown>
  cooldownMs: number
}

/** 画布设置弹窗提交 */
export interface SceneSettingsPayload {
  name: string
  width: number
  height: number
  backgroundUrl: string | null
  backgroundOpacity: number
}
