<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '概览 · Enevts Admin' })

const requestFetch = useRequestFetch()

const { data: devicesData, error: devicesError, refresh: refreshDevices } = await useAsyncData(
  'admin-overview-devices',
  () => requestFetch<any>('/api/admin/devices', { query: { limit: 1 } }),
)
const { data: insights, error: insightsError, refresh: refreshInsights } = await useAsyncData(
  'admin-overview-insights',
  () => requestFetch<any>('/api/admin/events/insights'),
)
const { data: recentData, error: recentError, refresh: refreshRecent } = await useAsyncData(
  'admin-overview-recent',
  () => requestFetch<any>('/api/admin/events', { query: { limit: 8 } }),
)

// 更新失败时保留上一次成功的数据与「更新于」时间，不清空成零值。
const lastGoodDevices = ref<any>(null)
const lastGoodInsights = ref<any>(null)
const lastGoodRecent = ref<any>(null)
const lastGoodAnalytics = ref<any>(null)

const summary = computed(() => (devicesData.value ?? lastGoodDevices.value)?.summary ?? { total: 0, online: 0, offline: 0, disabled: 0 })
const today = computed(() => (insights.value ?? lastGoodInsights.value)?.today ?? { date: '', events: 0, uniquePersons: 0, inside: 0, left: 0 })
const month = computed(() => (insights.value ?? lastGoodInsights.value)?.month ?? { uniquePersons: 0, activeDays: 0 })
const recent = computed(() => (recentData.value ?? lastGoodRecent.value)?.items ?? [])

const directionLabel: Record<string, string> = { in: '进入', out: '离开' }

const deviceStates = computed(() => [
  { key: 'online', label: '在线', count: summary.value.online, cls: 'status-ok' },
  { key: 'offline', label: '离线', count: summary.value.offline, cls: 'status-off' },
  { key: 'disabled', label: '禁用', count: summary.value.disabled, cls: 'status-danger' },
])

const loadError = computed(() => devicesError.value || insightsError.value || recentError.value)

// ---- 运行分析（登录 / 访问量 / 系统资源 / 人脸验证），窗口可切换 24h / 7d / 30d ----
type AnalyticsRange = '24h' | '7d' | '30d'
const range = ref<AnalyticsRange>('24h')
const { data: analytics, error: analyticsError, refresh: refreshAnalytics } = await useAsyncData(
  'admin-overview-analytics',
  () => requestFetch<any>('/api/admin/overview/analytics', { query: { range: range.value } }),
  { watch: [range] },
)

// ---- 全页周期自动刷新：每 5 秒更新一次；更新中显示滚动进度条且「更新于」时间冻结，
// 直到拿到结果（或单次更新超过 10 秒按失败处理并弹窗提示）。页面隐藏时不轮询，
// 重新可见时立即补刷一次。失败不清空已有数据，点「稍后」后 60 秒内不再重复弹窗。
const AUTO_REFRESH_INTERVAL_MS = 5_000
const AUTO_REFRESH_TIMEOUT_MS = 10_000
const refreshDialogSuppressMs = 60_000
const refreshing = ref(false)
const refreshDialogVisible = ref(false)
const countdown = ref(AUTO_REFRESH_INTERVAL_MS / 1000)
const refreshCycle = ref(0)
const justUpdated = ref(false)
let autoRefreshTimer: ReturnType<typeof setInterval> | undefined
let justUpdatedTimer: ReturnType<typeof setTimeout> | undefined
let refreshInFlight = false
let suppressRefreshDialogUntil = 0

async function refreshOverviewOnce(): Promise<boolean> {
  if (refreshInFlight) return false
  refreshInFlight = true
  refreshing.value = true
  countdown.value = AUTO_REFRESH_INTERVAL_MS / 1000
  refreshCycle.value += 1
  const startedAt = Date.now()
  try {
    await Promise.race([
      Promise.allSettled([refreshDevices(), refreshInsights(), refreshRecent(), refreshAnalytics()]),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('refresh_timeout')), AUTO_REFRESH_TIMEOUT_MS)
      }),
    ])
    if (devicesError.value || insightsError.value || recentError.value || analyticsError.value) {
      throw new Error('refresh_failed')
    }
    refreshDialogVisible.value = false
    justUpdated.value = true
    if (justUpdatedTimer) clearTimeout(justUpdatedTimer)
    justUpdatedTimer = setTimeout(() => { justUpdated.value = false }, 900)
    return true
  }
  catch {
    if (Date.now() >= suppressRefreshDialogUntil) {
      refreshDialogVisible.value = true
    }
    return false
  }
  finally {
    // 更新动画至少展示约 1.2 秒，避免本机快速返回时进度条一闪而过看不见。
    const remainMs = 1200 - (Date.now() - startedAt)
    if (remainMs > 0) await new Promise(resolve => setTimeout(resolve, remainMs))
    refreshInFlight = false
    refreshing.value = false
  }
}

let refreshRetryClosing = false

function retryRefreshNow() {
  refreshRetryClosing = true
  refreshDialogVisible.value = false
  void refreshOverviewOnce()
}

function onRefreshDialogClose() {
  // 点「立即刷新」触发的关闭不是「稍后」：不进入 60 秒静默期，该次失败可再次弹窗。
  if (refreshRetryClosing) {
    refreshRetryClosing = false
    return
  }
  dismissRefreshDialog()
}

function dismissRefreshDialog() {
  refreshDialogVisible.value = false
  suppressRefreshDialogUntil = Date.now() + refreshDialogSuppressMs
}

function handleVisibilityChange() {
  if (!document.hidden) void refreshOverviewOnce()
}

// 每秒走一个倒计时格；归零即触发刷新（实际周期约 5 秒），标题旁能直接看到秒数递减。
function onCountdownTick() {
  if (document.hidden || refreshInFlight) return
  if (countdown.value > 0) countdown.value -= 1
  if (countdown.value <= 0) void refreshOverviewOnce()
}

onMounted(() => {
  autoRefreshTimer = setInterval(onCountdownTick, 1000)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})
onBeforeUnmount(() => {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer)
  if (justUpdatedTimer) clearTimeout(justUpdatedTimer)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})

watch(devicesData, value => { if (value) lastGoodDevices.value = value }, { immediate: true })
watch(insights, value => { if (value) lastGoodInsights.value = value }, { immediate: true })
watch(recentData, value => { if (value) lastGoodRecent.value = value }, { immediate: true })
watch(analytics, value => { if (value) lastGoodAnalytics.value = value }, { immediate: true })

const analyticsView = computed(() => analytics.value ?? lastGoodAnalytics.value)
const loginStats = computed(() => analyticsView.value?.login ?? { success: 0, failure: 0, total: 0, successRate: null, series: [], recentFailures: [] })
const trafficStats = computed(() => analyticsView.value?.traffic ?? { pageViews: 0, apiRequests: 0, total: 0, errors: 0, errorRate: null, bytesOut: 0, series: [], topPaths: [] })
const resourceStats = computed(() => analyticsView.value?.resources ?? null)
const faceStats = computed(() => analyticsView.value?.face ?? null)
const faceCombined = computed(() => faceStats.value?.combined ?? { success: 0, failure: 0, duplicates: 0, total: 0, successRate: null })

function fmtNum(value: unknown): string {
  const num = Number(value ?? 0)
  return Number.isFinite(num) ? num.toLocaleString('zh-CN') : '0'
}

function fmtBytes(value: unknown): string {
  let bytes = Number(value ?? 0)
  if (!Number.isFinite(bytes) || bytes < 0) bytes = 0
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return `${unit === 0 ? Math.round(bytes) : bytes.toFixed(2)} ${units[unit]}`
}

function fmtPct(value: unknown, digits = 1): string {
  const num = Number(value)
  return Number.isFinite(num) ? `${num.toFixed(digits)}%` : '—'
}

function fmtDuration(sec: unknown): string {
  const total = Math.max(0, Math.floor(Number(sec ?? 0)))
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  if (days) return `${days} 天 ${hours} 小时`
  if (hours) return `${hours} 小时 ${minutes} 分`
  return `${minutes} 分`
}

const FACE_REASON_LABELS: Record<string, string> = {
  no_match: '分数不匹配',
  liveness_failed: '活体检测失败',
  no_template: '未录入人脸',
  subject_not_enrolled: '未录入人脸',
  receipt_replayed: '回执重复提交',
  ticket_reused: '票据重复使用',
  quality_failed: '画面质量不达标',
  no_face: '未检测到人脸',
  engine_no_face: '未检测到人脸',
  bad_image: '图片无效',
  invalid_image: '图片无效',
  missing_image: '未上传图片',
  missing_images: '未上传图片',
  insufficient_frames: '帧数不足',
  inconsistent_frames: '多帧结果不一致',
  multi_frame_not_allowed: '不允许多帧',
  duplicate_frames: '重复帧',
  too_many_frames: '帧数过多',
  engine_timeout: '引擎超时',
  analyze_timeout: '引擎超时',
  engine_unreachable: '引擎不可达',
  engine_unavailable: '引擎不可用',
  engine_error: '引擎错误',
  engine_auth_failed: '引擎鉴权失败',
  engine_not_configured: '引擎未配置',
  engine_bad_response: '引擎响应异常',
  engine_bad_embedding: '引擎响应异常',
  payload_too_large: '请求过大',
  body_too_large: '请求过大',
  image_too_large: '图片过大',
  overloaded: '引擎过载',
  engine_model_mismatch: '模型不匹配',
  identify_group_disabled: '分组未开放 1:N',
  group_too_large: '分组模板超限',
  l2_identify_disabled: 'L2 设备禁用 1:N',
  identify_disabled: '1:N 未启用',
  rate_limited: '请求限流',
  internal_error: '内部错误',
}
function faceReasonLabel(code: string): string {
  return FACE_REASON_LABELS[code] ?? code
}

// --- 图表（柱状堆叠，窗口内最大值归一；悬停看明细） ---
function barHeight(value: number, max: number): string {
  if (!max || !value) return '0%'
  return `${Math.max(2, (value / max) * 100)}%`
}
const trafficMax = computed(() => Math.max(1, ...(trafficStats.value.series ?? []).map((point: any) => Number(point.total ?? 0))))
const loginMax = computed(() => Math.max(1, ...(loginStats.value.series ?? []).map((point: any) => Number(point.success ?? 0) + Number(point.failure ?? 0))))
const resourceMax = computed(() => Math.max(1, ...(resourceStats.value?.series ?? []).map((point: any) => Number(point.totalCpuPct ?? 0))))

function pointTitle(point: any): string {
  return `${point.label}：页面 ${fmtNum(point.page)} · API ${fmtNum(point.api)} · 错误 ${fmtNum(point.errors)}`
}
function loginPointTitle(point: any): string {
  return `${point.label}：成功 ${fmtNum(point.success)} · 失败 ${fmtNum(point.failure)}`
}
function resourcePointTitle(point: any): string {
  const parts = [`${point.label}：总 CPU ${fmtPct(point.totalCpuPct)}`]
  if (point.totalCpuMaxPct) parts.push(`峰值 ${fmtPct(point.totalCpuMaxPct)}`)
  parts.push(`控制面 ${fmtPct(point.controlCpuPct)}${point.controlCpuMaxPct ? `（峰 ${fmtPct(point.controlCpuMaxPct)}）` : ''}`)
  if (point.faceCpuPct !== null && point.faceCpuPct !== undefined) parts.push(`人脸服务 ${fmtPct(point.faceCpuPct)}${point.faceCpuMaxPct ? `（峰 ${fmtPct(point.faceCpuMaxPct)}）` : ''}`)
  if (point.engineCpuPct !== null && point.engineCpuPct !== undefined) parts.push(`引擎 ${fmtPct(point.engineCpuPct)}${point.engineCpuMaxPct ? `（峰 ${fmtPct(point.engineCpuMaxPct)}）` : ''}`)
  parts.push(`总内存 ${fmtBytes(point.totalMemBytes)}`)
  return parts.join(' · ')
}
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>概览</h1>
        <p class="muted">今日 {{ today.date }}</p>
      </div>
    </div>

    <p v-if="loadError" class="error">概览数据加载失败，请刷新重试。</p>

    <div class="kpi-grid" :class="{ 'just-updated': justUpdated }">
      <NuxtLink class="kpi kpi-ok" to="/admin/devices">
        <div class="kpi-label">设备在线</div>
        <div class="kpi-value">{{ summary.online }}<small>/ {{ summary.total }}</small></div>
        <div class="kpi-sub">离线 {{ summary.offline }} · 禁用 {{ summary.disabled }}</div>
      </NuxtLink>
      <NuxtLink class="kpi kpi-accent" to="/admin/events">
        <div class="kpi-label">今日打卡</div>
        <div class="kpi-value">{{ today.events }}<small>次</small></div>
        <div class="kpi-sub">今日已离场 {{ today.left }} 人</div>
      </NuxtLink>
      <NuxtLink class="kpi" to="/admin/attendance">
        <div class="kpi-label">今日在场</div>
        <div class="kpi-value">{{ today.inside }}<small>人</small></div>
        <div class="kpi-sub">今日到访 {{ today.uniquePersons }} 人</div>
      </NuxtLink>
      <NuxtLink class="kpi kpi-warn" to="/admin/attendance">
        <div class="kpi-label">本月到访</div>
        <div class="kpi-value">{{ month.uniquePersons }}<small>人</small></div>
        <div class="kpi-sub">有记录 {{ month.activeDays }} 天</div>
      </NuxtLink>
    </div>

    <!-- 运行分析：登录 / 访问量 / 系统资源 / 人脸验证 -->
    <section class="card analytics-section" :class="{ 'just-updated': justUpdated }">
      <div class="card-head">
        <div>
          <h2>运行分析</h2>
          <p class="muted analytics-range-label">
            近 {{ range === '24h' ? '24 小时' : range === '7d' ? '7 天' : '30 天' }} · 登录、访问量、资源占用与人脸验证
            <span v-if="analyticsView?.generatedAt"> · 更新于 {{ formatDateTime(analyticsView.generatedAt) }}</span>
            <span v-if="refreshing" class="refreshing-hint">· 更新中…</span>
          </p>
        </div>
        <div class="seg" role="group" aria-label="统计窗口">
          <button type="button" :class="{ active: range === '24h' }" @click="range = '24h'">近 24 小时</button>
          <button type="button" :class="{ active: range === '7d' }" @click="range = '7d'">近 7 天</button>
          <button type="button" :class="{ active: range === '30d' }" @click="range = '30d'">近 30 天</button>
        </div>
      </div>
      <p v-if="analyticsError && !refreshing" class="error">运行分析数据加载失败，统计数字可能为空。</p>

      <div class="kpi-grid analytics-kpis">
        <NuxtLink class="kpi kpi-ok" :to="{ path: '/admin/audit', query: { action: 'auth.login,auth.login.totp', outcome: 'success' } }">
          <div class="kpi-label">登录成功</div>
          <div class="kpi-value">{{ fmtNum(loginStats.success) }}<small>次</small></div>
          <div class="kpi-sub">成功率 {{ loginStats.successRate === null || loginStats.successRate === undefined ? '—' : fmtPct(loginStats.successRate) }} · 共 {{ fmtNum(loginStats.total) }} 次尝试</div>
        </NuxtLink>
        <NuxtLink class="kpi kpi-danger" :to="{ path: '/admin/audit', query: { action: 'auth.login,auth.login.totp', outcome: 'failure' } }">
          <div class="kpi-label">登录失败</div>
          <div class="kpi-value">{{ fmtNum(loginStats.failure) }}<small>次</small></div>
          <div class="kpi-sub">含密码错误、验证码与锁定拦截</div>
        </NuxtLink>
        <div class="kpi kpi-accent">
          <div class="kpi-label">访问量（页面访问）</div>
          <div class="kpi-value">{{ fmtNum(trafficStats.pageViews) }}</div>
          <div class="kpi-sub">页面文档请求 · 响应字节 {{ fmtBytes(trafficStats.bytesOut) }}</div>
        </div>
        <div class="kpi">
          <div class="kpi-label">API 请求</div>
          <div class="kpi-value">{{ fmtNum(trafficStats.apiRequests) }}</div>
          <div class="kpi-sub">窗口内总请求 {{ fmtNum(trafficStats.total) }} 次</div>
        </div>
        <div class="kpi kpi-warn" :class="{ 'kpi-danger': trafficStats.errors > 0 }">
          <div class="kpi-label">错误请求</div>
          <div class="kpi-value">{{ fmtNum(trafficStats.errors) }}</div>
          <div class="kpi-sub">4xx/5xx · 错误率 {{ trafficStats.errorRate === null || trafficStats.errorRate === undefined ? '—' : fmtPct(trafficStats.errorRate, 2) }}</div>
        </div>
        <div class="kpi kpi-ok" v-if="faceStats">
          <div class="kpi-label">人脸验证成功</div>
          <div class="kpi-value">{{ fmtNum(faceCombined.success) }}<small>次</small></div>
          <div class="kpi-sub">成功率 {{ faceCombined.successRate === null || faceCombined.successRate === undefined ? '—' : fmtPct(faceCombined.successRate) }} · 重复提交 {{ fmtNum(faceCombined.duplicates) }} 次</div>
        </div>
        <div class="kpi kpi-danger" v-if="faceStats">
          <div class="kpi-label">人脸验证失败</div>
          <div class="kpi-value">{{ fmtNum(faceCombined.failure) }}<small>次</small></div>
          <div class="kpi-sub">1:1 验证 {{ fmtNum(faceStats.verify?.failure) }} · 1:N 识别 {{ fmtNum(faceStats.identify?.failure) }}</div>
        </div>
        <div class="kpi kpi-accent" v-if="resourceStats">
          <div class="kpi-label">资源总占用（CPU）</div>
          <div class="kpi-value">{{ fmtPct(resourceStats.current.totalCpuPct) }}</div>
          <div class="kpi-sub">总内存 {{ fmtBytes(resourceStats.current.totalMemBytes) }} · 峰值 {{ fmtPct(resourceStats.current.totalCpuMaxPct) }} · 控制面 + 人脸 + 引擎</div>
        </div>
      </div>
      <p v-if="trafficStats.total === 0" class="muted analytics-note">访问量统计自本次升级部署后开始记录；升级前的流量没有历史样本，该窗口内可能为 0。</p>

      <div class="analytics-charts">
        <div class="chart-card">
          <div class="chart-head">
            <h3>请求量趋势</h3>
            <span class="chart-legend"><i class="sw sw-page" />页面 <i class="sw sw-api" />API <i class="sw sw-error" />错误</span>
          </div>
          <div class="bar-chart" aria-hidden="true">
            <div v-for="(point, index) in trafficStats.series" :key="index" class="bar-col" :title="pointTitle(point)">
              <div class="bar-stack">
                <div class="bar-seg seg-error" :style="{ height: barHeight(point.errors, trafficMax) }" />
                <div class="bar-seg seg-api" :style="{ height: barHeight(point.api, trafficMax) }" />
                <div class="bar-seg seg-page" :style="{ height: barHeight(point.page, trafficMax) }" />
              </div>
              <span v-if="index % (range === '24h' ? 4 : 5) === 0 || index === trafficStats.series.length - 1" class="bar-label">{{ point.label }}</span>
            </div>
          </div>
        </div>

        <div class="chart-card">
          <div class="chart-head">
            <h3>登录趋势</h3>
            <span class="chart-legend"><i class="sw sw-ok" />成功 <i class="sw sw-fail" />失败</span>
          </div>
          <div class="bar-chart" aria-hidden="true">
            <div v-for="(point, index) in loginStats.series" :key="index" class="bar-col" :title="loginPointTitle(point)">
              <div class="bar-stack">
                <div class="bar-seg seg-fail" :style="{ height: barHeight(point.failure, loginMax) }" />
                <div class="bar-seg seg-ok" :style="{ height: barHeight(point.success, loginMax) }" />
              </div>
              <span v-if="index % (range === '24h' ? 4 : 5) === 0 || index === loginStats.series.length - 1" class="bar-label">{{ point.label }}</span>
            </div>
          </div>
        </div>

        <div class="chart-card">
          <div class="chart-head">
            <h3>资源占用趋势（总 CPU）</h3>
            <span class="chart-legend"><i class="sw sw-control" />控制面 <i class="sw sw-face" />人脸服务 <i class="sw sw-engine" />引擎</span>
          </div>
          <div class="bar-chart" aria-hidden="true">
            <div v-for="(point, index) in resourceStats?.series ?? []" :key="index" class="bar-col" :title="resourcePointTitle(point)">
              <div class="bar-stack">
                <div class="bar-seg seg-engine" :style="{ height: barHeight(point.engineCpuPct ?? 0, resourceMax) }" />
                <div class="bar-seg seg-face" :style="{ height: barHeight(point.faceCpuPct ?? 0, resourceMax) }" />
                <div class="bar-seg seg-control" :style="{ height: barHeight(point.controlCpuPct, resourceMax) }" />
              </div>
              <span v-if="index % (range === '24h' ? 4 : 5) === 0 || index === (resourceStats?.series?.length ?? 0) - 1" class="bar-label">{{ point.label }}</span>
            </div>
          </div>
          <p v-if="!(resourceStats?.series ?? []).some((point: any) => point.samples > 0)" class="muted chart-empty">暂无采样样本（每 30 秒一条，部署后陆续生成；当前值见右侧明细）</p>
        </div>
      </div>

      <div class="overview-grid analytics-detail-grid">
        <div class="analytics-col">
          <section class="mini-card">
            <div class="card-head mini-head">
              <h3>热门路径</h3>
              <NuxtLink class="btn btn-sm" to="/admin/traffic">路径分析</NuxtLink>
            </div>
            <div class="table-wrap">
              <table class="table table-sm">
                <thead><tr><th>路径</th><th>类型</th><th>请求</th><th>错误</th></tr></thead>
                <tbody>
                  <tr v-for="row in trafficStats.topPaths" :key="`${row.kind}-${row.path}`">
                    <td class="mono analytics-path">{{ row.path }}</td>
                    <td>{{ row.kind === 'api' ? 'API' : '页面' }}</td>
                    <td>{{ fmtNum(row.count) }}</td>
                    <td>{{ fmtNum(row.errors) }}</td>
                  </tr>
                  <tr v-if="!trafficStats.topPaths?.length"><td colspan="4" class="muted">窗口内暂无请求样本</td></tr>
                </tbody>
              </table>
            </div>
          </section>

          <section class="mini-card">
            <div class="card-head mini-head">
              <h3>人脸验证（按设备）</h3>
              <span class="muted">成功 / 失败 / 重复</span>
            </div>
            <p v-if="faceStats && !faceStats.reachable" class="error">人脸服务不可达，验证统计暂缺；服务恢复后将自动补齐。</p>
            <div class="table-wrap">
              <table class="table table-sm">
                <thead><tr><th>设备</th><th>1:1 验证</th><th>1:N 识别</th></tr></thead>
                <tbody>
                  <tr v-for="row in faceStats?.byDevice ?? []" :key="row.deviceRef ?? 'unknown'">
                    <td>{{ row.name }}<span class="muted mono analytics-device-ref"> {{ row.deviceRef ?? '' }}</span></td>
                    <td>{{ fmtNum(row.verify.success) }} / {{ fmtNum(row.verify.failure) }} / {{ fmtNum(row.verify.duplicates) }}</td>
                    <td>{{ fmtNum(row.identify.success) }} / {{ fmtNum(row.identify.failure) }} / {{ fmtNum(row.identify.duplicates) }}</td>
                  </tr>
                  <tr v-if="faceStats?.reachable && !faceStats.byDevice?.length"><td colspan="3" class="muted">窗口内暂无人脸验证记录</td></tr>
                </tbody>
              </table>
            </div>
            <div v-if="faceStats?.byReason?.length" class="analytics-reasons">
              <h4>失败原因分布</h4>
              <ul class="state-list">
                <li v-for="row in faceStats.byReason.slice(0, 8)" :key="`${row.action}-${row.reason}`">
                  <span>{{ row.action === 'identify' ? '1:N' : '1:1' }} · {{ faceReasonLabel(row.reason) }}<span class="muted mono"> （{{ row.reason }}）</span></span>
                  <strong>{{ fmtNum(row.count) }}</strong>
                </li>
              </ul>
            </div>
          </section>
        </div>

        <div class="analytics-col">
          <section class="mini-card" v-if="resourceStats">
            <div class="card-head mini-head">
              <h3>系统资源</h3>
              <span class="muted">采样于 {{ formatDateTime(resourceStats.current.sampledAt) }}</span>
            </div>
            <ul class="state-list resource-list">
              <li><span>控制面 CPU / 内存</span><strong>{{ fmtPct(resourceStats.current.controlCpuPct) }}（峰 {{ fmtPct(resourceStats.current.controlCpuMaxPct) }}）· {{ fmtBytes(resourceStats.current.controlMemBytes) }}</strong></li>
              <li><span>人脸服务 CPU / 内存</span><strong>{{ resourceStats.current.faceReachable ? `${fmtPct(resourceStats.current.faceCpuPct)}（峰 ${fmtPct(resourceStats.current.faceCpuMaxPct)}）· ${fmtBytes(resourceStats.current.faceMemBytes)}` : '不可达' }}</strong></li>
              <li><span>人脸引擎 CPU / 内存</span><strong>{{ resourceStats.current.engineCpuPct === null || resourceStats.current.engineCpuPct === undefined ? '—' : `${fmtPct(resourceStats.current.engineCpuPct)}（峰 ${fmtPct(resourceStats.current.engineCpuMaxPct)}）· ${fmtBytes(resourceStats.current.engineMemBytes)}` }}</strong></li>
              <li class="resource-total"><span>总计（CPU / 内存）</span><strong>{{ fmtPct(resourceStats.current.totalCpuPct) }}（峰 {{ fmtPct(resourceStats.current.totalCpuMaxPct) }}）· {{ fmtBytes(resourceStats.current.totalMemBytes) }}</strong></li>
              <li><span>主机内存</span><strong>{{ fmtBytes(resourceStats.host.totalMemBytes - resourceStats.host.freeMemBytes) }} / {{ fmtBytes(resourceStats.host.totalMemBytes) }}</strong></li>
              <li><span>磁盘使用率</span><strong>{{ fmtPct(resourceStats.host.diskPct ?? resourceStats.current.diskPct) }}</strong></li>
              <li><span>系统负载（1/5/15 分钟）</span><strong>{{ (resourceStats.host.loadavg ?? []).map((value: number) => Number(value).toFixed(2)).join(' / ') }}</strong></li>
              <li><span>主机运行时长</span><strong>{{ fmtDuration(resourceStats.host.uptimeSec) }}</strong></li>
            </ul>
          </section>

          <section class="mini-card">
            <div class="card-head mini-head">
              <h3>最近登录失败</h3>
              <NuxtLink class="btn btn-sm" :to="{ path: '/admin/audit', query: { action: 'auth.login,auth.login.totp', outcome: 'failure' } }">审计日志</NuxtLink>
            </div>
            <ul class="state-list login-failures">
              <li v-for="(row, index) in loginStats.recentFailures" :key="index">
                <span>
                  <span class="mono">{{ formatDateTime(row.at) }}</span>
                  <span class="muted"> · {{ row.login ?? row.actorEmail ?? '未知账号' }} · {{ row.ip ?? '—' }}</span>
                </span>
                <strong>失败</strong>
              </li>
              <li v-if="!loginStats.recentFailures?.length"><span class="muted">暂无登录失败记录</span></li>
            </ul>
          </section>
        </div>
      </div>
    </section>

    <div class="overview-grid">
      <section class="card" :class="{ 'just-updated': justUpdated }">
        <div class="card-head">
          <div>
            <h2>最近打卡</h2>
          </div>
          <NuxtLink class="btn btn-sm" to="/admin/events">打卡看板</NuxtLink>
        </div>
        <div class="table-wrap">
          <table class="table table-sm">
            <thead>
              <tr>
                <th>时间</th>
                <th>人员</th>
                <th>设备</th>
                <th>方向</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in recent" :key="item.id">
                <td class="mono">{{ formatDateTime(item.occurredAt) }}</td>
                <td>{{ item.person?.name ?? '—' }}</td>
                <td>{{ item.device?.name ?? '—' }}</td>
                <td>{{ item.direction ? directionLabel[item.direction] ?? item.direction : '—' }}</td>
              </tr>
              <tr v-if="!recent.length">
                <td colspan="4" class="muted">暂无打卡记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card" :class="{ 'just-updated': justUpdated }">
        <div class="card-head">
          <div>
            <h2>设备状态</h2>
          </div>
          <NuxtLink class="btn btn-sm" to="/admin/devices">全部设备</NuxtLink>
        </div>
        <ul class="state-list">
          <li v-for="state in deviceStates" :key="state.key">
            <span class="status" :class="state.cls">{{ state.label }}</span>
            <strong>{{ state.count }}</strong>
          </li>
        </ul>
      </section>
    </div>
  </div>

  <el-dialog
    v-model="refreshDialogVisible"
    title="服务连接可能中断"
    width="420px"
    :close-on-click-modal="false"
    @close="onRefreshDialogClose"
  >
    <p class="refresh-dialog-text">
      本页数据更新超时或失败，当前显示的仍是上一次成功更新的结果。
      后端服务可能暂时无法连接，是否立即刷新重试？
    </p>
    <template #footer>
      <el-button @click="dismissRefreshDialog">稍后</el-button>
      <el-button type="primary" @click="retryRefreshNow">立即刷新</el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
.overview-grid {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  gap: 10px;
  align-items: start;
}

.state-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.state-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}

.state-list li:last-child {
  border-bottom: 0;
}

@media (max-width: 1100px) {
  .overview-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* 运行分析 */
.kpi-danger::after { background: var(--danger); }

.analytics-section {
  margin-bottom: 10px;
}

.analytics-range-label {
  margin-top: 2px;
}

.analytics-kpis {
  margin-bottom: 4px;
}

.analytics-note {
  margin: 6px 0 0;
}

.analytics-charts {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
  margin-top: 10px;
}

.chart-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px 8px;
  min-width: 0;
}

.chart-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.chart-head h3 {
  margin: 0;
  font-size: 13px;
}

.chart-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
}

.chart-legend .sw {
  width: 9px;
  height: 9px;
  border-radius: 2px;
  display: inline-block;
  margin-left: 6px;
}

.sw-page { background: #2f6fed; }
.sw-api { background: #57a8ff; }
.sw-error { background: #e5484d; }
.sw-ok { background: #1f9d63; }
.sw-fail { background: #e5484d; }
.sw-control { background: #2f6fed; }
.sw-face { background: #8b5cf6; }
.sw-engine { background: #f5a623; }

.bar-chart {
  display: flex;
  align-items: flex-end;
  gap: 2px;
  height: 118px;
}

.bar-col {
  flex: 1 1 0;
  min-width: 0;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
}

.bar-stack {
  display: flex;
  flex-direction: column-reverse;
  justify-content: flex-start;
  height: 96px;
  gap: 1px;
}

.bar-seg {
  width: 100%;
  min-height: 0;
  border-radius: 2px;
}

.seg-page { background: #2f6fed; }
.seg-api { background: #57a8ff; }
.seg-error { background: #e5484d; }
.seg-ok { background: #1f9d63; }
.seg-fail { background: #e5484d; }
.seg-control { background: #2f6fed; }
.seg-face { background: #8b5cf6; }
.seg-engine { background: #f5a623; }

.bar-label {
  margin-top: 4px;
  font-size: 10px;
  color: var(--muted);
  text-align: center;
  white-space: nowrap;
  overflow: hidden;
}

.chart-empty {
  margin: 4px 0 0;
  font-size: 12px;
}

.analytics-detail-grid {
  margin-top: 10px;
}

.analytics-col {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}

.mini-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  min-width: 0;
}

.mini-head {
  margin-bottom: 6px;
}

.mini-head h3 {
  margin: 0;
  font-size: 13px;
}

.analytics-path {
  max-width: 340px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.analytics-device-ref {
  font-size: 11px;
}

.analytics-reasons {
  margin-top: 10px;
}

.analytics-reasons h4 {
  margin: 0 0 4px;
  font-size: 12px;
}

.resource-list .resource-total {
  border-top: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  font-weight: 600;
}

.login-failures strong {
  color: var(--danger, #e5484d);
  font-weight: 600;
}

.refreshing-hint {
  color: var(--el-color-primary, #2f6fed);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.refresh-progress--standalone {
  margin-top: 2px;
}

.refresh-progress {
  position: relative;
  height: 3px;
  margin-bottom: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: var(--el-color-primary-light-8, #dbeafe);
}

.refresh-progress span {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 0;
  border-radius: 999px;
  background: var(--el-color-primary, #2f6fed);
  animation: refresh-progress-fill 5s linear forwards;
}

.refresh-progress.is-refreshing span {
  left: -40%;
  width: 40%;
  animation: refresh-progress-slide 1.1s ease-in-out infinite;
}

@keyframes refresh-progress-fill {
  from { width: 0; }
  to { width: 100%; }
}

@keyframes refresh-progress-slide {
  0% { left: -40%; }
  100% { left: 100%; }
}

.analytics-section.just-updated .kpi,
.kpi-grid.just-updated .kpi {
  animation: kpi-flash 0.9s ease;
}

.overview-grid .card.just-updated {
  animation: kpi-flash 0.9s ease;
}

@keyframes kpi-flash {
  0% { box-shadow: 0 0 0 2px var(--el-color-primary-light-5, #79bbff); }
  100% { box-shadow: 0 0 0 0 transparent; }
}

.refresh-dialog-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
}

@media (max-width: 1100px) {
  .analytics-charts {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
