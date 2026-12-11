import { describe, expect, it } from 'vitest'
import {
  clamp,
  moveNodesWithinBounds,
  rectFromPoints,
  rectsIntersect,
  snapValue,
  type MovableCanvasNode,
} from '../../app/component/automation/scene-types'

/**
 * 画布几何纯函数（设计 §8.2 / §8.7）。
 *
 * 这些函数被 CanvasBoard 直接使用：多选拖动、框选命中、方向键微移都依赖它们，
 * 所以在这里锁定吸附、边界 clamp、矩形相交与批量移动的语义。
 */

function node(overrides: Partial<MovableCanvasNode> & Pick<MovableCanvasNode, 'nodeId'>): MovableCanvasNode {
  return { x: 0, y: 0, w: 100, h: 76, ...overrides }
}

describe('snapValue 吸附', () => {
  it('默认 8px 网格四舍五入到最近网格', () => {
    expect(snapValue(0)).toBe(0)
    expect(snapValue(3)).toBe(0)
    expect(snapValue(4)).toBe(8)
    expect(snapValue(5)).toBe(8)
    expect(snapValue(7)).toBe(8)
    expect(snapValue(8)).toBe(8)
    expect(snapValue(12)).toBe(16)
    expect(snapValue(13)).toBe(16)
  })

  it('支持自定义网格与负数坐标', () => {
    expect(snapValue(14, 10)).toBe(10)
    expect(snapValue(16, 10)).toBe(20)
    expect(snapValue(20, 12)).toBe(24)
    expect(snapValue(-5, 8)).toBe(-8)
  })

  it('grid 非法时回退到默认 8px', () => {
    expect(snapValue(5, 0)).toBe(8)
    expect(snapValue(5, 1)).toBe(8)
    expect(snapValue(5, Number.NaN)).toBe(8)
    expect(snapValue(5, Number.POSITIVE_INFINITY)).toBe(8)
  })

  it('disabled = true 时关闭吸附，只取整（Alt 拖动）', () => {
    expect(snapValue(13.4, 8, true)).toBe(13)
    expect(snapValue(13.6, 8, true)).toBe(14)
    expect(snapValue(-3.2, 8, true)).toBe(-3)
  })
})

describe('clamp 边界夹取', () => {
  it('区间内保持原值', () => {
    expect(clamp(5, 0, 10)).toBe(5)
    expect(clamp(0, 0, 10)).toBe(0)
    expect(clamp(10, 0, 10)).toBe(10)
  })

  it('越界夹到最近边界', () => {
    expect(clamp(-5, 0, 10)).toBe(0)
    expect(clamp(15, 0, 10)).toBe(10)
    expect(clamp(Number.NEGATIVE_INFINITY, 0, 10)).toBe(0)
  })

  it('零尺寸区间返回边界值', () => {
    expect(clamp(7, 0, 0)).toBe(0)
  })
})

describe('rectFromPoints 框选矩形归一化', () => {
  it('右下方向拖动直接得到正宽高', () => {
    expect(rectFromPoints(10, 20, 40, 60)).toEqual({ x: 10, y: 20, w: 30, h: 40 })
  })

  it('左上方向拖动得到同样的归一化矩形', () => {
    expect(rectFromPoints(40, 60, 10, 20)).toEqual({ x: 10, y: 20, w: 30, h: 40 })
  })

  it('纯水平/垂直拖动得到零宽或零高', () => {
    expect(rectFromPoints(10, 20, 50, 20)).toEqual({ x: 10, y: 20, w: 40, h: 0 })
    expect(rectFromPoints(10, 20, 10, 80)).toEqual({ x: 10, y: 20, w: 0, h: 60 })
  })
})

describe('rectsIntersect 矩形相交（框选命中）', () => {
  const base = { x: 0, y: 0, w: 100, h: 100 }

  it('部分重叠 / 完全包含都算相交', () => {
    expect(rectsIntersect(base, { x: 50, y: 50, w: 100, h: 100 })).toBe(true)
    expect(rectsIntersect(base, { x: 10, y: 10, w: 20, h: 20 })).toBe(true)
    expect(rectsIntersect({ x: 10, y: 10, w: 20, h: 20 }, base)).toBe(true)
  })

  it('边贴边也算相交（框选边缘压到节点边缘）', () => {
    // 右边贴左边
    expect(rectsIntersect(base, { x: 100, y: 20, w: 40, h: 40 })).toBe(true)
    // 左边贴右边
    expect(rectsIntersect(base, { x: -40, y: 20, w: 40, h: 40 })).toBe(true)
    // 下边贴上边
    expect(rectsIntersect(base, { x: 20, y: 100, w: 40, h: 40 })).toBe(true)
  })

  it('角点相碰也算相交', () => {
    expect(rectsIntersect(base, { x: 100, y: 100, w: 20, h: 20 })).toBe(true)
    expect(rectsIntersect(base, { x: -20, y: -20, w: 20, h: 20 })).toBe(true)
    expect(rectsIntersect(base, { x: 100, y: -20, w: 20, h: 20 })).toBe(true)
  })

  it('水平/垂直分离或完全错开不算相交', () => {
    expect(rectsIntersect(base, { x: 101, y: 0, w: 20, h: 20 })).toBe(false)
    expect(rectsIntersect(base, { x: 0, y: 101, w: 20, h: 20 })).toBe(false)
    expect(rectsIntersect(base, { x: 200, y: 200, w: 20, h: 20 })).toBe(false)
    expect(rectsIntersect(base, { x: -50, y: -50, w: 10, h: 10 })).toBe(false)
  })

  it('退化矩形（点击/零宽高）不参与相交', () => {
    expect(rectsIntersect(base, { x: 0, y: 0, w: 0, h: 0 })).toBe(false)
    expect(rectsIntersect(base, { x: 0, y: 0, w: 0, h: 100 })).toBe(false)
    expect(rectsIntersect(base, { x: 0, y: 0, w: 100, h: 0 })).toBe(false)
  })

  it('非有限坐标视为不相交，避免 NaN 污染选择', () => {
    expect(rectsIntersect(base, { x: Number.NaN, y: 0, w: 20, h: 20 })).toBe(false)
  })
})

describe('moveNodesWithinBounds 批量移动边界', () => {
  const bounds = { width: 500, height: 400, grid: 8 }
  const pair = [
    node({ nodeId: 'a', x: 8, y: 8 }),
    node({ nodeId: 'b', x: 200, y: 8 }),
  ]

  it('整组按相同位移移动并吸附到网格', () => {
    const positions = moveNodesWithinBounds(pair, 16, 8, bounds)
    expect(positions).toEqual([
      { nodeId: 'a', x: 24, y: 16 },
      { nodeId: 'b', x: 216, y: 16 },
    ])
  })

  it('未吸附的坐标按网格吸附（8px）', () => {
    const nodes = [node({ nodeId: 'a', x: 10, y: 10 })]
    expect(moveNodesWithinBounds(nodes, 5, 5, bounds)).toEqual([{ nodeId: 'a', x: 16, y: 16 }])
  })

  it('snap=false 时只取整，用于 Alt 拖动与方向键 1px 微移', () => {
    const nodes = [node({ nodeId: 'a', x: 10, y: 10 })]
    expect(moveNodesWithinBounds(nodes, 3, 1.4, { ...bounds, snap: false })).toEqual([
      { nodeId: 'a', x: 13, y: 11 },
    ])
  })

  it('向左/向上越界时整组 clamp 到 0，保持相对间距', () => {
    const positions = moveNodesWithinBounds(pair, -1000, -1000, bounds)
    expect(positions[0]).toEqual({ nodeId: 'a', x: 0, y: 0 })
    expect(positions[1]).toEqual({ nodeId: 'b', x: 192, y: 0 })
  })

  it('向右越界时按整组包围盒 clamp，最右节点贴住画布右边界', () => {
    const positions = moveNodesWithinBounds(pair, 1000, 0, bounds)
    expect(positions).toEqual([
      { nodeId: 'a', x: 208, y: 8 },
      { nodeId: 'b', x: 400, y: 8 },
    ])
  })

  it('向下越界时贴住画布底边界（吸附后仍不越界）', () => {
    const positions = moveNodesWithinBounds(pair, 0, 1000, bounds)
    for (const position of positions) {
      expect(position.y).toBe(400 - 76)
    }
  })

  it('节点比画布还大时坐标夹到 0，不出现负坐标', () => {
    const nodes = [node({ nodeId: 'wide', x: 8, y: 8, w: 200, h: 120 })]
    expect(moveNodesWithinBounds(nodes, 100, 100, { width: 50, height: 40, grid: 8 })).toEqual([
      { nodeId: 'wide', x: 0, y: 0 },
    ])
  })

  it('位移为 0 时返回原坐标（调用方据此判断是否需要 emit）', () => {
    expect(moveNodesWithinBounds(pair, 0, 0, bounds)).toEqual([
      { nodeId: 'a', x: 8, y: 8 },
      { nodeId: 'b', x: 200, y: 8 },
    ])
  })

  it('空列表返回空数组，非法节点被忽略', () => {
    expect(moveNodesWithinBounds([], 8, 8, bounds)).toEqual([])
    const invalid = [
      node({ nodeId: 'bad', x: Number.NaN }),
      node({ nodeId: 'ok', x: 8, y: 8 }),
    ]
    expect(moveNodesWithinBounds(invalid, 8, 0, bounds)).toEqual([{ nodeId: 'ok', x: 16, y: 8 }])
  })

  it('grid 非法时回退 8px，非法 dx/dy 按 0 处理', () => {
    const nodes = [node({ nodeId: 'a', x: 5, y: 5 })]
    expect(moveNodesWithinBounds(nodes, 0, 0, { width: 500, height: 400, grid: 0 })).toEqual([
      { nodeId: 'a', x: 8, y: 8 },
    ])
    expect(moveNodesWithinBounds(nodes, Number.NaN, Number.NaN, bounds)).toEqual([
      { nodeId: 'a', x: 8, y: 8 },
    ])
  })
})
