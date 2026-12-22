import { desc, eq, gte, inArray } from 'drizzle-orm'
import { shanghaiDayKey, shanghaiDayStart, toIso } from '../../../utils/datetime'
import { getFaceServiceVerifyStats } from '../../../utils/face'
import { collectResourceSample, hostSnapshot, isTrafficExcludedPath } from '../../../utils/stats'

/**
 * 概览页「运行分析」聚合接口（管理员）。窗口：近 24 小时（逐小时桶）/ 近 7 天 / 近 30 天（逐日桶，东八区）。
 * 数据来源：
 * - 登录成功/失败：审计表 auth.login + auth.login.totp 的 success/failure 行
 * - 访问量：traffic_buckets 小时桶聚合（页面访问 = 非 API 文档请求，API 请求单列，错误 = 4xx+5xx）
 * - 资源占用：resource_samples 时序 + 本次实时采样；人脸侧经人脸服务 /health 索要自身与引擎占用
 * - 人脸验证：人脸服务 admin_stats 聚合（成功/失败/重复按设备与原因拆分），控制面映射设备名
 */

type RangeKey = '24h' | '7d' | '30d'
const LOGIN_ACTIONS = ['auth.login', 'auth.login.totp']

function shiftDayKey(dayKey: string, delta: number) {
  return new Date(new Date(`${dayKey}T00:00:00Z`).getTime() + delta * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

interface BucketMeta {
  start: Date
  label: string
  key: string
}

function buildBuckets(range: RangeKey, now: Date): BucketMeta[] {
  if (range === '24h') {
    const hourStart = new Date(now)
    hourStart.setUTCMinutes(0, 0, 0)
    return Array.from({ length: 24 }, (_, index) => {
      const start = new Date(hourStart.getTime() - (23 - index) * 3_600_000)
      const shanghaiHour = String((start.getUTCHours() + 8) % 24).padStart(2, '0')
      return { start, label: `${shanghaiHour}:00`, key: start.toISOString().slice(0, 13) }
    })
  }

  const days = range === '7d' ? 7 : 30
  const todayKey = shanghaiDayKey(now)
  return Array.from({ length: days }, (_, index) => {
    const dayKey = shiftDayKey(todayKey, -(days - 1 - index))
    return { start: shanghaiDayStart(dayKey), label: dayKey.slice(5), key: dayKey }
  })
}

function bucketKeyOf(range: RangeKey, date: Date): string {
  return range === '24h' ? date.toISOString().slice(0, 13) : shanghaiDayKey(date)
}

export default defineEventHandler(async (event) => {
  await requireAdmin(event)

  const query = getQuery(event)
  const rangeRaw = String(query.range ?? '24h')
  if (rangeRaw !== '24h' && rangeRaw !== '7d' && rangeRaw !== '30d') {
    throw createError({ statusCode: 400, message: 'range 无效，可选 24h / 7d / 30d' })
  }
  const range = rangeRaw as RangeKey

  const now = new Date()
  const buckets = buildBuckets(range, now)
  const from = buckets[0]!.start
  const bucketIndex = new Map(buckets.map((bucket, index) => [bucket.key, index]))

  // ---- 流量（访问量） ----
  const traffic = { pageViews: 0, apiRequests: 0, total: 0, errors: 0, bytesOut: 0 }
  const statusBreakdown: Record<string, number> = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }
  const trafficSeries = buckets.map(bucket => ({
    start: toIso(bucket.start),
    label: bucket.label,
    page: 0,
    api: 0,
    errors: 0,
    total: 0,
    bytesOut: 0,
  }))
  const topPathMap = new Map<string, { path: string, kind: string, count: number, errors: number }>()

  const trafficRows = await db
    .select()
    .from(tables.trafficBuckets)
    .where(gte(tables.trafficBuckets.bucketStart, from))
  for (const row of trafficRows) {
    // 概览页自刷新轮询的 4 个路径不计入流量（与 stats.recordTraffic 的排除清单一致，含历史桶）
    if (isTrafficExcludedPath(String(row.path))) continue
    const count = Number(row.count ?? 0)
    const bytesOut = Number(row.bytesOut ?? 0)
    const isError = row.statusClass === '4xx' || row.statusClass === '5xx'
    traffic.total += count
    traffic.bytesOut += bytesOut
    if (row.kind === 'api') traffic.apiRequests += count
    else traffic.pageViews += count
    if (isError) traffic.errors += count
    statusBreakdown[row.statusClass] = (statusBreakdown[row.statusClass] ?? 0) + count

    const index = bucketIndex.get(bucketKeyOf(range, new Date(row.bucketStart)))
    if (index !== undefined) {
      const point = trafficSeries[index]!
      if (row.kind === 'api') point.api += count
      else point.page += count
      if (isError) point.errors += count
      point.total += count
      point.bytesOut += bytesOut
    }

    const key = `${row.kind}\u0000${row.path}`
    const entry = topPathMap.get(key) ?? { path: String(row.path), kind: String(row.kind), count: 0, errors: 0 }
    entry.count += count
    if (isError) entry.errors += count
    topPathMap.set(key, entry)
  }
  const topPaths = [...topPathMap.values()].sort((a, b) => b.count - a.count).slice(0, 10)

  // ---- 登录成功 / 失败 ----
  const loginSeries = buckets.map(bucket => ({
    start: toIso(bucket.start),
    label: bucket.label,
    success: 0,
    failure: 0,
  }))
  let loginSuccess = 0
  let loginFailure = 0
  const loginRows = await db
    .select({ outcome: tables.auditEvents.outcome, createdAt: tables.auditEvents.createdAt })
    .from(tables.auditEvents)
    .where(inArray(tables.auditEvents.action, LOGIN_ACTIONS))
    .where(gte(tables.auditEvents.createdAt, from))
  for (const row of loginRows) {
    const index = bucketIndex.get(bucketKeyOf(range, new Date(row.createdAt)))
    if (row.outcome === 'success') {
      loginSuccess++
      if (index !== undefined) loginSeries[index]!.success++
    } else if (row.outcome === 'failure') {
      loginFailure++
      if (index !== undefined) loginSeries[index]!.failure++
    }
  }

  const failureRows = await db
    .select({
      createdAt: tables.auditEvents.createdAt,
      ip: tables.auditEvents.ip,
      actorEmail: tables.auditEvents.actorEmail,
      meta: tables.auditEvents.meta,
    })
    .from(tables.auditEvents)
    .where(inArray(tables.auditEvents.action, LOGIN_ACTIONS))
    .where(eq(tables.auditEvents.outcome, 'failure'))
    .orderBy(desc(tables.auditEvents.createdAt))
    .limit(10)
  const recentFailures = failureRows.map(row => ({
    at: toIso(new Date(row.createdAt)),
    ip: row.ip ?? null,
    login: typeof (row.meta as any)?.login === 'string' ? (row.meta as any).login : null,
    actorEmail: row.actorEmail ?? null,
  }))

  // ---- 资源时序 + 实时占用 ----
  const sampleRows = await db
    .select()
    .from(tables.resourceSamples)
    .where(gte(tables.resourceSamples.sampledAt, from))
    .orderBy(tables.resourceSamples.sampledAt)

  interface ResourcePoint {
    start: string | null
    label: string
    samples: number
    totalCpuPct: number
    totalMemBytes: number
    controlCpuPct: number
    faceCpuPct: number | null
    engineCpuPct: number | null
    controlMemBytes: number
    faceMemBytes: number | null
    engineMemBytes: number | null
    // 窗口峰值的桶内平均（每次 30 秒采样的峰值再平均）
    totalCpuMaxPct: number
    controlCpuMaxPct: number
    faceCpuMaxPct: number | null
    engineCpuMaxPct: number | null
  }
  const resourceSeries: ResourcePoint[] = buckets.map(bucket => ({
    start: toIso(bucket.start),
    label: bucket.label,
    samples: 0,
    totalCpuPct: 0,
    totalMemBytes: 0,
    controlCpuPct: 0,
    faceCpuPct: null,
    engineCpuPct: null,
    controlMemBytes: 0,
    faceMemBytes: null,
    engineMemBytes: null,
    totalCpuMaxPct: 0,
    controlCpuMaxPct: 0,
    faceCpuMaxPct: null,
    engineCpuMaxPct: null,
  }))
  const sums = buckets.map(() => ({
    totalCpu: 0,
    totalMem: 0,
    controlCpu: 0,
    faceCpu: 0,
    faceCpuN: 0,
    engineCpu: 0,
    engineCpuN: 0,
    controlMem: 0,
    faceMem: 0,
    faceMemN: 0,
    engineMem: 0,
    engineMemN: 0,
    totalCpuMax: 0,
    controlCpuMax: 0,
    faceCpuMax: 0,
    faceCpuMaxN: 0,
    engineCpuMax: 0,
    engineCpuMaxN: 0,
  }))
  for (const row of sampleRows) {
    const index = bucketIndex.get(bucketKeyOf(range, new Date(row.sampledAt)))
    if (index === undefined) continue
    const point = resourceSeries[index]!
    const sum = sums[index]!
    point.samples++
    sum.totalCpu += Number(row.totalCpuPct ?? 0)
    sum.totalMem += Number(row.totalMemBytes ?? 0)
    sum.controlCpu += Number(row.controlCpuPct ?? 0)
    sum.controlMem += Number(row.controlMemBytes ?? 0)
    sum.totalCpuMax += Number((row as any).totalCpuMaxPct ?? 0)
    sum.controlCpuMax += Number((row as any).controlCpuMaxPct ?? 0)
    if ((row as any).faceCpuMaxPct !== null && (row as any).faceCpuMaxPct !== undefined) {
      sum.faceCpuMax += Number((row as any).faceCpuMaxPct)
      sum.faceCpuMaxN++
    }
    if ((row as any).engineCpuMaxPct !== null && (row as any).engineCpuMaxPct !== undefined) {
      sum.engineCpuMax += Number((row as any).engineCpuMaxPct)
      sum.engineCpuMaxN++
    }
    if (row.faceCpuPct !== null && row.faceCpuPct !== undefined) {
      sum.faceCpu += Number(row.faceCpuPct)
      sum.faceCpuN++
    }
    if (row.engineCpuPct !== null && row.engineCpuPct !== undefined) {
      sum.engineCpu += Number(row.engineCpuPct)
      sum.engineCpuN++
    }
    if (row.faceMemBytes !== null && row.faceMemBytes !== undefined) {
      sum.faceMem += Number(row.faceMemBytes)
      sum.faceMemN++
    }
    if (row.engineMemBytes !== null && row.engineMemBytes !== undefined) {
      sum.engineMem += Number(row.engineMemBytes)
      sum.engineMemN++
    }
  }
  resourceSeries.forEach((point, index) => {
    const sum = sums[index]!
    if (!point.samples) return
    point.totalCpuPct = round2(sum.totalCpu / point.samples)
    point.totalMemBytes = Math.round(sum.totalMem / point.samples)
    point.controlCpuPct = round2(sum.controlCpu / point.samples)
    point.controlMemBytes = Math.round(sum.controlMem / point.samples)
    point.faceCpuPct = sum.faceCpuN ? round2(sum.faceCpu / sum.faceCpuN) : null
    point.engineCpuPct = sum.engineCpuN ? round2(sum.engineCpu / sum.engineCpuN) : null
    point.faceMemBytes = sum.faceMemN ? Math.round(sum.faceMem / sum.faceMemN) : null
    point.engineMemBytes = sum.engineMemN ? Math.round(sum.engineMem / sum.engineMemN) : null
    point.totalCpuMaxPct = round2(sum.totalCpuMax / point.samples)
    point.controlCpuMaxPct = round2(sum.controlCpuMax / point.samples)
    point.faceCpuMaxPct = sum.faceCpuMaxN ? round2(sum.faceCpuMax / sum.faceCpuMaxN) : null
    point.engineCpuMaxPct = sum.engineCpuMaxN ? round2(sum.engineCpuMax / sum.engineCpuMaxN) : null
  })

  // 只读当前窗口聚合，不消耗采样窗口（sampler 仍按 30 秒完整窗口落库）
  const currentSample = await collectResourceSample({ consumeWindow: false })
  const host = hostSnapshot()

  // ---- 人脸验证 / 识别 ----
  const sinceSec = Math.floor(from.getTime() / 1000)
  const faceStats = await getFaceServiceVerifyStats(sinceSec)
  const zeroAction = { success: 0, failure: 0, duplicates: 0, total: 0 }
  const verify = faceStats.actions.verify ?? zeroAction
  const identify = faceStats.actions.identify ?? zeroAction
  const combinedSuccess = verify.success + identify.success
  const combinedFailure = verify.failure + identify.failure

  const deviceRefs = [...new Set(faceStats.byDevice.map(row => row.deviceRef).filter(Boolean))] as string[]
  const deviceNameByRef = new Map<string, string>()
  if (deviceRefs.length) {
    const deviceRows = await db
      .select({ publicId: tables.devices.publicId, name: tables.devices.name })
      .from(tables.devices)
      .where(inArray(tables.devices.publicId, deviceRefs))
    for (const row of deviceRows) deviceNameByRef.set(String(row.publicId), String(row.name))
  }
  const faceDeviceMap = new Map<string, {
    deviceRef: string | null
    name: string
    verify: { success: number, failure: number, duplicates: number }
    identify: { success: number, failure: number, duplicates: number }
  }>()
  for (const row of faceStats.byDevice) {
    const key = row.deviceRef ?? ''
    const entry = faceDeviceMap.get(key) ?? {
      deviceRef: row.deviceRef,
      name: row.deviceRef ? (deviceNameByRef.get(row.deviceRef) ?? row.deviceRef) : '未知设备',
      verify: { success: 0, failure: 0, duplicates: 0 },
      identify: { success: 0, failure: 0, duplicates: 0 },
    }
    const target = row.action === 'identify' ? entry.identify : entry.verify
    target.success += Number(row.success ?? 0)
    target.failure += Number(row.failure ?? 0)
    target.duplicates += Number(row.duplicates ?? 0)
    faceDeviceMap.set(key, entry)
  }
  const faceByDevice = [...faceDeviceMap.values()].sort((a, b) => {
    const total = (row: typeof a) => row.verify.success + row.verify.failure + row.identify.success + row.identify.failure
    return total(b) - total(a)
  })

  return {
    generatedAt: toIso(now),
    range,
    bucket: range === '24h' ? 'hour' : 'day',
    from: toIso(from),
    to: toIso(now),
    login: {
      success: loginSuccess,
      failure: loginFailure,
      total: loginSuccess + loginFailure,
      successRate: loginSuccess + loginFailure ? round2((loginSuccess / (loginSuccess + loginFailure)) * 100) : null,
      series: loginSeries,
      recentFailures,
    },
    traffic: {
      ...traffic,
      errorRate: traffic.total ? round2((traffic.errors / traffic.total) * 100) : null,
      statusBreakdown,
      series: trafficSeries,
      topPaths,
    },
    resources: {
      current: {
        sampledAt: toIso(new Date(currentSample.at * 1000)),
        controlCpuPct: currentSample.controlCpuPct,
        controlMemBytes: currentSample.controlMemBytes,
        faceCpuPct: currentSample.faceCpuPct,
        faceMemBytes: currentSample.faceMemBytes,
        engineCpuPct: currentSample.engineCpuPct,
        engineMemBytes: currentSample.engineMemBytes,
        totalCpuPct: currentSample.totalCpuPct,
        totalMemBytes: currentSample.totalMemBytes,
        controlCpuMaxPct: currentSample.controlCpuMaxPct,
        controlMemMaxBytes: currentSample.controlMemMaxBytes,
        faceCpuMaxPct: currentSample.faceCpuMaxPct,
        faceMemMaxBytes: currentSample.faceMemMaxBytes,
        engineCpuMaxPct: currentSample.engineCpuMaxPct,
        engineMemMaxBytes: currentSample.engineMemMaxBytes,
        totalCpuMaxPct: currentSample.totalCpuMaxPct,
        controlSamples: currentSample.controlSamples,
        faceReachable: currentSample.faceReachable,
      },
      host,
      series: resourceSeries,
    },
    face: {
      reachable: faceStats.reachable,
      since: toIso(from),
      verify,
      identify,
      combined: {
        success: combinedSuccess,
        failure: combinedFailure,
        duplicates: verify.duplicates + identify.duplicates,
        total: verify.total + identify.total,
        successRate: combinedSuccess + combinedFailure ? round2((combinedSuccess / (combinedSuccess + combinedFailure)) * 100) : null,
      },
      byReason: faceStats.byReason,
      byDevice: faceByDevice,
    },
  }
})
