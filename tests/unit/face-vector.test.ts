import { describe, expect, it } from 'vitest'
import {
  cosineSimilarity,
  decideMatch,
  normalizeEmbedding,
  VectorError,
} from '../../face-service/src/vector'

describe('face vector math', () => {
  it('normalizes to unit length', () => {
    const vector = normalizeEmbedding([3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
    expect(Math.hypot(...vector)).toBeCloseTo(1, 10)
  })

  it('rejects zero vectors and invalid values', () => {
    expect(() => normalizeEmbedding(new Array(32).fill(0))).toThrow(VectorError)
    expect(() => normalizeEmbedding([1, Number.NaN])).toThrow(VectorError)
    expect(() => normalizeEmbedding('nope')).toThrow(VectorError)
  })

  it('computes cosine similarity', () => {
    const a = normalizeEmbedding([1, 0, ...new Array(30).fill(0)])
    const b = normalizeEmbedding([1, 0, ...new Array(30).fill(0)])
    const c = normalizeEmbedding([-1, 0, ...new Array(30).fill(0)])

    expect(cosineSimilarity(a, b)).toBeCloseTo(1)
    expect(cosineSimilarity(a, c)).toBeCloseTo(-1)
    expect(() => cosineSimilarity(a, [1, 2])).toThrow(VectorError)
  })

  it('applies the match threshold', () => {
    expect(decideMatch(0.6, 0.42)).toBe(true)
    expect(decideMatch(0.4, 0.42)).toBe(false)
    expect(decideMatch(Number.NaN, 0.42)).toBe(false)
  })
})
