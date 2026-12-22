<script setup lang="ts">
import { filterBySearch, highlightSegments } from '~/utils/pinyin-search'
import AttendanceMatrix from '~/component/events/AttendanceMatrix.vue'
import AttendanceSessions from '~/component/events/AttendanceSessions.vue'
import AttendanceTrend from '~/component/events/AttendanceTrend.vue'

definePageMeta({ layout: 'admin' })
useHead({ title: '打卡看板 · Enevts Admin' })

const requestFetch = useRequestFetch()

type AnalysisWindow = '14' | '30' | 'month'
type DetailPreset = 'today' | 'yesterday' | '7d' | '30d' | 'month' | 'custom'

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

const filters = reactive({ deviceId: '', personId: '' })
const submitted = ref(0)
const analysisWindow = ref<AnalysisWindow>('30')
const detailPreset = ref<DetailPreset>('7d')
const customFrom = ref(todayKey)
const customTo = ref(todayKey)
const page = ref(1)

// 筛选收进右侧抽屉：抽屉里改的是草稿，点「查看结果」才应用，关掉抽屉不生效
const filterDrawerOpen = ref(false)
const draftDeviceId = ref('')
const draftPersonId = ref('')
const draftAnalysisWindow = ref<AnalysisWindow>('30')
const draftDetailPreset = ref<DetailPreset>('7d')
const draftCustomFrom = ref(todayKey)
const draftCustomTo = ref(todayKey)
// 现代化日期范围选择：一个 daterange 选择器代理开始/结束两个日期模型。
const draftCustomRange = computed({
  get: () => (draftCustomFrom.value && draftCustomTo.value ? [draftCustomFrom.value, draftCustomTo.value] : []),
  set: (value: [string, string] | null) => {
    if (value?.length === 2) {
      draftCustomFrom.value = value[0]
      draftCustomTo.value = value[1]
    }
  },
})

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
const exitEnabled = computed(() => insights.value?.attendanceExitEnabled !== false)

const deviceOptions = computed<any[]>(() => deviceData.value?.items ?? [])
const personOptions = computed<any[]>(() => personData.value?.items ?? [])

// 选择框搜索：中文子串 + 拼音（全拼/首字母）模糊匹配，命中部分高亮
const deviceQuery = ref('')
const personQuery = ref('')
const filteredDevices = computed(() => filterBySearch(deviceOptions.value, deviceQuery.value, device => [device.name, device.publicId]))
const filteredPersons = computed(() => filterBySearch(personOptions.value, personQuery.value, person => [person.name, person.uid]))
function deviceLabel(device: any) {
  return `${device.name}（${device.publicId}）`
}

const selectedDevice = computed(() => deviceOptions.value.find(device => String(device.id) === filters.deviceId) ?? null)
const selectedPerson = computed(() => personOptions.value.find(person => String(person.id) === filters.personId) ?? null)
const scopeLabel = computed(() => `${selectedDevice.value?.name || '全部设备'} / ${selectedPerson.value?.name || '全部人员'}`)
const activeFilterCount = computed(() =>
  (filters.deviceId ? 1 : 0) + (filters.personId ? 1 : 0) + (analysisWindow.value !== '30' ? 1 : 0),
)
const activeFilterSummary = computed(() => {
  const parts: string[] = []
  if (selectedDevice.value) parts.push(selectedDevice.value.name)
  if (selectedPerson.value) parts.push(selectedPerson.value.name)
  if (analysisWindow.value !== '30') parts.push(analysisLabel.value)
  return parts.join(' · ')
})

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

const detailRangeLabel = computed(() => {
  if (detailPreset.value === 'custom') return `${customFrom.value} 至 ${customTo.value}`
  return rangeOptions.find(option => option.value === detailPreset.value)?.label ?? ''
})

watch(detailPreset, (value) => {
  if (value === 'custom' && (!customFrom.value || !customTo.value)) {
    customFrom.value = todayKey
    customTo.value = todayKey
  }
  page.value = 1
})

function openFilterDrawer() {
  deviceQuery.value = ''
  personQuery.value = ''
  draftDeviceId.value = filters.deviceId
  draftPersonId.value = filters.personId
  draftAnalysisWindow.value = analysisWindow.value
  draftDetailPreset.value = detailPreset.value
  draftCustomFrom.value = customFrom.value
  draftCustomTo.value = customTo.value
  filterDrawerOpen.value = true
}

function setDraftDetailPreset(value: DetailPreset) {
  draftDetailPreset.value = value
  if (value === 'custom' && (!draftCustomFrom.value || !draftCustomTo.value)) {
    draftCustomFrom.value = todayKey
    draftCustomTo.value = todayKey
  }
}

function resetDraftFilters() {
  deviceQuery.value = ''
  personQuery.value = ''
  draftDeviceId.value = ''
  draftPersonId.value = ''
  draftAnalysisWindow.value = '30'
  draftDetailPreset.value = '7d'
  draftCustomFrom.value = todayKey
  draftCustomTo.value = todayKey
}

function applyDrawerFilters() {
  filters.deviceId = draftDeviceId.value
  filters.personId = draftPersonId.value
  analysisWindow.value = draftAnalysisWindow.value
  detailPreset.value = draftDetailPreset.value
  customFrom.value = draftCustomFrom.value
  customTo.value = draftCustomTo.value
  page.value = 1
  submitted.value += 1
  filterDrawerOpen.value = false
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
        <h1>打卡看板</h1>
        <p class="muted">今日 / 昨日 / 本月概览 · 时间按东八区（UTC+8）</p>
      </div>
      <div class="events-head-actions">
        <span v-if="activeFilterSummary" class="muted filter-summary" :title="activeFilterSummary">{{ activeFilterSummary }}</span>
        <span v-if="insights" class="muted events-updated">更新于 {{ formatDateTime(insights.generatedAt) }}</span>
        <button class="btn btn-sm filter-btn" type="button" @click="openFilterDrawer">
          筛选
          <span v-if="activeFilterCount" class="filter-btn-count">{{ activeFilterCount }}</span>
        </button>
        <NuxtLink to="/admin/attendance" class="btn btn-sm">考勤表 →</NuxtLink>
      </div>
    </header>

    <p v-if="insightsError || sessionsError" class="error">
      加载失败：{{ apiErrorMessage(insightsError || sessionsError) }}
    </p>
    <p v-if="hasPartial" class="notice-inline">
      数据量较大，仅统计了最近的一部分打卡事件；请缩小时间范围以获得完整结果。
    </p>
    <p v-if="insights && !exitEnabled" class="notice-inline">
      当前站点未启用离场支持：仅记录进入签到，不计算在场/未签退。
    </p>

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
        <div class="kpi-label">{{ exitEnabled ? '当前在场' : '今日已签到' }}</div>
        <div class="kpi-value">{{ exitEnabled ? todayInside : todayPersons }}<small>人</small></div>
        <div class="kpi-sub">
          <template v-if="exitEnabled">
            <span>今日已离开 {{ todayLeft }} 人</span>
            <span>以最后一次进入为准</span>
          </template>
          <span v-else>仅签到模式，离场不支持</span>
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
            <p class="muted">{{ exitEnabled ? '按天汇总进入 / 离开人次，悬停查看人数' : '按天汇总签到人次，悬停查看人数' }}</p>
          </div>
          <span class="muted">窗口内 {{ insights?.totals?.events ?? 0 }} 次</span>
        </div>
        <AttendanceTrend :trend="trend" :loading="insightsPending" :exit-enabled="exitEnabled" />
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h2>今日人员</h2>
            <p class="muted">{{ todayPersons }} 人打卡 · {{ exitEnabled ? `${todayInside} 人在场` : '仅签到' }}</p>
          </div>
          <NuxtLink to="/admin/persons" class="muted">人员库</NuxtLink>
        </div>
        <ul v-if="todayPeople.length" class="roster">
          <li v-for="person in todayPeople" :key="person.id" class="roster-item">
            <div class="roster-main">
              <div class="roster-name">
                {{ person.name }}
                <span class="badge" :class="exitEnabled ? (person.inside ? 'badge-ok' : 'badge-muted') : 'badge-ok'">
                  {{ exitEnabled ? (person.inside ? '在场' : '已离开') : '已签到' }}
                </span>
              </div>
              <div class="roster-sub">
                {{ person.department || '未分组' }} · {{ person.count }} 次
              </div>
            </div>
            <div class="roster-time">
              <span>{{ person.firstInTime || person.firstAtTime }}</span>
              <span class="muted"> → </span>
              <span>{{ exitEnabled ? (person.lastOutTime || (person.inside ? '进行中' : person.lastAtTime)) : '离场不支持' }}</span>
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
            <p class="muted">
              {{ analysisLabel }} · 单元格为当日{{ exitEnabled ? '首次进入时间' : '首次签到时间' }}，悬停查看完整记录
            </p>
        </div>
        <div class="legend">
          <template v-if="exitEnabled">
            <span class="legend-item"><i class="dot is-in" /> 已打卡</span>
            <span class="legend-item"><i class="dot is-inside" /> 在场</span>
            <span class="legend-item"><i class="dot is-missing" /> 未签退</span>
          </template>
          <span v-else class="legend-item"><i class="dot is-in" /> 已签到</span>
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
        :exit-enabled="exitEnabled"
      />
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h2>打卡明细</h2>
          <p class="muted">{{ detailRangeLabel }} · {{ scopeLabel }} · 同一人同一天合并为一组</p>
        </div>
        <span class="muted">共 {{ sessionsTotal }} 组</span>
      </div>

      <AttendanceSessions
        :items="sessionItems"
        :today="today"
        :loading="sessionsPending"
        :total="sessionsTotal"
        :page="page"
        :pages="sessionPages"
        :exit-enabled="exitEnabled"
        @page="goPage"
      />
    </div>

    <el-drawer v-model="filterDrawerOpen" direction="rtl" size="min(340px, 92vw)" title="筛选与设置">
      <div class="filter-drawer">
        <label class="filter-field">
          <span>设备</span>
          <el-select
            v-model="draftDeviceId"
            class="select-full"
            filterable
            clearable
            placeholder="全部设备"
            :filter-method="(query: string) => { deviceQuery = query }"
            @visible-change="(visible: boolean) => { if (!visible) deviceQuery = '' }"
          >
            <el-option v-if="!deviceQuery" label="全部设备" value="" />
            <el-option v-for="device in filteredDevices" :key="device.id" :label="deviceLabel(device)" :value="String(device.id)">
              <span v-for="(segment, index) in highlightSegments(deviceLabel(device), deviceQuery)" :key="index" :class="{ 'search-hit': segment.hit }">{{ segment.text }}</span>
            </el-option>
          </el-select>
        </label>
        <label class="filter-field">
          <span>人员</span>
          <el-select
            v-model="draftPersonId"
            class="select-full"
            filterable
            clearable
            placeholder="全部人员"
            :filter-method="(query: string) => { personQuery = query }"
            @visible-change="(visible: boolean) => { if (!visible) personQuery = '' }"
          >
            <el-option v-if="!personQuery" label="全部人员" value="" />
            <el-option v-for="person in filteredPersons" :key="person.id" :label="personLabel(person)" :value="String(person.id)">
              <span v-for="(segment, index) in highlightSegments(personLabel(person), personQuery)" :key="index" :class="{ 'search-hit': segment.hit }">{{ segment.text }}</span>
            </el-option>
          </el-select>
        </label>
        <div class="filter-field">
          <span>分析窗口</span>
          <div class="seg seg-wrap" role="group" aria-label="分析窗口">
            <button
              v-for="option in windowOptions"
              :key="option.value"
              type="button"
              :class="{ active: draftAnalysisWindow === option.value }"
              @click="draftAnalysisWindow = option.value"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
        <div class="filter-field">
          <span>明细范围</span>
          <div class="seg seg-wrap" role="group" aria-label="明细时间范围">
            <button
              v-for="option in rangeOptions"
              :key="option.value"
              type="button"
              :class="{ active: draftDetailPreset === option.value }"
              @click="setDraftDetailPreset(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
        <div v-if="draftDetailPreset === 'custom'" class="custom-range filter-custom">
          <el-date-picker
            v-model="draftCustomRange"
            type="daterange"
            value-format="YYYY-MM-DD"
            format="YYYY-MM-DD"
            range-separator="至"
            start-placeholder="开始日期"
            end-placeholder="结束日期"
            :clearable="false"
            style="width: 270px; max-width: 100%;"
          />
        </div>
        <p class="muted filter-note">条件作用于概览、趋势、热力图与明细；点「查看结果」后生效，关闭抽屉不改变当前结果。</p>
      </div>
      <template #footer>
        <div class="filter-drawer-foot">
          <button class="btn" type="button" @click="resetDraftFilters">重置</button>
          <button class="btn btn-primary" type="button" @click="applyDrawerFilters">查看结果</button>
        </div>
      </template>
    </el-drawer>
  </section>
</template>

<style scoped>
.events-head {
  margin-bottom: 8px;
}

section > .card,
.insight-grid > .card {
  padding: 8px 10px;
}

section > .card {
  margin-bottom: 8px;
}

.card-head {
  margin-bottom: 6px;
}

.card-head p {
  margin-top: 1px;
}

.legend {
  gap: 8px;
}

.filter-drawer {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.filter-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
  color: var(--muted);
}

.filter-field .select {
  width: 100%;
}

.seg-wrap {
  flex-wrap: wrap;
}

/* 抽屉里选项组平分宽度排成整齐的格子，不挤成第二行 */
.filter-field .seg {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.filter-field .seg button {
  padding: 5px 4px;
  white-space: nowrap;
}

.filter-custom .input {
  width: 0;
  flex: 1;
}

.filter-note {
  margin: 0;
  font-size: 12px;
}

.filter-drawer-foot {
  display: flex;
  gap: 8px;
  justify-content: flex-end;
}

:deep(.el-drawer__header) {
  margin-bottom: 6px;
  padding: 12px 16px 0;
}

:deep(.el-drawer__body) {
  padding: 10px 16px;
}

:deep(.el-drawer__footer) {
  padding: 10px 16px 14px;
}

</style>
