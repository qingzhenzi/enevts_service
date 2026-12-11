/**
 * 画布 `LayoutDoc` 的运行时校验（纯函数，无 DB / Nuxt / Node 运行时依赖）。
 *
 * 为什么需要它：`layouts.doc` 是客户端送来的 JSON，类型只能约束编译期；
 * 落库前必须在这里做边界/重复/坐标校验，否则一条坏 doc 会让画布整个打不开。
 *
 * 校验分两层：
 * - `validateLayoutDoc(raw)`：纯结构校验（类型、范围、id/deviceId 唯一），
 *   新建/保存（POST/PUT）与回滚用它；不查设备是否存在。
 * - `validateLayoutDoc(raw, { devices })`：在上面基础上增加“设备存在且 active”，
 *   发布（publish）用它；所有问题汇总进 `errors[]`，一次返回给画布 UI。
 *
 * 注意：这里只做“形状/边界”校验，不断言 kind 与设备的匹配关系（那是规则层的
 * capabilities 校验）；连线也不落 doc（由 automation_rules 推导，设计 §8.4）。
 *
 * 参见 docs/automation-linkage-design.md §8.5、§9.4、§10.1。
 */
import type {
  LayoutBackground,
  LayoutDoc,
  LayoutNode,
  LayoutViewport,
} from '../../shared/layout'

/** 画布 doc 的硬边界；路由、测试、前端提示共用同一组常量 */
export const LAYOUT_DOC_LIMITS = {
  /** 单画布节点上限（设计 §8.6：≤200 节点性能足够，500 是硬上限） */
  maxNodes: 500,
  /** 视口缩放 25%–200%（设计 §8.2） */
  minZoom: 0.25,
  maxZoom: 2,
  /** 网格吸附步长 4–64px，默认 8 */
  minGrid: 4,
  maxGrid: 64,
  /** 背景图地址长度上限 */
  maxBackgroundUrl: 2048,
  /** 节点坐标边界，防止把节点拖到坐标无穷远 */
  minCoord: -100_000,
  maxCoord: 100_000,
  /** 节点最小/最大尺寸 */
  minNodeSize: 32,
  maxNodeSize: 2000,
  /** 节点 id / label 长度上限 */
  maxNodeId: 64,
  maxLabel: 64,
  /** 设备大类字符串长度上限 */
  maxKind: 64,
} as const

/** 发布校验需要的设备快照（从 devices 表按 id 查出来的最小字段集） */
export interface LayoutDeviceInfo {
  id: number
  name?: string | null
  status?: string | null
}

export interface ValidateLayoutOptions {
  /**
   * 提供时，节点引用的设备必须存在且 status=active；
   * 不提供时只做结构校验（草稿保存允许引用暂时不存在的设备）。
   */
  devices?: ReadonlyMap<number, LayoutDeviceInfo>
}

export interface LayoutDocValidation {
  /** 全部通过时为规范化后的 doc；有任何错误为 null */
  doc: LayoutDoc | null
  /** 给 UI 直接展示的错误列表，一次汇总全部问题 */
  errors: string[]
}

/** 新建画布的默认空 doc（设计 §9.4，契约：nodes [], viewport {0,0,1}, grid 8） */
export function createEmptyLayoutDoc(): LayoutDoc {
  return {
    nodes: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    grid: 8,
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readFiniteNumber(value: unknown, label: string, errors: string[]): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    errors.push(`${label} 必须是有限数字`)
    return null
  }
  return value
}

function readRangedNumber(
  value: unknown,
  label: string,
  min: number,
  max: number,
  errors: string[],
): number | null {
  const number = readFiniteNumber(value, label, errors)
  if (number === null) return null
  if (number < min || number > max) {
    errors.push(`${label} 必须在 ${min} 到 ${max} 之间`)
    return null
  }
  return number
}

interface NodeContext {
  /** node.id → 首次出现的下标，用于重复提示 */
  nodeIds: Map<string, number>
  /** deviceId → 首次出现的下标 */
  deviceAt: Map<number, number>
  devices?: ReadonlyMap<number, LayoutDeviceInfo>
}

function normalizeNode(raw: unknown, index: number, ctx: NodeContext, errors: string[]): LayoutNode | null {
  const prefix = `nodes[${index}]`
  if (!isPlainObject(raw)) {
    errors.push(`${prefix} 必须是对象`)
    return null
  }

  // ---- id：非空、≤64、同 doc 唯一 ----
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  if (!id) {
    errors.push(`${prefix}.id 不能为空`)
  } else if (id.length > LAYOUT_DOC_LIMITS.maxNodeId) {
    errors.push(`${prefix}.id 不能超过 ${LAYOUT_DOC_LIMITS.maxNodeId} 个字符`)
  } else {
    const first = ctx.nodeIds.get(id)
    if (first !== undefined) {
      errors.push(`${prefix}.id 与 nodes[${first}] 重复：${id}`)
    } else {
      ctx.nodeIds.set(id, index)
    }
  }

  // ---- kind：非空字符串；具体取值由设备/画布决定，这里不锁枚举 ----
  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : ''
  if (!kind) {
    errors.push(`${prefix}.kind 不能为空`)
  } else if (kind.length > LAYOUT_DOC_LIMITS.maxKind) {
    errors.push(`${prefix}.kind 不能超过 ${LAYOUT_DOC_LIMITS.maxKind} 个字符`)
  }

  // ---- deviceId：可空；同一画布内最多一个节点 ----
  let deviceId: number | null = null
  if (raw.deviceId !== undefined && raw.deviceId !== null) {
    const parsed = raw.deviceId
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed <= 0) {
      errors.push(`${prefix}.deviceId 必须是正整数`)
    } else {
      deviceId = parsed
      const first = ctx.deviceAt.get(parsed)
      if (first !== undefined) {
        errors.push(`${prefix}.deviceId 与 nodes[${first}] 重复：设备 #${parsed}`)
      } else {
        ctx.deviceAt.set(parsed, index)
        // 只在首次出现时查设备，避免同一设备重复时刷屏
        if (ctx.devices) {
          const device = ctx.devices.get(parsed)
          if (!device) {
            errors.push(`${prefix}：设备 #${parsed} 不存在`)
          } else if (device.status && device.status !== 'active') {
            errors.push(`${prefix}：设备「${device.name || `#${parsed}`}」已停用`)
          }
        }
      }
    }
  }

  // ---- 坐标 / 尺寸 ----
  const x = readRangedNumber(
    raw.x,
    `${prefix}.x`,
    LAYOUT_DOC_LIMITS.minCoord,
    LAYOUT_DOC_LIMITS.maxCoord,
    errors,
  )
  const y = readRangedNumber(
    raw.y,
    `${prefix}.y`,
    LAYOUT_DOC_LIMITS.minCoord,
    LAYOUT_DOC_LIMITS.maxCoord,
    errors,
  )
  const w = readRangedNumber(
    raw.w,
    `${prefix}.w`,
    LAYOUT_DOC_LIMITS.minNodeSize,
    LAYOUT_DOC_LIMITS.maxNodeSize,
    errors,
  )
  const h = readRangedNumber(
    raw.h,
    `${prefix}.h`,
    LAYOUT_DOC_LIMITS.minNodeSize,
    LAYOUT_DOC_LIMITS.maxNodeSize,
    errors,
  )

  // ---- 可选展示字段 ----
  let rotation: number | undefined
  if (raw.rotation !== undefined && raw.rotation !== null) {
    const value = readFiniteNumber(raw.rotation, `${prefix}.rotation`, errors)
    if (value !== null) rotation = value
  }

  let z: number | undefined
  if (raw.z !== undefined && raw.z !== null) {
    const value = readFiniteNumber(raw.z, `${prefix}.z`, errors)
    if (value !== null) z = value
  }

  let label: string | undefined
  if (raw.label !== undefined && raw.label !== null) {
    if (typeof raw.label !== 'string') {
      errors.push(`${prefix}.label 必须是字符串`)
    } else {
      const text = raw.label.trim()
      if (text.length > LAYOUT_DOC_LIMITS.maxLabel) {
        errors.push(`${prefix}.label 不能超过 ${LAYOUT_DOC_LIMITS.maxLabel} 个字符`)
      } else if (text) {
        label = text
      }
    }
  }

  let icon: string | undefined
  if (typeof raw.icon === 'string' && raw.icon.trim()) {
    icon = raw.icon.trim()
  }

  const node: LayoutNode = {
    id,
    kind,
    x: x ?? 0,
    y: y ?? 0,
    w: w ?? LAYOUT_DOC_LIMITS.minNodeSize,
    h: h ?? LAYOUT_DOC_LIMITS.minNodeSize,
  }
  if (deviceId !== null) node.deviceId = deviceId
  if (rotation !== undefined) node.rotation = rotation
  if (z !== undefined) node.z = z
  if (label !== undefined) node.label = label
  if (icon !== undefined) node.icon = icon

  return node
}

function normalizeViewport(raw: unknown, errors: string[]): LayoutViewport | null {
  if (!isPlainObject(raw)) {
    errors.push('doc.viewport 必须是对象')
    return null
  }

  const x = readFiniteNumber(raw.x, 'doc.viewport.x', errors)
  const y = readFiniteNumber(raw.y, 'doc.viewport.y', errors)
  const zoom = readFiniteNumber(raw.zoom, 'doc.viewport.zoom', errors)

  if (zoom !== null && (zoom < LAYOUT_DOC_LIMITS.minZoom || zoom > LAYOUT_DOC_LIMITS.maxZoom)) {
    errors.push(
      `doc.viewport.zoom 必须在 ${LAYOUT_DOC_LIMITS.minZoom} 到 ${LAYOUT_DOC_LIMITS.maxZoom} 之间`,
    )
  }

  if (x === null || y === null || zoom === null) return null
  if (zoom < LAYOUT_DOC_LIMITS.minZoom || zoom > LAYOUT_DOC_LIMITS.maxZoom) return null
  return { x, y, zoom }
}

function normalizeBackground(raw: unknown, errors: string[]): LayoutBackground | undefined {
  if (raw === undefined || raw === null) return undefined
  if (!isPlainObject(raw)) {
    errors.push('doc.background 必须是对象')
    return undefined
  }

  const background: LayoutBackground = {}

  if (raw.url !== undefined && raw.url !== null) {
    if (typeof raw.url !== 'string') {
      errors.push('doc.background.url 必须是字符串')
    } else {
      const url = raw.url.trim()
      if (url.length > LAYOUT_DOC_LIMITS.maxBackgroundUrl) {
        errors.push(
          `doc.background.url 不能超过 ${LAYOUT_DOC_LIMITS.maxBackgroundUrl} 个字符`,
        )
      } else if (url) {
        background.url = url
      }
    }
  }

  if (raw.opacity !== undefined && raw.opacity !== null) {
    if (
      typeof raw.opacity !== 'number'
      || !Number.isFinite(raw.opacity)
      || raw.opacity < 0
      || raw.opacity > 1
    ) {
      errors.push('doc.background.opacity 必须在 0 到 1 之间')
    } else {
      background.opacity = raw.opacity
    }
  }

  return Object.keys(background).length ? background : undefined
}

/**
 * 校验并规范化一份画布 doc。
 *
 * 不抛异常：所有问题都进 `errors[]`，由路由决定 400/409。
 * 传入 `options.devices` 时，额外校验节点引用的设备存在且 active（发布用）。
 */
export function validateLayoutDoc(
  raw: unknown,
  options: ValidateLayoutOptions = {},
): LayoutDocValidation {
  const errors: string[] = []

  if (!isPlainObject(raw)) {
    return { doc: null, errors: ['doc 必须是 JSON 对象'] }
  }

  let nodes: LayoutNode[] = []
  if (!Array.isArray(raw.nodes)) {
    errors.push('doc.nodes 必须是数组')
  } else if (raw.nodes.length > LAYOUT_DOC_LIMITS.maxNodes) {
    errors.push(
      `doc.nodes 最多 ${LAYOUT_DOC_LIMITS.maxNodes} 个节点（当前 ${raw.nodes.length}）`,
    )
  } else {
    const ctx: NodeContext = {
      nodeIds: new Map(),
      deviceAt: new Map(),
      devices: options.devices,
    }
    nodes = raw.nodes
      .map((item, index) => normalizeNode(item, index, ctx, errors))
      .filter((node): node is LayoutNode => node !== null)
  }

  const viewport = normalizeViewport(raw.viewport, errors)

  let grid = 0
  if (
    typeof raw.grid !== 'number'
    || !Number.isInteger(raw.grid)
    || raw.grid < LAYOUT_DOC_LIMITS.minGrid
    || raw.grid > LAYOUT_DOC_LIMITS.maxGrid
  ) {
    errors.push(
      `doc.grid 必须是 ${LAYOUT_DOC_LIMITS.minGrid} 到 ${LAYOUT_DOC_LIMITS.maxGrid} 的整数`,
    )
  } else {
    grid = raw.grid
  }

  const background = normalizeBackground(raw.background, errors)

  if (errors.length || !viewport) {
    return { doc: null, errors }
  }

  const doc: LayoutDoc = { nodes, viewport, grid }
  if (background) doc.background = background
  return { doc, errors: [] }
}

/**
 * 从原始 doc 里安全地抽出所有被引用的设备 id（去重、只保留正整数）。
 * 发布路由先用它一次查出设备，再把 Map 传给 `validateLayoutDoc`，
 * 避免先结构校验、再设备校验的二次遍历。
 */
export function collectLayoutDeviceIds(raw: unknown): number[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.nodes)) return []

  const ids = new Set<number>()
  for (const node of raw.nodes) {
    if (!isPlainObject(node)) continue
    const deviceId = node.deviceId
    if (typeof deviceId === 'number' && Number.isInteger(deviceId) && deviceId > 0) {
      ids.add(deviceId)
    }
  }
  return [...ids]
}
