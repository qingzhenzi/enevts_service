import fs from 'node:fs'
import os from 'node:os'
import { lt, sql } from 'drizzle-orm'
import { faceResources } from './face'

/**
 * 运行分析统计（概览页「运行分析」区块的数据来源）：
 * - 流量：每次请求按小时桶聚合（页面/API × 状态类），见 server/middleware/00.request-log.ts
 * - 资源：控制面进程每秒采样一次，sampler 每 30 秒聚合平均 + 峰值落库一行；
 *   人脸服务侧由 face-service 内部每秒采样（见 face-service/src/resources.ts），
 *   控制面每次采集时读取其最近 30 秒窗口汇总。历史序列在禁用资源采样时只有当前值。
 */

export type TrafficKind = 'page' | 'api'

export interface TrafficRecordInput {
  path: string
  kind: TrafficKind
  status: number
  bytesOut?: number
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** 路径段看起来像资源 ID（纯数字 / UUID / 长 hex / 带前缀的业务 ID）才归一化，控制桶的基数 */
function isIdSegment(segment: string): boolean {
  if (/^\d+$/.test(segment)) return true
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true
  if (/^[0-9a-f]{16,}$/i.test(segment)) return true
  // u_<hex> / dev_<id> / per_<id> 这类前缀业务 ID：含数字且带下划线前缀
  if (/^[a-z]{1,6}_[a-z0-9]+$/i.test(segment) && /\d/.test(segment)) return true
  return false
}

/** 归一化请求路径用于聚合：ID 段替换为 :id，避免每个对象 ID 都生成一行桶 */
export function normalizeTrafficPath(rawPath: string): string {
  const path = rawPath.split('?')[0] || '/'
  return path.split('/').map(segment => (segment && isIdSegment(segment) ? ':id' : segment)).join('/').slice(0, 200)
}

/**
 * 不计入流量统计的路径（归一化后精确匹配）：页面每 5 秒轮询的自身接口
 * （概览页 4 个接口 + 考勤表轮询接口），计入会让「API 请求 / 热门路径」几乎全是自刷新请求。
 * 请求日志（中间件 log）不受影响。
 */
export const TRAFFIC_EXCLUDED_PATHS = new Set([
  '/api/admin/devices',
  '/api/admin/events',
  '/api/admin/events/insights',
  '/api/admin/overview/analytics',
  '/api/admin/events/attendance-sheet',
])

export function isTrafficExcludedPath(rawPath: string): boolean {
  return TRAFFIC_EXCLUDED_PATHS.has(normalizeTrafficPath(rawPath))
}

function trafficStatusClass(status: number): string {
  if (status >= 500) return '5xx'
  if (status >= 400) return '4xx'
  return '2xx'
}

/**
 * 记一次请求流量到当前小时桶：traffic_buckets 每行是
 * (bucket_start, path, kind, status_class) 唯一键下的一次聚合，热门路径直接由这些行汇总。
 * 由请求日志中间件在响应关闭时 fire-and-forget 调用。
 */
/** 流量计数永不抛出：中间件是 fire-and-forget 调用，DB 锁/故障时只丢弃本次计数 */
export async function recordTraffic(input: TrafficRecordInput): Promise<void> {
  try {
    await recordTrafficInner(input)
  } catch {}
}

async function recordTrafficInner(input: TrafficRecordInput): Promise<void> {
  const now = new Date()
  const bucketStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), now.getUTCHours()))
  const path = normalizeTrafficPath(input.path)
  if (TRAFFIC_EXCLUDED_PATHS.has(path)) return
  const statusClass = trafficStatusClass(input.status)
  const bytesOut = Math.max(0, Math.floor(input.bytesOut ?? 0))

  await db
    .insert(tables.trafficBuckets)
    .values({ bucketStart, path, kind: input.kind, statusClass, count: 1, bytesOut })
    .onConflictDoUpdate({
      target: [tables.trafficBuckets.bucketStart, tables.trafficBuckets.path, tables.trafficBuckets.kind, tables.trafficBuckets.statusClass],
      set: {
        count: sql`${tables.trafficBuckets.count} + 1`,
        bytesOut: sql`${tables.trafficBuckets.bytesOut} + ${bytesOut}`,
        updatedAt: new Date(),
      },
    })
}

export interface RequestLogInput {
  method: string
  path: string
  status: number
  durationMs?: number
  bytesOut?: number
  ip?: string | null
  userId?: number | null
  userName?: string | null
  userEmail?: string | null
}

/**
 * 记一条逐条请求（路径分析页来源）。与 traffic_buckets 不同，这里不排除概览轮询路径、
 * 也不做路径过滤——页面按「所有请求路径 × 用户/IP」呈现，过滤在查询侧做。
 * 永不抛出：中间件 fire-and-forget 调用，失败只丢弃本次记录。
 */
export async function recordRequestLog(input: RequestLogInput): Promise<void> {
  try {
    const path = normalizeTrafficPath(input.path)
    await db.insert(tables.requestLogs).values({
      method: (input.method || 'GET').toUpperCase().slice(0, 16),
      path,
      kind: path.startsWith('/api/') ? 'api' : 'page',
      status: Math.floor(input.status || 0),
      durationMs: round2(Math.max(0, input.durationMs ?? 0)),
      bytesOut: Math.max(0, Math.floor(input.bytesOut ?? 0)),
      ip: input.ip?.slice(0, 64) || null,
      userId: input.userId ?? null,
      userName: input.userName?.slice(0, 128) || null,
      userEmail: input.userEmail?.slice(0, 256) || null,
    })
  } catch {}
}

// --- 系统资源采样 ---

export interface ResourceSample {
  at: number
  controlCpuPct: number
  controlMemBytes: number
  faceCpuPct: number | null
  faceMemBytes: number | null
  engineCpuPct: number | null
  engineMemBytes: number | null
  totalCpuPct: number
  totalMemBytes: number
  controlCpuMaxPct: number
  controlMemMaxBytes: number
  faceCpuMaxPct: number | null
  faceMemMaxBytes: number | null
  engineCpuMaxPct: number | null
  engineMemMaxBytes: number | null
  totalCpuMaxPct: number
  /** 本次聚合覆盖的每秒样本数（控制面） */
  controlSamples: number
  faceReachable: boolean
}

interface ControlWindowState {
  count: number
  cpuSum: number
  cpuMax: number
  memMax: number
  memLast: number
}

function freshControlWindow(): ControlWindowState {
  return { count: 0, cpuSum: 0, cpuMax: 0, memMax: 0, memLast: 0 }
}

const controlCpuCount = Math.max(1, os.cpus().length)
let controlWindow: ControlWindowState = freshControlWindow()
let lastControlCpuSample: { at: number, usage: ReturnType<typeof process.cpuUsage> } | null = null

/**
 * 每秒采样一次控制面进程 CPU/内存，累积进当前 30 秒窗口。
 * CPU% 用相邻两次采样的 cpuUsage 差值计算（1 秒窗口）。由 sampler 插件的 1 秒定时器调用；
 * 单元测试/首次采集时也可直接调用。
 */
export function sampleControlPerSecond(): void {
  const now = Date.now()
  const usage = process.cpuUsage()
  let cpuPct = 0
  if (lastControlCpuSample && now > lastControlCpuSample.at) {
    const elapsedMs = now - lastControlCpuSample.at
    const usedUs = (usage.user - lastControlCpuSample.usage.user) + (usage.system - lastControlCpuSample.usage.system)
    // 与人脸服务侧同一口径：按全部逻辑核折算成容量百分比，避免多线程超过 100%
    cpuPct = Math.max(0, (usedUs / 1000 / elapsedMs) * 100) / controlCpuCount
  }
  lastControlCpuSample = { at: now, usage }
  const mem = process.memoryUsage().rss
  controlWindow.count++
  controlWindow.cpuSum += cpuPct
  controlWindow.cpuMax = Math.max(controlWindow.cpuMax, cpuPct)
  controlWindow.memMax = Math.max(controlWindow.memMax, mem)
  controlWindow.memLast = mem
}

function controlWindowSnapshot(consume: boolean) {
  if (!controlWindow.count) {
    sampleControlPerSecond()
  }
  const w = controlWindow
  const snapshot = {
    cpuAvg: round2(w.cpuSum / Math.max(1, w.count)),
    cpuMax: round2(w.cpuMax),
    memMax: w.memMax,
    memLast: w.memLast || process.memoryUsage().rss,
    samples: w.count,
  }
  if (consume) {
    controlWindow = freshControlWindow()
  }
  return snapshot
}

/**
 * 采集一帧系统资源并落库：控制面取当前窗口的平均/峰值，人脸/引擎取 face-service /health
 * 返回的最近 30 秒窗口汇总。opts.consumeWindow=false 时不清空控制面窗口（概览接口读取当前值时用）。
 */
export async function collectResourceSample(opts?: { consumeWindow?: boolean }): Promise<ResourceSample> {
  const consume = opts?.consumeWindow !== false
  const control = controlWindowSnapshot(consume)

  let faceRes: Awaited<ReturnType<typeof faceResources>> = null
  try {
    faceRes = await faceResources()
  } catch {
    faceRes = null
  }
  const engine = faceRes?.engine ?? null
  const faceCpu = faceRes?.cpuPercent ?? null
  const faceCpuMax = faceRes?.cpuMaxPercent ?? null
  const engineCpu = engine?.cpuPercent ?? null
  const engineCpuMax = engine?.cpuMaxPercent ?? null
  const totalCpu = round2(control.cpuAvg + (faceCpu ?? 0) + (engineCpu ?? 0))
  const faceTotalMax = typeof faceRes?.totalCpuMaxPercent === 'number'
    ? faceRes.totalCpuMaxPercent
    : (faceCpuMax ?? 0) + (engineCpuMax ?? 0)
  const totalCpuMax = round2(control.cpuMax + (faceRes ? faceTotalMax : 0))
  const totalMem = control.memLast + (faceRes?.rssBytes ?? 0) + (engine?.rssBytes ?? 0)

  const sample: ResourceSample = {
    at: Math.floor(Date.now() / 1000),
    controlCpuPct: control.cpuAvg,
    controlMemBytes: control.memLast,
    faceCpuPct: faceCpu,
    faceMemBytes: faceRes?.rssBytes ?? null,
    engineCpuPct: engineCpu,
    engineMemBytes: engine?.rssBytes ?? null,
    totalCpuPct: totalCpu,
    totalMemBytes: totalMem,
    controlCpuMaxPct: control.cpuMax,
    controlMemMaxBytes: control.memMax,
    faceCpuMaxPct: faceCpuMax,
    faceMemMaxBytes: faceRes?.rssMaxBytes ?? faceRes?.rssBytes ?? null,
    engineCpuMaxPct: engineCpuMax,
    engineMemMaxBytes: engine?.rssMaxBytes ?? engine?.rssBytes ?? null,
    totalCpuMaxPct: totalCpuMax,
    controlSamples: control.samples,
    faceReachable: Boolean(faceRes),
  }

  try {
    await db.insert(tables.resourceSamples).values({
      sampledAt: new Date(sample.at * 1000),
      controlCpuPct: sample.controlCpuPct,
      controlMemBytes: sample.controlMemBytes,
      faceCpuPct: sample.faceCpuPct,
      faceMemBytes: sample.faceMemBytes,
      engineCpuPct: sample.engineCpuPct,
      engineMemBytes: sample.engineMemBytes,
      totalCpuPct: sample.totalCpuPct,
      totalMemBytes: sample.totalMemBytes,
      controlCpuMaxPct: sample.controlCpuMaxPct,
      controlMemMaxBytes: sample.controlMemMaxBytes,
      faceCpuMaxPct: sample.faceCpuMaxPct,
      faceMemMaxBytes: sample.faceMemMaxBytes,
      engineCpuMaxPct: sample.engineCpuMaxPct,
      engineMemMaxBytes: sample.engineMemMaxBytes,
      totalCpuMaxPct: sample.totalCpuMaxPct,
    })
  } catch (err) {
    // 落库失败不影响当前值返回（窗口已按 consume 策略处理）
    console.error('[stats] resource sample insert failed', err)
  }

  return sample
}

/** 定期清理过期统计行（流量小时桶、资源采样各保留 90 天），由 sampler 插件每日调用一次 */
export async function pruneStats(retentionDays = 90): Promise<void> {
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000)
  try {
    await db.delete(tables.trafficBuckets).where(lt(tables.trafficBuckets.bucketStart, cutoff))
  } catch {}
  try {
    await db.delete(tables.resourceSamples).where(lt(tables.resourceSamples.sampledAt, cutoff))
  } catch {}
  try {
    await db.delete(tables.requestLogs).where(lt(tables.requestLogs.createdAt, cutoff))
  } catch {}
}

/** 宿主信息（操作系统/核数/内存/磁盘/负载），概览页展示用 */
export function hostSnapshot() {
  let diskPct: number | null = null
  try {
    const st = fs.statfsSync('/')
    diskPct = st.blocks > 0 ? round2((1 - st.bfree / st.blocks) * 100) : null
  } catch {}
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuCount: os.cpus().length,
    totalMemBytes: os.totalmem(),
    freeMemBytes: os.freemem(),
    loadavg: os.loadavg().map(v => round2(v)),
    uptimeSec: Math.floor(os.uptime()),
    diskPct,
  }
}
