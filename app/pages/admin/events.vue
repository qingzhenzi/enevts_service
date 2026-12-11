<script setup lang="ts">
import AttendanceMatrix from '~/component/events/AttendanceMatrix.vue'
import AttendanceSessions from '~/component/events/AttendanceSessions.vue'
import AttendanceSheet from '~/component/events/AttendanceSheet.vue'
import AttendanceTrend from '~/component/events/AttendanceTrend.vue'

definePageMeta({ layout: 'admin' })
useHead({ title: '打卡记录 · Enevts Admin' })

const requestFetch = useRequestFetch()

type AnalysisWindow = '14' | '30' | 'month'
type DetailPreset = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'custom'
type PageView = 'dashboard' | 'sheet'

const SESSION_LIMIT = 30

function shanghaiTodayKey() {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
}

function addDaysKey(dayKey: string, delta: number) {
  return new Date(new Date(`${dayKey}T00:00:00Z`).getTime() + delta * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function startOfDayIso(dayKey: string) {
  return new Date(`${dayKey}T00:00:00+08:00`).toISOString()
}

function endOfDayIso(dayKey: string) {
  return new Date(`${dayKey}T23:59:59.999+08:00`).toISOString()
}

const todayKey = shanghaiTodayKey()

const view = ref<PageView>('dashboard')
const sheetDate = ref(todayKey)
const sheetDepartment = ref('')
const sheetWorkStart = useCookie<string>('enevts_attendance_work_start', {
  default: () => '09:00',
  maxAge: 60 * 60 * 24 * 365,
  sameSite: 'lax',
})
if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(sheetWorkStart.value || '')) {
  sheetWorkStart.value = '09:00'
}
const filters = reactive({ deviceId: '', personId: '' })
const submitted = ref(0)
const analysisWindow = ref<AnalysisWindow>('30')
const detailPreset = ref<DetailPreset>('7d')
const customFrom = ref(todayKey)
const customTo = ref(todayKey)
const page = ref(1)

const analysisDays = computed(() => {
  if (analysisWindow.value === 'month') {
    return Math.max(1, Number(todayKey.slice(8, 10)))
  }
  return Number(analysisWindow.value)
})

const analysisLabel = computed(() => {
  return analysisWindow.value === 'month' ? '本月' : `近 ${analysisDays.value} 天`
})

const insightQuery = computed(() => ({
  days: analysisDays.value,
  deviceId: filters.deviceId ? Number(filters.deviceId) : undefined,
  personId: filters.personId ? Number(filters.personId) : undefined,
}))

const detailRange = computed(() => {
  switch (detailPreset.value) {
    case 'today':
      return { from: startOfDayIso(todayKey), to: new Date().toISOString() }
    case 'yesterday': {
      const key = addDaysKey(todayKey, -1)
      return { from: startOfDayIso(key), to: endOfDayIso(key) }
    }
    case '7d':
      return { from: startOfDayIso(addDaysKey(todayKey, -6)), to: new Date().toISOString() }
    case '30d':
      return { from: startOfDayIso(addDaysKey(todayKey, -29)), to: new Date().toISOString() }
    case 'month':
      return { from: startOfDayIso(`${todayKey.slice(0, 7)}-01`), to: new Date().toISOString() }
    case 'custom': {
      const fromKey = customFrom.value || todayKey
      const toKey = customTo.value || fromKey
      return {
        from: startOfDayIso(fromKey),
        to: endOfDayIso(toKey < fromKey ? fromKey : toKey),
      }
    }
    default:
      return { from: startOfDayIso(todayKey), to: new Date().toISOString() }
  }
})

const sessionQuery = computed(() => ({
  from: detailRange.value.from,
  to: detailRange.value.to,
  deviceId: filters.deviceId ? Number(filters.deviceId) : undefined,
  personId: filters.personId ? Number(filters.personId) : undefined,
  limit: SESSION_LIMIT,
  offset: (page.value - 1) * SESSION_LIMIT,
}))

const { data: deviceData } = await useAsyncData(
  'admin-events-devices',
  () => requestFetch<any>('/api/admin/devices', { query: { limit: 200 } }),
)

const { data: personData } = await useAsyncData(
  'admin-events-persons',
  () => requestFetch<any>('/api/admin/persons', { query: { limit: 200 } }),
)

const {
  data: insights,
  pending: insightsPending,
  error: insightsError,
} = await useAsyncData(
  'admin-events-insights',
  () => requestFetch<any>('/api/admin/events/insights', { query: insightQuery.value }),
  { watch: [submitted, analysisDays] },
)

const {
  data: sessionData,
  pending: sessionsPending,
  error: sessionsError,
} = await useAsyncData(
  'admin-events-sessions',
  () => requestFetch<any>('/api/admin/events/sessions', { query: sessionQuery.value }),
  { watch: [submitted, page, detailPreset, customFrom, customTo] },
)

const { data: sheet, pending: sheetPending, error: sheetError } = await useAsyncData(
  'admin-events-attendance-sheet',
  () => requestFetch<any>('/api/admin/events/attendance-sheet', {
    query: {
      date: sheetDate.value,
      department: sheetDepartment.value || undefined,
      workStart: sheetWorkStart.value,
    },
  }),
  { watch: [sheetDate, sheetDepartment, sheetWorkStart] },
)

const today = computed(() => insights.value?.today?.date || todayKey)
const todayPeople = computed<any[]>(() => insights.value?.today?.people ?? [])
const todayPersons = computed(() => Number(insights.value?.today?.uniquePersons ?? 0))
const todayEvents = computed(() => Number(insights.value?.today?.events ?? 0))
const todayInside = computed(() => Number(insights.value?.today?.inside ?? 0))
const todayLeft = computed(() => Number(insights.value?.today?.left ?? 0))
const yesterdayPersons = computed(() => Number(insights.value?.yesterday?.uniquePersons ?? 0))
const yesterdayEvents = computed(() => Number(insights.value?.yesterday?.events ?? 0))
const monthPersons = computed(() => Number(insights.value?.month?.uniquePersons ?? 0))
const monthEvents = computed(() => Number(insights.value?.month?.events ?? 0))
const monthActiveDays = computed(() => Number(insights.value?.month?.activeDays ?? 0))
const trend = computed<any[]>(() => insights.value?.trend ?? [])
const matrix = computed(() => insights.value?.matrix ?? { days: [], people: [], totalPeople: 0, truncatedPeople: 0 })
const matrixDays = computed<string[]>(() => matrix.value.days ?? [])
const matrixPeople = computed<any[]>(() => matrix.value.people ?? [])
const todayDelta = computed(() => todayPersons.value - yesterdayPersons.value)

const sessionsTotal = computed(() => Number(sessionData.value?.total ?? 0))
const sessionPages = computed(() => Math.max(1, Math.ceil(sessionsTotal.value / SESSION_LIMIT)))
const sessionItems = computed<any[]>(() => sessionData.value?.items ?? [])
const hasPartial = computed(() => Boolean(insights.value?.partial || sessionData.value?.partial))

const deviceOptions = computed<any[]>(() => deviceData.value?.items ?? [])
const personOptions = computed<any[]>(() => personData.value?.items ?? [])

const rangeOptions: Array<{ value: DetailPreset, label: string }> = [
  { value: 'today', label: '今天' },
  { value: 'yesterday', label: '昨天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'month', label: '本月' },
  { value: 'custom', label: '自定义' },
]

const windowOptions: Array<{ value: AnalysisWindow, label: string }> = [
  { value: '14', label: '近 14 天' },
  { value: '30', label: '近 30 天' },
  { value: 'month', label: '本月' },
]

watch(detailPreset, (value) => {
  if (value === 'custom' && (!customFrom.value || !customTo.value)) {
    customFrom.value = todayKey
    customTo.value = todayKey
  }
  page.value = 1
})

function applyFilters() {
  page.value = 1
  submitted.value += 1
}

function resetFilters() {
  filters.deviceId = ''
  filters.personId = ''
  analysisWindow.value = '30'
  detailPreset.value = '7d'
  customFrom.value = todayKey
  customTo.value = todayKey
  page.value = 1
  submitted.value += 1
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), sessionPages.value)
}

function personLabel(person: any) {
  const status = person.status && person.status !== 'active'
    ? ` · ${person.status === 'archived' ? '已归档' : '停用'}`
    : ''
  return `${person.name}（${person.uid}）${status}`
}

function deltaClass(delta: number) {
  if (delta > 0) return 'delta-up'
  if (delta < 0) return 'delta-down'
  return 'muted'
}
</script>

<template>
  <section>
    <header class="page-head events-head">
      <div>
        <h1>打卡记录</h1>
        <p class="muted">出勤看板与考勤表：今日 / 昨日 / 本月概览、人员热力图、缺勤定位；时间按东八区（UTC+8）</p>
      </div>
      <div class="events-head-actions">
        <div class="seg" role="group" aria-label="页面视图">
          <button type="button" :class="{ active: view === 'dashboard' }" @click="view = 'dashboard'">看板</button>
          <button type="button" :class="{ active: view === 'sheet' }" @click="view = 'sheet'">考勤表</button>
        </div>
        <template v-if="view === 'dashboard'">
          <span class="muted">分析窗口</span>
          <div class="seg" role="group" aria-label="分析窗口">
            <button
              v-for="option in windowOptions"
              :key="option.value"
              type="button"
              :class="{ active: analysisWindow === option.value }"
              @click="analysisWindow = option.value"
            >
              {{ option.label }}
            </button>
          </div>
        </template>
      </div>
    </header>

    <template v-if="view === 'dashboard'">
    <p v-if="insightsError || sessionsError" class="error">
      加载失败：{{ apiErrorMessage(insightsError || sessionsError) }}
    </p>
    <p v-if="hasPartial" class="notice-inline">
      数据量较大，仅统计了最近的一部分打卡事件；请缩小时间范围以获得完整结果。
    </p>

    <div class="card events-filter-card">
      <form class="events-filter" @submit.prevent="applyFilters">
        <label class="field-inline">
          <span>设备</span>
          <select v-model="filters.deviceId" class="select">
            <option value="">全部设备</option>
            <option v-for="device in deviceOptions" :key="device.id" :value="String(device.id)">
              {{ device.name }}（{{ device.publicId }}）
            </option>
          </select>
        </label>
        <label class="field-inline">
          <span>人员</span>
          <select v-model="filters.personId" class="select">
            <option value="">全部人员</option>
            <option v-for="person in personOptions" :key="person.id" :value="String(person.id)">
              {{ personLabel(person) }}
            </option>
          </select>
        </label>
        <div class="events-filter-actions">
          <button class="btn btn-primary" type="submit">查询</button>
          <button class="btn" type="button" @click="resetFilters">重置</button>
          <span v-if="insights" class="muted events-updated">更新于 {{ formatDateTime(insights.generatedAt) }}</span>
        </div>
      </form>
    </div>

    <div class="kpi-grid">
      <div class="kpi kpi-ok">
        <div class="kpi-label">今日到访</div>
        <div class="kpi-value">{{ todayPersons }}<small>人</small></div>
        <div class="kpi-sub">
          <span>{{ todayEvents }} 次打卡</span>
          <span :class="deltaClass(todayDelta)">
            较昨日 {{ todayDelta > 0 ? '+' : '' }}{{ todayDelta }}
          </span>
        </div>
      </div>
      <div class="kpi kpi-accent">
        <div class="kpi-label">当前在场</div>
        <div class="kpi-value">{{ todayInside }}<small>人</small></div>
        <div class="kpi-sub">
          <span>今日已离开 {{ todayLeft }} 人</span>
          <span>以最后一次进入为准</span>
        </div>
      </div>
      <div class="kpi">
        <div class="kpi-label">昨日到访</div>
        <div class="kpi-value">{{ yesterdayPersons }}<small>人</small></div>
        <div class="kpi-sub">
          <span>{{ yesterdayEvents }} 次打卡</span>
        </div>
      </div>
      <div class="kpi kpi-warn">
        <div class="kpi-label">本月到访</div>
        <div class="kpi-value">{{ monthPersons }}<small>人</small></div>
        <div class="kpi-sub">
          <span>{{ monthEvents }} 次</span>
          <span>覆盖 {{ monthActiveDays }} 天</span>
        </div>
      </div>
    </div>

    <div class="insight-grid">
      <div class="card">
        <div class="card-head">
          <div>
            <h2>{{ analysisLabel }}打卡趋势</h2>
            <p class="muted">按天汇总进入 / 离开人次，悬停查看人数</p>
          </div>
          <span class="muted">窗口内 {{ insights?.totals?.events ?? 0 }} 次</span>
        </div>
        <AttendanceTrend :trend="trend" :loading="insightsPending" />
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>今日人员</h2>
            <p class="muted">{{ todayPersons }} 人打卡 · {{ todayInside }} 人在场</p>
          </div>
          <NuxtLink to="/admin/persons" class="muted">人员库</NuxtLink>
        </div>
        <ul v-if="todayPeople.length" class="roster">
          <li v-for="person in todayPeople" :key="person.id" class="roster-item">
            <div class="roster-main">
              <div class="roster-name">
                {{ person.name }}
                <span class="badge" :class="person.inside ? 'badge-ok' : 'badge-muted'">
                  {{ person.inside ? '在场' : '已离开' }}
                </span>
              </div>
              <div class="roster-sub">
                {{ person.department || '未分组' }} · {{ person.count }} 次
              </div>
            </div>
            <div class="roster-time">
              <span>{{ person.firstInTime || person.firstAtTime }}</span>
              <span class="muted"> → </span>
              <span>{{ person.lastOutTime || (person.inside ? '进行中' : person.lastAtTime) }}</span>
            </div>
          </li>
        </ul>
        <div v-else class="empty roster-empty">今天还没有人打卡。</div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>人员出勤热力图</h2>
          <p class="muted">{{ analysisLabel }} · 单元格为当日首次进入时间，悬停查看完整记录</p>
        </div>
        <div class="legend">
          <span class="legend-item"><i class="dot is-in" /> 已打卡</span>
          <span class="legend-item"><i class="dot is-inside" /> 在场</span>
          <span class="legend-item"><i class="dot is-missing" /> 未签退</span>
          <span class="legend-item"><i class="dot is-empty" /> 未打卡</span>
        </div>
      </div>
      <AttendanceMatrix
        :days="matrixDays"
        :people="matrixPeople"
        :today="today"
        :total-people="matrix.totalPeople"
        :truncated-people="matrix.truncatedPeople"
        :loading="insightsPending"
      />
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>打卡明细</h2>
          <p class="muted">同一人同一天合并为一组；展开可查看原始打卡与 Meta</p>
        </div>
        <span class="muted">共 {{ sessionsTotal }} 组</span>
      </div>

      <div class="detail-toolbar">
        <div class="seg" role="group" aria-label="明细时间范围">
          <button
            v-for="option in rangeOptions"
            :key="option.value"
            type="button"
            :class="{ active: detailPreset === option.value }"
            @click="detailPreset = option.value"
          >
            {{ option.label }}
          </button>
        </div>
        <div v-if="detailPreset === 'custom'" class="custom-range">
          <input v-model="customFrom" class="input" type="date" aria-label="开始日期" @change="page = 1" />
          <span class="muted">至</span>
          <input v-model="customTo" class="input" type="date" aria-label="结束日期" @change="page = 1" />
        </div>
        <span class="muted detail-hint">
          {{ filters.deviceId || filters.personId ? '已按上方条件过滤' : '全部设备 / 全部人员' }}
        </span>
      </div>

      <AttendanceSessions
        :items="sessionItems"
        :today="today"
        :loading="sessionsPending"
        :total="sessionsTotal"
        :page="page"
        :pages="sessionPages"
        @page="goPage"
      />
    </div>
    </template>

    <div v-else class="card">
      <div class="card-head">
        <div>
          <h2>考勤表</h2>
          <p class="muted">按在册人员查看上午 / 中午 / 下午到场情况；红色“未到”可直接定位缺勤</p>
        </div>
        <span v-if="sheet" class="muted">{{ sheet.summary.totalPersons }} 人</span>
      </div>

      <p v-if="sheetError" class="error">加载失败：{{ apiErrorMessage(sheetError) }}</p>

      <AttendanceSheet
        v-model:date="sheetDate"
        v-model:department="sheetDepartment"
        v-model:work-start="sheetWorkStart"
        :sheet="sheet"
        :today="todayKey"
        :loading="sheetPending"
      />
    </div>
  </section>
</template>
