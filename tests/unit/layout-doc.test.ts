import { describe, expect, it } from 'vitest'
import {
  LAYOUT_DOC_LIMITS,
  collectLayoutDeviceIds,
  createEmptyLayoutDoc,
  validateLayoutDoc,
  type LayoutDeviceInfo,
} from '../../server/utils/layout'

/** 一个通过校验的最小节点；用 overrides 改单个字段做边界用例 */
function node(overrides: Record<string, unknown> = {}) {
  return {
    id: 'node-1',
    kind: 'terminal',
    x: 0,
    y: 0,
    w: 160,
    h: 96,
    ...overrides,
  }
}

/** 一个通过校验的空 doc；用 overrides 改顶层字段 */
function doc(overrides: Record<string, unknown> = {}) {
  return {
    nodes: [],
    viewport: { x: 0, y: 0, zoom: 1 },
    grid: 8,
    ...overrides,
  }
}

function errorsOf(raw: unknown, options?: Parameters<typeof validateLayoutDoc>[1]) {
  return validateLayoutDoc(raw, options).errors
}

describe('validateLayoutDoc 空 doc 与结构', () => {
  it('createEmptyLayoutDoc 返回约定默认值并通过校验', () => {
    const empty = createEmptyLayoutDoc()
    expect(empty).toEqual({
      nodes: [],
      viewport: { x: 0, y: 0, zoom: 1 },
      grid: 8,
    })

    const result = validateLayoutDoc(empty)
    expect(result.errors).toEqual([])
    expect(result.doc).toEqual(empty)
  })

  it('手写的空 doc 也能通过', () => {
    const result = validateLayoutDoc(doc())
    expect(result.errors).toEqual([])
    expect(result.doc).toMatchObject({ nodes: [], grid: 8 })
  })

  it('doc 不是对象直接拒绝', () => {
    for (const value of [null, undefined, 42, 'doc', [], true]) {
      expect(errorsOf(value)).toContain('doc 必须是 JSON 对象')
    }
  })

  it('缺少 nodes / viewport / grid 时一次汇总所有问题', () => {
    const errors = errorsOf({})
    expect(errors).toContain('doc.nodes 必须是数组')
    expect(errors).toContain('doc.viewport 必须是对象')
    expect(errors.some(message => message.includes('doc.grid'))).toBe(true)
  })

  it('保留可选 background，并在 url 非字符串时报错', () => {
    const valid = validateLayoutDoc(doc({
      background: { url: 'https://example.com/floor.png', opacity: 0.4 },
    }))
    expect(valid.errors).toEqual([])
    expect(valid.doc?.background).toEqual({ url: 'https://example.com/floor.png', opacity: 0.4 })

    const invalid = validateLayoutDoc(doc({ background: { url: 123 } }))
    expect(invalid.errors).toContain('doc.background.url 必须是字符串')
  })
})

describe('validateLayoutDoc 节点唯一性', () => {
  it('同一 doc 内节点 id 必须唯一（trim 后比较）', () => {
    const result = validateLayoutDoc(doc({
      nodes: [node({ id: 'dup' }), node({ id: ' dup ' })],
    }))
    expect(result.doc).toBeNull()
    expect(result.errors.some(message => message.includes('nodes[1].id 与 nodes[0] 重复'))).toBe(true)
  })

  it('同一 layout 内 deviceId 不能重复', () => {
    const result = validateLayoutDoc(doc({
      nodes: [
        node({ id: 'a', deviceId: 7 }),
        node({ id: 'b', deviceId: 7 }),
      ],
    }))
    expect(result.doc).toBeNull()
    expect(result.errors.some(message => (
      message.includes('nodes[1].deviceId 与 nodes[0] 重复') && message.includes('设备 #7')
    ))).toBe(true)
  })

  it('deviceId 可空，但非正整数会被拒绝', () => {
    expect(validateLayoutDoc(doc({ nodes: [node()] })).errors).toEqual([])
    expect(validateLayoutDoc(doc({ nodes: [node({ deviceId: null })] })).errors).toEqual([])

    for (const deviceId of [0, -1, 1.5, '5', 'abc']) {
      const errors = errorsOf(doc({ nodes: [node({ deviceId })] }))
      expect(errors).toContain('nodes[0].deviceId 必须是正整数')
    }
  })
})

describe('validateLayoutDoc 设备存在性（发布）', () => {
  const devices = new Map<number, LayoutDeviceInfo>([
    [1, { id: 1, name: '3F 门禁终端', status: 'active' }],
    [2, { id: 2, name: '3F 走廊灯', status: 'disabled' }],
  ])

  it('不传 devices 时只做结构校验，不判断设备是否存在', () => {
    const result = validateLayoutDoc(doc({ nodes: [node({ deviceId: 999 })] }))
    expect(result.errors).toEqual([])
    expect(result.doc?.nodes[0]?.deviceId).toBe(999)
  })

  it('发布校验：不存在 / 已停用都进 errors，active 正常通过', () => {
    const result = validateLayoutDoc(doc({
      nodes: [
        node({ id: 'a', deviceId: 1 }),
        node({ id: 'b', deviceId: 2 }),
        node({ id: 'c', deviceId: 3 }),
      ],
    }), { devices })

    expect(result.doc).toBeNull()
    expect(result.errors).toContain('nodes[1]：设备「3F 走廊灯」已停用')
    expect(result.errors).toContain('nodes[2]：设备 #3 不存在')
    expect(result.errors.some(message => message.includes('nodes[0]'))).toBe(false)
  })

  it('发布校验把设备问题与坐标/重复问题一起汇总', () => {
    const result = validateLayoutDoc(doc({
      nodes: [
        node({ id: 'a', deviceId: 1 }),
        node({ id: 'b', deviceId: 2, x: -200_000 }),
        node({ id: 'c', deviceId: 99 }),
      ],
    }), { devices })

    expect(result.doc).toBeNull()
    expect(result.errors).toContain('nodes[1]：设备「3F 走廊灯」已停用')
    expect(result.errors).toContain('nodes[1].x 必须在 -100000 到 100000 之间')
    expect(result.errors).toContain('nodes[2]：设备 #99 不存在')
  })

  it('collectLayoutDeviceIds 去重并忽略非法 deviceId', () => {
    const ids = collectLayoutDeviceIds({
      nodes: [
        node({ deviceId: 3 }),
        node({ deviceId: 3 }),
        node({ deviceId: '4' }),
        node(),
        'not-an-object',
      ],
    })
    expect(ids).toEqual([3])
  })
})

describe('validateLayoutDoc 坐标 / 尺寸边界', () => {
  it('x/y 允许 -100000 到 100000（含边界）', () => {
    const min = validateLayoutDoc(doc({
      nodes: [node({ x: LAYOUT_DOC_LIMITS.minCoord, y: LAYOUT_DOC_LIMITS.minCoord })],
    }))
    const max = validateLayoutDoc(doc({
      nodes: [node({ x: LAYOUT_DOC_LIMITS.maxCoord, y: LAYOUT_DOC_LIMITS.maxCoord })],
    }))
    expect(min.errors).toEqual([])
    expect(max.errors).toEqual([])
  })

  it('x/y 越界或非有限数字都拒绝', () => {
    expect(errorsOf(doc({ nodes: [node({ x: -100_001 })] }))).toContain(
      'nodes[0].x 必须在 -100000 到 100000 之间',
    )
    expect(errorsOf(doc({ nodes: [node({ y: 100_001 })] }))).toContain(
      'nodes[0].y 必须在 -100000 到 100000 之间',
    )
    expect(errorsOf(doc({ nodes: [node({ x: Number.NaN })] }))).toContain(
      'nodes[0].x 必须是有限数字',
    )
    expect(errorsOf(doc({ nodes: [node({ y: Number.POSITIVE_INFINITY })] }))).toContain(
      'nodes[0].y 必须是有限数字',
    )
  })

  it('w/h 允许 32 到 2000（含边界）', () => {
    const result = validateLayoutDoc(doc({
      nodes: [node({ w: 32, h: 2000 })],
    }))
    expect(result.errors).toEqual([])
    expect(result.doc?.nodes[0]).toMatchObject({ w: 32, h: 2000 })
  })

  it('w/h 越界都拒绝', () => {
    expect(errorsOf(doc({ nodes: [node({ w: 31 })] }))).toContain(
      'nodes[0].w 必须在 32 到 2000 之间',
    )
    expect(errorsOf(doc({ nodes: [node({ h: 2001 })] }))).toContain(
      'nodes[0].h 必须在 32 到 2000 之间',
    )
  })
})

describe('validateLayoutDoc viewport / grid 边界', () => {
  it('zoom 允许 0.25 到 2（含边界）', () => {
    expect(validateLayoutDoc(doc({ viewport: { x: 0, y: 0, zoom: 0.25 } })).errors).toEqual([])
    expect(validateLayoutDoc(doc({ viewport: { x: 0, y: 0, zoom: 2 } })).errors).toEqual([])
  })

  it('zoom 越界拒绝', () => {
    expect(errorsOf(doc({ viewport: { x: 0, y: 0, zoom: 0.249 } }))).toContain(
      'doc.viewport.zoom 必须在 0.25 到 2 之间',
    )
    expect(errorsOf(doc({ viewport: { x: 0, y: 0, zoom: 2.001 } }))).toContain(
      'doc.viewport.zoom 必须在 0.25 到 2 之间',
    )
  })

  it('grid 允许 4 到 64 的整数（含边界）', () => {
    expect(validateLayoutDoc(doc({ grid: 4 })).errors).toEqual([])
    expect(validateLayoutDoc(doc({ grid: 64 })).errors).toEqual([])
  })

  it('grid 越界或非整数拒绝', () => {
    for (const grid of [3, 65, 8.5, '8']) {
      expect(errorsOf(doc({ grid }))).toContain('doc.grid 必须是 4 到 64 的整数')
    }
  })
})

describe('validateLayoutDoc 长度与数量边界', () => {
  it('node.id / label 允许 64 字符，超过拒绝', () => {
    const id64 = 'a'.repeat(LAYOUT_DOC_LIMITS.maxNodeId)
    const label64 = '名'.repeat(LAYOUT_DOC_LIMITS.maxLabel)
    expect(validateLayoutDoc(doc({ nodes: [node({ id: id64, label: label64 })] })).errors).toEqual([])

    const errors = errorsOf(doc({
      nodes: [node({ id: 'a'.repeat(65), label: '名'.repeat(65) })],
    }))
    expect(errors).toContain('nodes[0].id 不能超过 64 个字符')
    expect(errors).toContain('nodes[0].label 不能超过 64 个字符')
  })

  it('空 id / 空 kind 拒绝', () => {
    const errors = errorsOf(doc({ nodes: [node({ id: '  ', kind: ' ' })] }))
    expect(errors).toContain('nodes[0].id 不能为空')
    expect(errors).toContain('nodes[0].kind 不能为空')
  })

  it('background.url 允许 2048 字符，超过拒绝', () => {
    const url2048 = `https://example.com/${'a'.repeat(2048 - 'https://example.com/'.length)}`
    expect(url2048).toHaveLength(2048)
    expect(validateLayoutDoc(doc({ background: { url: url2048 } })).errors).toEqual([])
    expect(errorsOf(doc({ background: { url: `${url2048}a` } }))).toContain(
      'doc.background.url 不能超过 2048 个字符',
    )
  })

  it('节点最多 500 个，501 个拒绝', () => {
    const makeNodes = (count: number) => Array.from({ length: count }, (_, index) => (
      node({ id: `node-${index}` })
    ))

    expect(validateLayoutDoc(doc({ nodes: makeNodes(500) })).errors).toEqual([])
    expect(errorsOf(doc({ nodes: makeNodes(501) }))).toContain(
      'doc.nodes 最多 500 个节点（当前 501）',
    )
  })
})

describe('validateLayoutDoc errors 汇总', () => {
  it('一次返回全部问题，供画布 UI 逐条展示', () => {
    const result = validateLayoutDoc({
      nodes: [
        node({ id: 'dup', deviceId: 7 }),
        node({ id: 'dup', deviceId: 7 }),
        node({ id: 'bad', kind: '', x: -100_001, y: 100_001, w: 31, h: 2001 }),
      ],
      viewport: { x: 0, y: 0, zoom: 3 },
      grid: 100,
    })

    expect(result.doc).toBeNull()
    expect(result.errors.length).toBeGreaterThanOrEqual(9)

    const joined = result.errors.join('\n')
    for (const fragment of [
      'nodes[1].id 与 nodes[0] 重复',
      'nodes[1].deviceId 与 nodes[0] 重复',
      'nodes[2].kind 不能为空',
      'nodes[2].x 必须在 -100000 到 100000 之间',
      'nodes[2].y 必须在 -100000 到 100000 之间',
      'nodes[2].w 必须在 32 到 2000 之间',
      'nodes[2].h 必须在 32 到 2000 之间',
      'doc.viewport.zoom 必须在 0.25 到 2 之间',
      'doc.grid 必须是 4 到 64 的整数',
    ]) {
      expect(joined).toContain(fragment)
    }
  })

  it('有效 doc 返回的 errors 为空且 doc 不为 null', () => {
    const result = validateLayoutDoc(doc({
      nodes: [
        node({ id: 'a', deviceId: 1, x: 8, y: 8, w: 200, h: 120, label: '门禁终端' }),
        node({ id: 'b', kind: 'door', x: 400, y: 8, w: 96, h: 96, rotation: 90, z: 2 }),
      ],
      viewport: { x: -120, y: 40, zoom: 1.25 },
      grid: 8,
      background: { url: 'https://example.com/plan.png', opacity: 1 },
    }))

    expect(result.errors).toEqual([])
    expect(result.doc?.nodes).toHaveLength(2)
    expect(result.doc?.viewport).toEqual({ x: -120, y: 40, zoom: 1.25 })
  })
})
