<script setup lang="ts">
import type { LayoutDoc, LayoutNode, LayoutViewport } from '~~/shared/layout'
import CanvasNode from './CanvasNode.vue'
import {
  DEFAULT_GRID,
  MAX_ZOOM,
  MIN_ZOOM,
  actionShortLabel,
  clamp,
  deviceKind,
  isActionTarget,
  isTerminal,
  moveNodesWithinBounds,
  rectFromPoints,
  rectsIntersect,
  snapValue,
  type CanvasEdge,
  type CanvasRect,
  type SceneDevice,
  type SceneSelection,
} from './scene-types'

const props = defineProps<{
  doc: LayoutDoc
  width: number
  height: number
  backgroundUrl?: string | null
  devices: SceneDevice[]
  edges: CanvasEdge[]
  selection: SceneSelection
  linkedDeviceIds?: number[]
  /** SSE 运行流命中的设备：短暂脉冲高亮（设计 §8.7） */
  pulseDeviceIds?: number[]
  /** 其中状态为 failed 的设备用红色脉冲 */
  pulseFailureDeviceIds?: number[]
  /** SSE 运行流命中的规则：对应连线短暂高亮 */
  pulseRuleIds?: number[]
  readonly?: boolean
}>()

const emit = defineEmits<{
  (e: 'select', selection: SceneSelection): void
  (e: 'move-nodes', payload: { nodes: Array<{ nodeId: string, x: number, y: number }> }): void
  (e: 'delete-nodes', payload: { deviceIds: number[] }): void
  (e: 'open-device', payload: { deviceId: number }): void
  (e: 'drop-device', payload: { deviceId: number, x: number, y: number }): void
  (e: 'connect', payload: { sourceId: number, targetId: number }): void
  (e: 'viewport', viewport: LayoutViewport): void
  (e: 'notice', message: string): void
}>()

type Mode = 'idle' | 'node' | 'pan' | 'connect' | 'marquee'

interface DragNodeEntry {
  nodeId: string
  deviceId: number
  x: number
  y: number
  w: number
  h: number
}

const root = ref<HTMLElement | null>(null)
const mode = ref<Mode>('idle')
const spacePressed = ref(false)
const activePointerId = ref<number | null>(null)

const vp = reactive<LayoutViewport>({
  x: Number(props.doc.viewport?.x ?? 0),
  y: Number(props.doc.viewport?.y ?? 0),
  zoom: clamp(Number(props.doc.viewport?.zoom ?? 1), MIN_ZOOM, MAX_ZOOM),
})

// 父组件更新 doc.viewport（加载/撤销/冲突重载）时同步本地视口
watch(
  () => props.doc.viewport,
  (value) => {
    if (mode.value !== 'idle' || !value) return
    vp.x = Number(value.x ?? 0)
    vp.y = Number(value.y ?? 0)
    vp.zoom = clamp(Number(value.zoom ?? 1), MIN_ZOOM, MAX_ZOOM)
  },
  { deep: true },
)

const drag = reactive({
  nodeId: '',
  primaryDeviceId: 0,
  /** 多选时点击选中节点：拖动则整组移动，未拖动则收窄为单选 */
  collapseToDeviceId: 0,
  nodes: [] as DragNodeEntry[],
  startClientX: 0,
  startClientY: 0,
  dx: 0,
  dy: 0,
  moved: false,
})

const marquee = reactive({
  startX: 0,
  startY: 0,
  currentX: 0,
  currentY: 0,
  startClientX: 0,
  startClientY: 0,
  baseIds: [] as number[],
  basePrimaryDeviceId: 0,
  shift: false,
  moved: false,
})

/** 框选过程中的预览命中（含 Shift 保留的旧选择） */
const marqueePreviewIds = ref<number[]>([])

const pan = reactive({
  startClientX: 0,
  startClientY: 0,
  startX: 0,
  startY: 0,
})

const connectState = reactive({
  sourceId: 0,
  pointerX: 0,
  pointerY: 0,
  hoverDeviceId: 0,
  startClientX: 0,
  startClientY: 0,
  moved: false,
})

const deviceById = computed(() => {
  const map = new Map<number, SceneDevice>()
  for (const device of props.devices) map.set(device.id, device)
  return map
})

const nodeByDeviceId = computed(() => {
  const map = new Map<number, LayoutNode>()
  for (const node of props.doc.nodes) {
    const id = Number(node.deviceId)
    if (Number.isInteger(id) && id > 0 && !map.has(id)) map.set(id, node)
  }
  return map
})

const linkedSet = computed(() => new Set((props.linkedDeviceIds ?? []).map(Number)))

const pulseDeviceSet = computed(() => new Set((props.pulseDeviceIds ?? []).map(Number)))
const pulseFailureSet = computed(() => new Set((props.pulseFailureDeviceIds ?? []).map(Number)))
const pulseRuleSet = computed(() => new Set((props.pulseRuleIds ?? []).map(Number)))

/** 已提交到父组件的选择（不含框选预览） */
function committedSelectionIds(): number[] {
  const current = props.selection
  if (!current) return []
  if (current.type === 'node') return [Number(current.deviceId)]
  if (current.type === 'nodes') {
    return current.deviceIds.map(Number).filter(id => Number.isInteger(id) && id > 0)
  }
  return []
}

function committedPrimaryId(): number {
  const current = props.selection
  if (!current) return 0
  if (current.type === 'node') return Number(current.deviceId)
  if (current.type === 'nodes') return Number(current.primaryDeviceId)
  return 0
}

const committedSelectedSet = computed(() => new Set(committedSelectionIds()))

/** 渲染用选择：框选过程中实时预览命中 */
const renderSelectedSet = computed(() => {
  if (mode.value === 'marquee') return new Set(marqueePreviewIds.value)
  return committedSelectedSet.value
})

function isNodeSelected(deviceId: number) {
  return renderSelectedSet.value.has(Number(deviceId))
}

function isEdgePulsing(edge: CanvasEdge) {
  return edge.rules.some(rule => pulseRuleSet.value.has(Number(rule.id)))
}

function applyNodeSelection(deviceIds: number[], primaryDeviceId?: number) {
  const ids: number[] = []
  for (const raw of deviceIds) {
    const id = Number(raw)
    if (!Number.isInteger(id) || id <= 0 || ids.includes(id)) continue
    ids.push(id)
  }
  if (!ids.length) {
    emit('select', null)
    return
  }
  if (ids.length === 1) {
    emit('select', { type: 'node', deviceId: ids[0] })
    return
  }
  const primary = Number(primaryDeviceId)
  emit('select', {
    type: 'nodes',
    deviceIds: ids,
    primaryDeviceId: ids.includes(primary) ? primary : ids[ids.length - 1],
  })
}

function toggleNodeSelection(deviceId: number) {
  const ids = committedSelectionIds()
  const index = ids.indexOf(deviceId)
  if (index >= 0) {
    const removedPrimary = committedPrimaryId() === deviceId
    ids.splice(index, 1)
    applyNodeSelection(ids, removedPrimary ? ids[ids.length - 1] : committedPrimaryId())
    return
  }
  applyNodeSelection([...ids, deviceId], deviceId)
}

const edgeCountByDevice = computed(() => {
  const counts = new Map<number, number>()
  for (const edge of props.edges) {
    counts.set(edge.sourceId, (counts.get(edge.sourceId) ?? 0) + 1)
    counts.set(edge.targetId, (counts.get(edge.targetId) ?? 0) + 1)
  }
  return counts
})

const gridSize = computed(() => {
  const grid = Number(props.doc.grid ?? DEFAULT_GRID)
  return Number.isFinite(grid) && grid >= 2 ? grid : DEFAULT_GRID
})

const backgroundUrl = computed(() => props.backgroundUrl || props.doc.background?.url || '')
const backgroundOpacity = computed(() => {
  const value = Number(props.doc.background?.opacity ?? 0.4)
  return Number.isFinite(value) ? clamp(value, 0, 1) : 0.4
})

const surfaceStyle = computed(() => ({
  width: `${props.width}px`,
  height: `${props.height}px`,
  transform: `translate(${vp.x}px, ${vp.y}px) scale(${vp.zoom})`,
  transformOrigin: '0 0',
}))

const gridStyle = computed(() => {
  const g = gridSize.value
  const major = g * 10
  const minorColor = vp.zoom < 0.5 ? 'rgba(16, 24, 40, 0.035)' : 'rgba(16, 24, 40, 0.055)'
  return {
    backgroundImage: [
      `linear-gradient(to right, ${minorColor} 1px, transparent 1px)`,
      `linear-gradient(to bottom, ${minorColor} 1px, transparent 1px)`,
      'linear-gradient(to right, rgba(16, 24, 40, 0.08) 1px, transparent 1px)',
      'linear-gradient(to bottom, rgba(16, 24, 40, 0.08) 1px, transparent 1px)',
    ].join(', '),
    backgroundSize: `${g}px ${g}px, ${g}px ${g}px, ${major}px ${major}px, ${major}px ${major}px`,
  }
})

const rootClass = computed(() => ({
  'is-readonly': props.readonly,
  'is-panning': mode.value === 'pan',
  'is-connecting': mode.value === 'connect',
  'is-marquee': mode.value === 'marquee',
  'can-pan': spacePressed.value,
}))

const connectSourceNode = computed(() => {
  const node = nodeByDeviceId.value.get(connectState.sourceId)
  return node ?? null
})

const connectHoverId = computed(() => {
  if (mode.value !== 'connect') return 0
  return connectState.hoverDeviceId
})

/** 整组拖动的预览位移：按包围盒夹到画布内，避免预览时节点被逐个挤变形 */
const groupDragOffset = computed(() => {
  if (mode.value !== 'node' || !drag.nodes.length) return { x: 0, y: 0 }
  const minX = Math.min(...drag.nodes.map(node => node.x))
  const minY = Math.min(...drag.nodes.map(node => node.y))
  const maxRight = Math.max(...drag.nodes.map(node => node.x + node.w))
  const maxBottom = Math.max(...drag.nodes.map(node => node.y + node.h))
  const minDeltaX = minX >= 0 ? -minX : 0
  const minDeltaY = minY >= 0 ? -minY : 0
  const maxDeltaX = Math.max(minDeltaX, props.width - maxRight)
  const maxDeltaY = Math.max(minDeltaY, props.height - maxBottom)
  return {
    x: clamp(drag.dx, minDeltaX, maxDeltaX),
    y: clamp(drag.dy, minDeltaY, maxDeltaY),
  }
})

function nodePosition(node: LayoutNode) {
  if (mode.value === 'node') {
    const entry = drag.nodes.find(item => item.nodeId === node.id)
    if (entry) {
      const offset = groupDragOffset.value
      return {
        x: clamp(entry.x + offset.x, 0, Math.max(0, props.width - node.w)),
        y: clamp(entry.y + offset.y, 0, Math.max(0, props.height - node.h)),
      }
    }
  }
  return { x: node.x, y: node.y }
}

const marqueeRect = computed<CanvasRect>(() => rectFromPoints(
  marquee.startX,
  marquee.startY,
  marquee.currentX,
  marquee.currentY,
))

const marqueeStyle = computed(() => {
  const rect = marqueeRect.value
  return {
    left: `${rect.x}px`,
    top: `${rect.y}px`,
    width: `${rect.w}px`,
    height: `${rect.h}px`,
  }
})

function marqueeHits(): number[] {
  const rect = marqueeRect.value
  if (rect.w <= 0 && rect.h <= 0) return []
  // 纯水平/垂直拖动会得到零宽或零高：扩成 1px 线宽，仍然按“相交”命中节点
  const hitRect: CanvasRect = {
    x: rect.x,
    y: rect.y,
    w: Math.max(rect.w, 1),
    h: Math.max(rect.h, 1),
  }
  const hits: number[] = []
  for (const node of props.doc.nodes) {
    const deviceId = Number(node.deviceId)
    if (!Number.isInteger(deviceId) || deviceId <= 0) continue
    if (!rectsIntersect(hitRect, { x: node.x, y: node.y, w: node.w, h: node.h })) continue
    if (!hits.includes(deviceId)) hits.push(deviceId)
  }
  return hits
}

function updateMarqueePreview() {
  const hits = marqueeHits()
  marqueePreviewIds.value = marquee.shift
    ? [...marquee.baseIds, ...hits.filter(id => !marquee.baseIds.includes(id))]
    : hits
}

function outputPoint(node: LayoutNode) {
  const position = nodePosition(node)
  return { x: position.x + node.w + 7, y: position.y + node.h / 2 }
}

function inputPoint(node: LayoutNode) {
  const position = nodePosition(node)
  return { x: position.x - 7, y: position.y + node.h / 2 }
}

function bezierPath(from: { x: number, y: number }, to: { x: number, y: number }) {
  const distance = Math.abs(to.x - from.x)
  const forward = to.x >= from.x
  const control = forward
    ? Math.max(48, Math.min(220, distance * 0.5))
    : Math.max(64, Math.min(240, distance * 0.6 + 40))
  return `M ${from.x} ${from.y} C ${from.x + control} ${from.y}, ${to.x - control} ${to.y}, ${to.x} ${to.y}`
}

function edgePath(edge: CanvasEdge) {
  const source = nodeByDeviceId.value.get(edge.sourceId)
  const target = nodeByDeviceId.value.get(edge.targetId)
  if (!source || !target) return ''
  return bezierPath(outputPoint(source), inputPoint(target))
}

const connectPath = computed(() => {
  const source = connectSourceNode.value
  if (!source) return ''
  const from = outputPoint(source)
  return bezierPath(from, { x: connectState.pointerX, y: connectState.pointerY })
})

function isEdgeSelected(edge: CanvasEdge) {
  return props.selection?.type === 'edge'
    && props.selection.sourceId === edge.sourceId
    && props.selection.targetId === edge.targetId
}

function edgeLabelText(edge: CanvasEdge) {
  const labels = [...new Set(edge.actionTypes.map(type => actionShortLabel(type)))]
  const suffix = edge.rules.length > 1 ? ` ×${edge.rules.length}` : ''
  return `${labels.join('/') || '联动'}${suffix}`
}

function edgeLabelStyle(edge: CanvasEdge) {
  const source = nodeByDeviceId.value.get(edge.sourceId)
  const target = nodeByDeviceId.value.get(edge.targetId)
  if (!source || !target) return { display: 'none' }
  const a = nodePosition(source)
  const b = nodePosition(target)
  return {
    left: `${(a.x + source.w + b.x) / 2}px`,
    top: `${(a.y + source.h / 2 + b.y + target.h / 2) / 2}px`,
  }
}

function edgeMarker(edge: CanvasEdge) {
  if (isEdgeSelected(edge)) return 'url(#cv-arrow-selected)'
  return 'url(#cv-arrow)'
}

function deviceKindOf(node: LayoutNode) {
  const device = deviceById.value.get(Number(node.deviceId))
  return deviceKind(device ?? { kind: node.kind as SceneDevice['kind'] })
}

function onNodeOpen(node: LayoutNode) {
  const deviceId = Number(node.deviceId)
  if (!Number.isInteger(deviceId) || deviceId <= 0) return
  emit('open-device', { deviceId })
}

function targetAt(clientX: number, clientY: number): number {
  const element = document.elementFromPoint(clientX, clientY) as HTMLElement | null
  if (!element) return 0
  const input = element.closest('[data-input-node]') as HTMLElement | null
  if (input) return Number(input.dataset.inputNode) || 0
  const node = element.closest('[data-node-device]') as HTMLElement | null
  if (node) return Number(node.dataset.nodeDevice) || 0
  return 0
}

function acceptTarget(deviceId: number) {
  if (!deviceId) return false
  const device = deviceById.value.get(deviceId)
  return Boolean(device && isActionTarget(device))
}

function clientToCanvas(clientX: number, clientY: number) {
  const rect = root.value?.getBoundingClientRect()
  if (!rect) return { x: 0, y: 0 }
  return {
    x: (clientX - rect.left - vp.x) / vp.zoom,
    y: (clientY - rect.top - vp.y) / vp.zoom,
  }
}

function capturePointer(event: PointerEvent) {
  activePointerId.value = event.pointerId
  try {
    root.value?.setPointerCapture(event.pointerId)
  } catch {
    // 某些浏览器在 pointerdown 外调用会抛错，忽略即可
  }
}

function releasePointer(event: PointerEvent) {
  const pointerId = activePointerId.value ?? event.pointerId
  try {
    if (root.value?.hasPointerCapture(pointerId)) root.value.releasePointerCapture(pointerId)
  } catch {
    // ignore
  }
  activePointerId.value = null
}

function startPan(event: PointerEvent) {
  mode.value = 'pan'
  pan.startClientX = event.clientX
  pan.startClientY = event.clientY
  pan.startX = vp.x
  pan.startY = vp.y
  capturePointer(event)
  event.preventDefault()
}

function startNodeDrag(event: PointerEvent, node: LayoutNode) {
  const primaryDeviceId = Number(node.deviceId)
  const selectedIds = committedSelectionIds()
  const groupIds = selectedIds.includes(primaryDeviceId) ? selectedIds : [primaryDeviceId]
  const entries: DragNodeEntry[] = []
  for (const deviceId of groupIds) {
    const target = nodeByDeviceId.value.get(deviceId)
    if (!target) continue
    entries.push({
      nodeId: target.id,
      deviceId,
      x: target.x,
      y: target.y,
      w: target.w,
      h: target.h,
    })
  }
  if (!entries.some(entry => entry.nodeId === node.id)) {
    entries.push({
      nodeId: node.id,
      deviceId: primaryDeviceId,
      x: node.x,
      y: node.y,
      w: node.w,
      h: node.h,
    })
  }

  mode.value = 'node'
  drag.nodeId = node.id
  drag.primaryDeviceId = primaryDeviceId
  drag.nodes = entries
  drag.startClientX = event.clientX
  drag.startClientY = event.clientY
  drag.dx = 0
  drag.dy = 0
  drag.moved = false
  capturePointer(event)
  event.preventDefault()
}

function onNodePointerDown(event: PointerEvent, node: LayoutNode) {
  if (event.button === 1) {
    startPan(event)
    return
  }
  if (event.button !== 0) return
  const deviceId = Number(node.deviceId)
  if (!Number.isInteger(deviceId) || deviceId <= 0) return
  if (spacePressed.value) {
    startPan(event)
    return
  }

  // 只读模式仍允许选择（查看检查器），但不进入拖动
  if (event.shiftKey) {
    toggleNodeSelection(deviceId)
    event.preventDefault()
    return
  }

  if (props.readonly) {
    applyNodeSelection([deviceId], deviceId)
    event.preventDefault()
    return
  }

  const selectedIds = committedSelectionIds()
  const alreadySelected = selectedIds.includes(deviceId)
  const isMulti = selectedIds.length > 1
  if (alreadySelected && isMulti) {
    // 多选后直接拖动任一选中节点：保持整组选择；若只是单击，pointerup 时收窄为单选
    drag.collapseToDeviceId = deviceId
  } else {
    applyNodeSelection([deviceId], deviceId)
    drag.collapseToDeviceId = 0
  }
  startNodeDrag(event, node)
}

function onPortPointerDown(event: PointerEvent, node: LayoutNode) {
  if (props.readonly) return
  if (event.button === 1) {
    startPan(event)
    return
  }
  if (event.button !== 0) return
  const device = deviceById.value.get(Number(node.deviceId))
  if (!device || !isTerminal(device)) return
  const from = outputPoint(node)
  mode.value = 'connect'
  connectState.sourceId = device.id
  connectState.pointerX = from.x
  connectState.pointerY = from.y
  connectState.hoverDeviceId = 0
  connectState.startClientX = event.clientX
  connectState.startClientY = event.clientY
  connectState.moved = false
  capturePointer(event)
  event.preventDefault()
}

function startMarquee(event: PointerEvent) {
  const point = clientToCanvas(event.clientX, event.clientY)
  mode.value = 'marquee'
  marquee.startX = point.x
  marquee.startY = point.y
  marquee.currentX = point.x
  marquee.currentY = point.y
  marquee.startClientX = event.clientX
  marquee.startClientY = event.clientY
  marquee.shift = event.shiftKey
  marquee.baseIds = event.shiftKey ? committedSelectionIds() : []
  marquee.basePrimaryDeviceId = event.shiftKey ? committedPrimaryId() : 0
  marquee.moved = false
  marqueePreviewIds.value = [...marquee.baseIds]
  capturePointer(event)
  event.preventDefault()
}

function onRootPointerDown(event: PointerEvent) {
  if (event.button === 1 || (event.button === 0 && spacePressed.value)) {
    startPan(event)
    return
  }
  if (event.button !== 0) return
  // 空白处左键拖动 = 框选；未拖动则按“点击空白清空选择”处理
  startMarquee(event)
}

function onEdgePointerDown(event: PointerEvent, edge: CanvasEdge) {
  if (event.button === 1 || (event.button === 0 && spacePressed.value)) {
    startPan(event)
    return
  }
  if (event.button !== 0) return
  emit('select', { type: 'edge', sourceId: edge.sourceId, targetId: edge.targetId })
}

function onRootPointerMove(event: PointerEvent) {
  if (mode.value === 'idle') return
  if (activePointerId.value !== null && event.pointerId !== activePointerId.value) return
  if (mode.value === 'pan') {
    vp.x = pan.startX + (event.clientX - pan.startClientX)
    vp.y = pan.startY + (event.clientY - pan.startClientY)
    return
  }
  if (mode.value === 'node') {
    const dx = (event.clientX - drag.startClientX) / vp.zoom
    const dy = (event.clientY - drag.startClientY) / vp.zoom
    drag.dx = dx
    drag.dy = dy
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) drag.moved = true
    return
  }
  if (mode.value === 'marquee') {
    const point = clientToCanvas(event.clientX, event.clientY)
    marquee.currentX = point.x
    marquee.currentY = point.y
    if (Math.abs(event.clientX - marquee.startClientX) > 2
      || Math.abs(event.clientY - marquee.startClientY) > 2) {
      marquee.moved = true
    }
    updateMarqueePreview()
    return
  }
  if (mode.value === 'connect') {
    const point = clientToCanvas(event.clientX, event.clientY)
    connectState.pointerX = point.x
    connectState.pointerY = point.y
    if (Math.abs(event.clientX - connectState.startClientX) > 2
      || Math.abs(event.clientY - connectState.startClientY) > 2) {
      connectState.moved = true
    }
    const targetId = targetAt(event.clientX, event.clientY)
    connectState.hoverDeviceId = targetId !== connectState.sourceId && acceptTarget(targetId) ? targetId : 0
  }
}

function resetDrag() {
  drag.nodeId = ''
  drag.primaryDeviceId = 0
  drag.collapseToDeviceId = 0
  drag.nodes = []
  drag.dx = 0
  drag.dy = 0
  drag.moved = false
}

function finishNodeDrag(event: PointerEvent) {
  if (drag.moved && drag.nodes.length) {
    const positions = moveNodesWithinBounds(
      drag.nodes.map(entry => ({
        nodeId: entry.nodeId,
        x: entry.x,
        y: entry.y,
        w: entry.w,
        h: entry.h,
      })),
      drag.dx,
      drag.dy,
      {
        width: props.width,
        height: props.height,
        grid: gridSize.value,
        snap: !event.altKey,
      },
    )
    const changed = positions.filter((position) => {
      const node = props.doc.nodes.find(item => item.id === position.nodeId)
      return Boolean(node && (node.x !== position.x || node.y !== position.y))
    })
    if (changed.length) emit('move-nodes', { nodes: changed })
  } else if (drag.collapseToDeviceId) {
    // 在多选状态下单纯点击某个已选中节点：拖动才整组移动，点击则收窄为单选
    applyNodeSelection([drag.collapseToDeviceId], drag.collapseToDeviceId)
  }
  resetDrag()
}

function resetMarquee() {
  marquee.startX = 0
  marquee.startY = 0
  marquee.currentX = 0
  marquee.currentY = 0
  marquee.baseIds = []
  marquee.basePrimaryDeviceId = 0
  marquee.shift = false
  marquee.moved = false
  marqueePreviewIds.value = []
}

function finishMarquee() {
  if (!marquee.moved) {
    // 空白处单击：普通点击清空，Shift 点击保持原选择
    if (!marquee.shift) emit('select', null)
    resetMarquee()
    return
  }
  const hits = marqueeHits()
  const ids = marquee.shift
    ? [...marquee.baseIds, ...hits.filter(id => !marquee.baseIds.includes(id))]
    : hits
  const primary = marquee.shift && ids.includes(marquee.basePrimaryDeviceId)
    ? marquee.basePrimaryDeviceId
    : ids[ids.length - 1]
  applyNodeSelection(ids, primary)
  resetMarquee()
}

function finishConnect(event: PointerEvent) {
  if (!connectState.moved) {
    connectState.sourceId = 0
    connectState.hoverDeviceId = 0
    return
  }
  const targetId = targetAt(event.clientX, event.clientY)
  if (targetId && targetId !== connectState.sourceId && acceptTarget(targetId)) {
    emit('connect', { sourceId: connectState.sourceId, targetId })
  } else if (targetId && targetId === connectState.sourceId) {
    emit('notice', '不能把联动连到触发终端自己')
  } else if (targetId && !acceptTarget(targetId)) {
    emit('notice', '目标设备不支持联动动作（只有门锁 / 灯 / 音响 / 屏可以接收）')
  } else {
    emit('notice', '请把线拖到被控设备左侧的输入端口')
  }
  connectState.sourceId = 0
  connectState.hoverDeviceId = 0
}

function onRootPointerUp(event: PointerEvent) {
  if (mode.value === 'idle') return
  if (activePointerId.value !== null && event.pointerId !== activePointerId.value) return
  if (mode.value === 'node') finishNodeDrag(event)
  if (mode.value === 'marquee') finishMarquee()
  if (mode.value === 'pan') emit('viewport', { x: vp.x, y: vp.y, zoom: vp.zoom })
  if (mode.value === 'connect') finishConnect(event)
  mode.value = 'idle'
  releasePointer(event)
}

function cancelInteraction() {
  if (mode.value === 'node') resetDrag()
  if (mode.value === 'marquee') resetMarquee()
  if (mode.value === 'pan') {
    vp.x = pan.startX
    vp.y = pan.startY
  }
  if (mode.value === 'connect') {
    connectState.sourceId = 0
    connectState.hoverDeviceId = 0
    connectState.moved = false
  }
  if (mode.value !== 'idle' && activePointerId.value !== null) {
    try {
      if (root.value?.hasPointerCapture(activePointerId.value)) {
        root.value.releasePointerCapture(activePointerId.value)
      }
    } catch {
      // ignore
    }
  }
  activePointerId.value = null
  mode.value = 'idle'
}

function zoomAt(factor: number, anchorX: number, anchorY: number) {
  const oldZoom = vp.zoom
  const nextZoom = clamp(oldZoom * factor, MIN_ZOOM, MAX_ZOOM)
  if (Math.abs(nextZoom - oldZoom) < 0.0001) return
  const canvasX = (anchorX - vp.x) / oldZoom
  const canvasY = (anchorY - vp.y) / oldZoom
  vp.zoom = nextZoom
  vp.x = anchorX - canvasX * nextZoom
  vp.y = anchorY - canvasY * nextZoom
  emit('viewport', { x: vp.x, y: vp.y, zoom: vp.zoom })
}

function onWheel(event: WheelEvent) {
  const rect = root.value?.getBoundingClientRect()
  if (!rect) return
  const factor = Math.exp(-event.deltaY * 0.0015)
  zoomAt(factor, event.clientX - rect.left, event.clientY - rect.top)
}

function zoomBy(factor: number) {
  const rect = root.value?.getBoundingClientRect()
  if (!rect) return
  zoomAt(factor, rect.width / 2, rect.height / 2)
}

function resetView() {
  vp.zoom = 1
  vp.x = 0
  vp.y = 0
  emit('viewport', { x: vp.x, y: vp.y, zoom: vp.zoom })
}

function fitView() {
  const rect = root.value?.getBoundingClientRect()
  if (!rect) return
  const padding = 48
  const zoom = clamp(
    Math.min(
      (rect.width - padding * 2) / Math.max(1, props.width),
      (rect.height - padding * 2) / Math.max(1, props.height),
    ),
    MIN_ZOOM,
    MAX_ZOOM,
  )
  vp.zoom = zoom
  vp.x = Math.max(0, (rect.width - props.width * zoom) / 2)
  vp.y = Math.max(0, (rect.height - props.height * zoom) / 2)
  emit('viewport', { x: vp.x, y: vp.y, zoom: vp.zoom })
}

function isTypingTarget(target: EventTarget | null) {
  const element = target as HTMLElement | null
  if (!element) return false
  const tag = element.tagName
  return tag === 'INPUT'
    || tag === 'SELECT'
    || tag === 'TEXTAREA'
    || tag === 'BUTTON'
    || tag === 'A'
    || Boolean(element.isContentEditable)
}

const ARROW_DELTAS: Record<string, [number, number]> = {
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
}

function onWindowKeyDown(event: KeyboardEvent) {
  if (event.key === 'Escape') {
    cancelInteraction()
    return
  }
  // 输入框 / 下拉 / 按钮 / 链接聚焦时不抢键（节点本身是 div[role=button]，仍可键盘移动）
  if (isTypingTarget(event.target)) return
  // 动作选择/画布设置弹窗打开时，键盘快捷键归弹窗，不操作背后的画布
  if (typeof document !== 'undefined' && document.querySelector('.modal-backdrop')) return

  if (event.code === 'Space') {
    if (!spacePressed.value) spacePressed.value = true
    event.preventDefault()
    return
  }
  if ((event.ctrlKey || event.metaKey) && event.key === '0') {
    event.preventDefault()
    resetView()
    return
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (props.readonly) return
    const deviceIds = committedSelectionIds()
    if (!deviceIds.length) return
    event.preventDefault()
    emit('delete-nodes', { deviceIds })
    return
  }

  const direction = ARROW_DELTAS[event.key]
  if (!direction) return
  if (event.ctrlKey || event.metaKey || event.altKey) return
  if (props.readonly) return
  const deviceIds = committedSelectionIds()
  if (!deviceIds.length) return

  const nodes = deviceIds
    .map((deviceId) => {
      const node = nodeByDeviceId.value.get(deviceId)
      return node
        ? { nodeId: node.id, x: node.x, y: node.y, w: node.w, h: node.h }
        : null
    })
    .filter((node): node is { nodeId: string, x: number, y: number, w: number, h: number } => Boolean(node))
  if (!nodes.length) return

  event.preventDefault()
  const step = event.shiftKey ? 10 : 1
  const positions = moveNodesWithinBounds(nodes, direction[0] * step, direction[1] * step, {
    width: props.width,
    height: props.height,
    grid: gridSize.value,
    // 方向键是 1px/10px 精确微移，不能吸附回网格
    snap: false,
  })
  const changed = positions.filter((position) => {
    const node = props.doc.nodes.find(item => item.id === position.nodeId)
    return Boolean(node && (node.x !== position.x || node.y !== position.y))
  })
  if (changed.length) emit('move-nodes', { nodes: changed })
}

function onWindowKeyUp(event: KeyboardEvent) {
  if (event.code === 'Space') spacePressed.value = false
}

function onWindowBlur() {
  spacePressed.value = false
}

function onDrop(event: DragEvent) {
  event.preventDefault()
  if (props.readonly) return
  const raw = event.dataTransfer?.getData('application/x-envets-device')
    || event.dataTransfer?.getData('text/plain')
    || ''
  const deviceId = Number(raw)
  if (!Number.isInteger(deviceId) || deviceId <= 0) return
  const point = clientToCanvas(event.clientX, event.clientY)
  const nodeWidth = 200
  const nodeHeight = 76
  const x = clamp(
    snapValue(point.x - nodeWidth / 2, gridSize.value, event.altKey),
    0,
    Math.max(0, props.width - nodeWidth),
  )
  const y = clamp(
    snapValue(point.y - nodeHeight / 2, gridSize.value, event.altKey),
    0,
    Math.max(0, props.height - nodeHeight),
  )
  emit('drop-device', { deviceId, x, y })
}

function onDragOver(event: DragEvent) {
  if (props.readonly) return
  event.preventDefault()
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}

onMounted(() => {
  window.addEventListener('keydown', onWindowKeyDown)
  window.addEventListener('keyup', onWindowKeyUp)
  window.addEventListener('blur', onWindowBlur)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onWindowKeyDown)
  window.removeEventListener('keyup', onWindowKeyUp)
  window.removeEventListener('blur', onWindowBlur)
})

defineExpose({ zoomBy, resetView, fitView, cancelInteraction })
</script>

<template>
  <div
    ref="root"
    class="canvas-root"
    :class="rootClass"
    @pointerdown="onRootPointerDown"
    @pointermove="onRootPointerMove"
    @pointerup="onRootPointerUp"
    @pointercancel="cancelInteraction"
    @wheel.prevent="onWheel"
    @contextmenu.prevent
    @dragover="onDragOver"
    @drop="onDrop"
  >
    <div class="canvas-surface" :style="surfaceStyle">
      <img
        v-if="backgroundUrl"
        class="canvas-bg"
        :src="backgroundUrl"
        alt="画布背景"
        :style="{ opacity: backgroundOpacity }"
        draggable="false"
      />
      <div class="canvas-grid" :style="gridStyle" />

      <svg
        class="canvas-edges"
        :width="width"
        :height="height"
        :viewBox="`0 0 ${width} ${height}`"
        aria-hidden="true"
      >
        <defs>
          <marker id="cv-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 8 4 L 0 8 z" fill="#98a2b3" />
          </marker>
          <marker id="cv-arrow-selected" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 8 4 L 0 8 z" fill="#2563eb" />
          </marker>
        </defs>
        <g v-for="edge in edges" :key="edge.id">
          <path
            class="edge-hit"
            :d="edgePath(edge)"
            @pointerdown.stop.prevent="onEdgePointerDown($event, edge)"
          />
          <path
            class="edge-line"
            :class="{
              'is-selected': isEdgeSelected(edge),
              'is-disabled': !edge.enabled,
              'is-pulse': isEdgePulsing(edge),
            }"
            :d="edgePath(edge)"
            :marker-end="edgeMarker(edge)"
          />
        </g>
        <path v-if="mode === 'connect' && connectPath" class="edge-temp" :d="connectPath" />
      </svg>

      <CanvasNode
        v-for="node in doc.nodes"
        :key="node.id"
        :node="node"
        :device="deviceById.get(Number(node.deviceId)) ?? null"
        :x="nodePosition(node).x"
        :y="nodePosition(node).y"
        :selected="isNodeSelected(Number(node.deviceId))"
        :connect-target="connectHoverId === Number(node.deviceId)"
        :readonly="readonly"
        :edge-count="edgeCountByDevice.get(Number(node.deviceId)) ?? 0"
        :only-check-in="isTerminal(deviceById.get(Number(node.deviceId)) ?? { kind: deviceKindOf(node) }) && !linkedSet.has(Number(node.deviceId))"
        :pulse="pulseDeviceSet.has(Number(node.deviceId))"
        :pulse-state="pulseDeviceSet.has(Number(node.deviceId)) && pulseFailureSet.has(Number(node.deviceId)) ? 'failed' : 'ok'"
        @select="applyNodeSelection([Number(node.deviceId)], Number(node.deviceId))"
        @node-pointerdown="event => onNodePointerDown(event, node)"
        @port-pointerdown="event => onPortPointerDown(event, node)"
        @open="onNodeOpen(node)"
      />

      <div
        v-for="edge in edges"
        :key="`label-${edge.id}`"
        class="edge-label"
        :class="{
          'is-selected': isEdgeSelected(edge),
          'is-disabled': !edge.enabled,
          'is-pulse': isEdgePulsing(edge),
        }"
        :style="edgeLabelStyle(edge)"
        @pointerdown.stop.prevent="onEdgePointerDown($event, edge)"
      >
        {{ edgeLabelText(edge) }}
      </div>

      <div v-if="mode === 'marquee'" class="canvas-marquee" :style="marqueeStyle" />
    </div>

    <div v-if="!doc.nodes.length" class="canvas-empty">
      <strong>画布还是空的</strong>
      <span>从左侧设备库拖入设备，或点「添加」放到画布上</span>
    </div>

    <div v-if="readonly" class="canvas-readonly-tip">只读：可以平移和缩放，不能修改布局</div>
  </div>
</template>

<style scoped>
.canvas-root {
  position: relative;
  width: 100%;
  height: clamp(520px, calc(100vh - 260px), 880px);
  overflow: hidden;
  background: #eef1f4;
  border: 1px solid var(--border);
  border-radius: 10px;
  touch-action: none;
  user-select: none;
  cursor: default;
}

.canvas-root.can-pan {
  cursor: grab;
}

.canvas-root.is-panning {
  cursor: grabbing;
}

.canvas-root.is-connecting {
  cursor: crosshair;
}

.canvas-root.is-marquee {
  cursor: crosshair;
}

.canvas-surface {
  position: absolute;
  left: 0;
  top: 0;
  background-color: #fbfcfd;
  box-shadow: 0 0 0 1px rgba(16, 24, 40, 0.04);
  will-change: transform;
}

.canvas-bg {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: fill;
  pointer-events: none;
  user-select: none;
}

.canvas-grid {
  position: absolute;
  inset: 0;
  pointer-events: none;
}

.canvas-edges {
  position: absolute;
  left: 0;
  top: 0;
  overflow: visible;
  pointer-events: none;
}

.edge-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 16;
  pointer-events: stroke;
  cursor: pointer;
}

.edge-line {
  fill: none;
  stroke: #98a2b3;
  stroke-width: 2;
  pointer-events: none;
}

.edge-line.is-selected {
  stroke: var(--accent);
  stroke-width: 2.5;
}

.edge-line.is-disabled {
  stroke: #d0d5dd;
  stroke-dasharray: 6 4;
}

/* SSE 运行流：命中的连线短暂高亮（设计 §8.7） */
.edge-line.is-pulse {
  stroke: #12b76a;
  stroke-width: 3;
  filter: drop-shadow(0 0 4px rgba(18, 183, 106, 0.55));
}

.edge-label.is-pulse {
  border-color: #12b76a;
  color: #067647;
  background: #ecfdf3;
}

.edge-temp {
  fill: none;
  stroke: var(--accent);
  stroke-width: 2;
  stroke-dasharray: 6 4;
  pointer-events: none;
}

.edge-label {
  position: absolute;
  transform: translate(-50%, -50%);
  padding: 1px 7px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: #fff;
  color: var(--muted);
  font-size: 11px;
  line-height: 18px;
  white-space: nowrap;
  cursor: pointer;
  z-index: 3;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.05);
}

.edge-label.is-selected {
  border-color: var(--accent);
  background: #eff4ff;
  color: var(--accent);
}

.edge-label.is-disabled {
  color: #98a2b3;
  border-style: dashed;
}

.canvas-marquee {
  position: absolute;
  z-index: 8;
  border: 1px solid var(--accent);
  background: rgba(37, 99, 235, 0.1);
  border-radius: 2px;
  pointer-events: none;
}

.canvas-empty {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 4px;
  color: var(--muted);
  font-size: 13px;
  pointer-events: none;
  text-align: center;
  padding: 16px;
}

.canvas-empty strong {
  font-size: 15px;
  color: var(--text);
}

.canvas-readonly-tip {
  position: absolute;
  left: 8px;
  bottom: 8px;
  padding: 4px 10px;
  border-radius: 999px;
  background: rgba(16, 24, 40, 0.78);
  color: #fff;
  font-size: 11px;
  pointer-events: none;
}
</style>
