/**
 * 可视化编排（画布 / layouts）的共享纯类型。
 *
 * 约束：
 * - 只放类型，不放运行时代码，也不 import 数据库/Nuxt/Node 运行时，
 *   前后端与管理端画布直接引用同一份定义。
 * - 与数据库 `layouts.doc` / `layout_versions.doc` 的 JSON 形状一一对应。
 *   服务端落库前仍须做运行时校验，类型只是编译期约束。
 * - 时间字段在 API / 共享类型里统一用 ISO 8601 字符串（UTC，带 Z），
 *   数据库行内是 Date，由 server 层自行转换。
 * - 连线不落库：由 automation_rules 推导（设计 §8.4）。
 *
 * 参见 docs/automation-linkage-design.md §8、§9.4、§10.1。
 */

/** 画布上的一个设备节点；纯展示态，位置与尺寸吸附到 doc.grid */
export interface LayoutNode {
  /** 画布内唯一；同一设备在同一画布最多一个节点 */
  id: string
  /** 关联设备；未放置/占位节点可以为空 */
  deviceId?: number | null
  /** 设备大类，见 shared/automation.ts 的 DeviceKind */
  kind: string
  /** 画布坐标（左上角） */
  x: number
  y: number
  w: number
  h: number
  /** 旋转角度（度），缺省 0 */
  rotation?: number
  /** 层叠顺序，越大越靠上；缺省按数组顺序 */
  z?: number
  /** 节点显示名；缺省用设备名 */
  label?: string
  /** 图标标识（前端图标集 key） */
  icon?: string
}

/** 画布视口：平移 + 缩放（25%–200%） */
export interface LayoutViewport {
  x: number
  y: number
  zoom: number
}

/** 画布背景图（可选），叠在网格之下 */
export interface LayoutBackground {
  /** 平面图地址 */
  url?: string
  /** 0–1 */
  opacity?: number
}

/** `layouts.doc` / `layout_versions.doc` 的形状（设计 §9.4） */
export interface LayoutDoc {
  nodes: LayoutNode[]
  viewport: LayoutViewport
  grid: number
  background?: LayoutBackground
}

/** 画布状态：draft 可编辑，published 已发布 */
export type LayoutStatus = 'draft' | 'published'

/** 列表/摘要（API 用，不含 doc） */
export interface LayoutSummary {
  id: number
  siteId: number | null
  name: string
  width: number
  height: number
  backgroundUrl: string | null
  version: number
  status: LayoutStatus
  /** ISO 8601；从未发布为 null */
  publishedAt: string | null
  updatedBy: number | null
  /** ISO 8601 */
  createdAt: string
  /** ISO 8601 */
  updatedAt: string
}

/** 详情（API 用，含 doc） */
export interface LayoutRecord extends LayoutSummary {
  doc: LayoutDoc
}

/** 发布快照（GET /api/admin/layouts/[id] 的历史版本 / 回滚用） */
export interface LayoutVersionRecord {
  id: number
  layoutId: number
  version: number
  doc: LayoutDoc
  publishedBy: number | null
  /** ISO 8601 */
  publishedAt: string
}
