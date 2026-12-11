export class VectorError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'VectorError'
    this.code = code
  }
}

/** 只接受有限数值，维度限定在合理范围，避免引擎返回脏数据打爆存储 */
export function normalizeEmbedding(value: unknown): number[] {
  if (!Array.isArray(value)) {
    throw new VectorError('bad_embedding', '人脸引擎没有返回向量')
  }
  if (value.length < 32 || value.length > 4096) {
    throw new VectorError('bad_embedding', `向量维度 ${value.length} 超出范围`)
  }

  const vector: number[] = new Array(value.length)
  let normSq = 0

  for (let i = 0; i < value.length; i++) {
    const item = value[i]
    if (typeof item !== 'number' || !Number.isFinite(item)) {
      throw new VectorError('bad_embedding', '向量包含非有限数值')
    }
    vector[i] = item
    normSq += item * item
  }

  const norm = Math.sqrt(normSq)
  if (!Number.isFinite(norm) || norm < 1e-12) {
    throw new VectorError('bad_embedding', '向量范数为 0')
  }

  for (let i = 0; i < vector.length; i++) {
    vector[i] = vector[i]! / norm
  }
  return vector
}

/** 两边都已 L2 归一化，余弦相似度就是点积 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) {
    throw new VectorError('dimension_mismatch', '向量维度不一致，无法比对')
  }

  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!

  // 浮点误差可能略微超出 [-1, 1]
  return Math.max(-1, Math.min(1, dot))
}

export function decideMatch(score: number, threshold: number) {
  return Number.isFinite(score) && score >= threshold
}
