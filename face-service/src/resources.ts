import { cpus } from 'node:os'

export interface ProcessResources {
  cpuPercent: number
  rssBytes: number
}

export interface ResourceSamplePoint {
  at: number
  self: ProcessResources
  engine: ProcessResources | null
}

export interface FaceResourceSummary {
  cpuPercent: number
  cpuMaxPercent: number
  rssBytes: number
  rssMaxBytes: number
  engine: {
    cpuPercent: number
    cpuMaxPercent: number
    rssBytes: number
    rssMaxBytes: number
  } | null
  totalCpuPercent: number
  totalCpuMaxPercent: number
  totalMemBytes: number
  /** 窗口内每秒样本数 */
  samples: number
  windowSec: number
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

// 本进程 CPU%：两次 process.cpuUsage() 差值 / 期间墙钟时间，按全部核数折算成容量百分比
let lastSample: { user: number, system: number, at: number } | null = null

export function currentProcessResources(): ProcessResources {
  const usage = process.cpuUsage()
  const now = Date.now()
  let cpuPercent = 0
  if (lastSample && now > lastSample.at) {
    const cpuMs = (usage.user - lastSample.user + (usage.system - lastSample.system)) / 1000
    cpuPercent = (cpuMs / (now - lastSample.at)) * 100 / Math.max(1, cpus().length)
  }
  lastSample = { user: usage.user, system: usage.system, at: now }
  return { cpuPercent: round2(cpuPercent), rssBytes: process.memoryUsage().rss }
}

/** 直查引擎 /healthz 的 resources（无缓存；由每秒采样器调用，相邻两次即 1 秒窗口） */
async function fetchEngineResources(engineUrl: string): Promise<ProcessResources | null> {
  try {
    const response = await fetch(`${engineUrl}/healthz`, { signal: AbortSignal.timeout(1_200) })
    const body: any = await response.json().catch(() => null)
    const raw = body?.resources
    if (raw && typeof raw.cpuPercent === 'number' && typeof raw.rssBytes === 'number') {
      return { cpuPercent: raw.cpuPercent, rssBytes: raw.rssBytes }
    }
  } catch {
    return null
  }
  return null
}

/** 兼容旧接口：单次读取引擎资源 */
export async function getEngineResources(engineUrl: string): Promise<ProcessResources | null> {
  return fetchEngineResources(engineUrl)
}

// --- 每秒采样环：ring 保存最近约 120 秒样本，/health 返回最近 30 秒窗口的平均 + 峰值 ---

const ring: ResourceSamplePoint[] = []
const RING_MAX = 120
let samplerTimer: ReturnType<typeof setInterval> | null = null
let samplerUrl = ''

async function tickSampler(engineUrl: string): Promise<void> {
  const self = currentProcessResources()
  const engine = await fetchEngineResources(engineUrl)
  ring.push({ at: Date.now(), self, engine })
  if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX)
}

export function startResourceSampler(engineUrl: string): void {
  samplerUrl = engineUrl
  if (samplerTimer) return
  samplerTimer = setInterval(() => {
    void tickSampler(samplerUrl).catch(() => {})
  }, 1_000)
  samplerTimer.unref?.()
  void tickSampler(samplerUrl).catch(() => {})
}

/** 纯函数：把最近 windowSec 秒的每秒样本汇总为平均 + 峰值（可单测） */
export function summarizeResourceSamples(
  samples: ResourceSamplePoint[],
  windowSec = 30,
  now = Date.now(),
): FaceResourceSummary | null {
  const recent = samples.filter(s => now - s.at <= windowSec * 1000)
  if (!recent.length) return null

  const selfAvg = round2(recent.reduce((sum, s) => sum + s.self.cpuPercent, 0) / recent.length)
  const selfMax = round2(Math.max(...recent.map(s => s.self.cpuPercent)))
  const selfRssMax = Math.max(...recent.map(s => s.self.rssBytes))
  const last = recent[recent.length - 1]!

  const enginePoints = recent.filter(s => s.engine)
  let engineSummary: FaceResourceSummary['engine'] = null
  let engineAvg = 0
  if (enginePoints.length) {
    engineAvg = round2(enginePoints.reduce((sum, s) => sum + s.engine!.cpuPercent, 0) / enginePoints.length)
    engineSummary = {
      cpuPercent: engineAvg,
      cpuMaxPercent: round2(Math.max(...enginePoints.map(s => s.engine!.cpuPercent))),
      rssBytes: enginePoints[enginePoints.length - 1]!.engine!.rssBytes,
      rssMaxBytes: Math.max(...enginePoints.map(s => s.engine!.rssBytes)),
    }
  }

  let totalMax = selfMax
  for (const s of recent) {
    const total = s.self.cpuPercent + (s.engine?.cpuPercent ?? 0)
    if (total > totalMax) totalMax = total
  }

  return {
    cpuPercent: selfAvg,
    cpuMaxPercent: selfMax,
    rssBytes: last.self.rssBytes,
    rssMaxBytes: selfRssMax,
    engine: engineSummary,
    totalCpuPercent: round2(selfAvg + engineAvg),
    totalCpuMaxPercent: round2(totalMax),
    totalMemBytes: last.self.rssBytes + (last.engine?.rssBytes ?? engineSummary?.rssBytes ?? 0),
    samples: recent.length,
    windowSec,
  }
}

/** /health 用：确保采样器已启动，返回最近 30 秒窗口汇总（不足 2 个样本时先采集一次） */
export async function getFaceResources(engineUrl: string): Promise<FaceResourceSummary> {
  startResourceSampler(engineUrl)
  if (ring.length < 2) {
    await tickSampler(engineUrl).catch(() => {})
  }
  const summary = summarizeResourceSamples(ring, 30)
  if (summary) return summary
  const self = currentProcessResources()
  return {
    cpuPercent: self.cpuPercent,
    cpuMaxPercent: self.cpuPercent,
    rssBytes: self.rssBytes,
    rssMaxBytes: self.rssBytes,
    engine: null,
    totalCpuPercent: self.cpuPercent,
    totalCpuMaxPercent: self.cpuPercent,
    totalMemBytes: self.rssBytes,
    samples: ring.length,
    windowSec: 30,
  }
}
