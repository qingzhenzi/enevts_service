const TRANSIENT_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE',
  '57P01', '57P03',   // 数据库正在关闭 / 正在启动
  '08000', '08003', '08006', // 连接异常
  '53300',            // 连接数过多
])

function isTransient(err: any) {
  const e = err?.cause ?? err
  return TRANSIENT_CODES.has(e?.code)
    || /Connection terminated|timeout exceeded when trying to connect/i.test(e?.message ?? '')
}

export async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let lastErr: unknown
  for (let i = 0; i < tries; i++) {
    try {
      return await fn()
    } catch (err) {
      lastErr = err
      if (!isTransient(err) || i === tries - 1) break
      await new Promise((r) => setTimeout(r, 200 * 2 ** i + Math.random() * 100)) // 指数退避加抖动
    }
  }
  throw lastErr
}