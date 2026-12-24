<script setup lang="ts">
import { ElMessage } from 'element-plus'
import { ATTENDANCE_MARK_REASONS, attendanceMarkReasonLabel, effectiveAttendanceMark } from '~~/shared/attendance'
import { filterBySearch, highlightSegments, matchesSearch } from '~/utils/pinyin-search'

interface SheetSlot {
  key: string
  label: string
  startTime: string
  endTime: string
  started: boolean
}

interface SheetSlotCell {
  state: 'present' | 'absent' | 'future' | 'pending'
  time: string | null
  count: number
}

interface AttendanceMark {
  id: number
  reason: string
  note: string | null
  slotKey: string
  slotLabel: string | null
  createdByName: string | null
  createdAt: string
  updatedAt: string
}

interface SheetRow {
  person: {
    id: number
    uid: string
    name: string
    department: string | null
  }
  arrived: boolean
  state: string
  count: number
  firstAtTime: string | null
  lastAtTime: string | null
  firstInTime: string | null
  lastOutTime: string | null
  slots: Record<string, SheetSlotCell>
  marks?: { day: AttendanceMark | null, slots: Record<string, AttendanceMark> }
}

interface SheetData {
  date: string
  weekday: number
  generatedAt: string
  attendanceExitEnabled?: boolean
  slots: SheetSlot[]
  summary: {
    totalPersons: number
    presentPersons: number
    absentPersons: number
    pendingPersons: number
    inside: number
    missingOut: number
    perSlot: Record<string, { present: number, absent: number, future: number, pending: number }>
  }
  departments: string[]
  rows: SheetRow[]
  truncated: boolean
}

const props = defineProps<{
  sheet: SheetData | null
  date: string
  department: string
  workStart: string
  today: string
  loading?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:date', value: string): void
  (e: 'update:department', value: string): void
  (e: 'update:work-start', value: string): void
  (e: 'refresh'): void
}>()

type FilterMode = 'all' | 'absent' | 'pending' | 'incomplete'

const query = ref('')
const filterMode = ref<FilterMode>('all')
const density = useCookie<'compact' | 'comfortable'>('enevts_attendance_density', {
  default: () => 'compact',
  maxAge: 60 * 60 * 24 * 365,
  sameSite: 'lax',
})
if (density.value !== 'comfortable') density.value = 'compact'
const isCompact = computed(() => density.value !== 'comfortable')
const exitEnabled = computed(() => props.sheet?.attendanceExitEnabled !== false)

const rows = computed(() => props.sheet?.rows ?? [])
const slots = computed(() => props.sheet?.slots ?? [])

const absentCount = computed(() => rows.value.filter(row => row.state === 'absent').length)
const pendingCount = computed(() => rows.value.filter(row => row.state === 'pending').length)
const incompleteCount = computed(() => rows.value.filter(row => {
  return row.arrived && slots.value.some(slot => row.slots[slot.key]?.state === 'absent')
}).length)

const filteredRows = computed(() => {
  const keyword = query.value.trim()
  return rows.value.filter((row) => {
    if (filterMode.value === 'absent' && row.state !== 'absent') return false
    if (filterMode.value === 'pending' && row.state !== 'pending') return false
    if (
      filterMode.value === 'incomplete'
      && (!row.arrived || !slots.value.some(slot => row.slots[slot.key]?.state === 'absent'))
    ) {
      return false
    }
    if (!keyword) return true
    return matchesSearch(keyword, [row.person.name, row.person.uid, row.person.department ?? ''])
  })
})

const slotStats = computed(() => props.sheet?.summary.perSlot ?? {})
const canNext = computed(() => props.date < props.today)

const weekdayLabels = ['日', '一', '二', '三', '四', '五', '六']

function weekdayLabel(date: string) {
  return weekdayLabels[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? ''
}

function dateLabel(date: string) {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`
}

function shiftDate(date: string, delta: number) {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + delta * 86_400_000)
    .toISOString()
    .slice(0, 10)
}

function goPrev() {
  emit('update:date', shiftDate(props.date, -1))
}

function goNext() {
  if (!canNext.value) return
  emit('update:date', shiftDate(props.date, 1))
}

function goToday() {
  emit('update:date', props.today)
}

function onDatePicked(value: string | null) {
  if (!value) return
  emit('update:date', value > props.today ? props.today : value)
}

function disableFutureDate(date: Date) {
  const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  return key > props.today
}

// 部门选择框搜索：中文子串 + 拼音模糊匹配，命中部分高亮
const departmentQuery = ref('')
const filteredDepartments = computed(() => filterBySearch(props.sheet?.departments ?? [], departmentQuery.value, item => [item]))

function onDepartmentPicked(value: string | null) {
  emit('update:department', value ?? '')
}

function onWorkStartPicked(value: string | null) {
  if (value) emit('update:work-start', value)
}

function statusLabel(state: string) {
  if (!exitEnabled.value) {
    if (state === 'absent') return '未到'
    if (state === 'pending') return '待打卡'
    if (state === 'inside' || state === 'missing-out' || state === 'left') return '已签到'
    return '已到'
  }
  if (state === 'absent') return '未到'
  if (state === 'pending') return '待打卡'
  if (state === 'inside') return '在场'
  if (state === 'missing-out') return '未签退'
  if (state === 'left') return '已离开'
  return '已到'
}

function statusClass(state: string) {
  if (!exitEnabled.value) {
    if (state === 'absent') return 'badge-danger'
    if (state === 'pending') return 'badge-warn'
    if (state === 'unknown') return 'badge-muted'
    return 'badge-ok'
  }
  if (state === 'absent') return 'badge-danger'
  if (state === 'pending') return 'badge-warn'
  if (state === 'inside') return 'badge-ok'
  if (state === 'missing-out') return 'badge-warn'
  if (state === 'left') return 'badge-muted'
  return 'badge-muted'
}

// 当前时段生效的手动标记：时段标记与全天标记并存时取最新更新的一条
function effectiveMark(row: SheetRow, slotKey: string): AttendanceMark | null {
  if (!row.marks) return null
  return effectiveAttendanceMark(row.marks, slotKey)
}

function markTitleText(mark: AttendanceMark, withScope = false) {
  const scope = withScope ? `${mark.slotKey ? (mark.slotLabel || '本时段') : '全天'} ` : ''
  const note = mark.note ? `：${mark.note}` : ''
  const by = mark.createdByName ? `（${mark.createdByName} 手动标记）` : '（手动标记）'
  return `${scope}${attendanceMarkReasonLabel(mark.reason)}${note} ${by}`
}

function slotText(row: SheetRow, slot: SheetSlot) {
  const cell = row.slots[slot.key]
  if (!cell) return '—'
  const mark = effectiveMark(row, slot.key)
  if (mark) return attendanceMarkReasonLabel(mark.reason)
  if (cell.state === 'future') return '—'
  if (cell.state === 'pending') return '待打卡'
  if (cell.state === 'absent') return '未到'
  return cell.time || '在'
}

function slotClass(cell?: SheetSlotCell) {
  return cell ? `is-${cell.state}` : 'is-absent'
}

function slotTitle(slot: SheetSlot, cell?: SheetSlotCell, row?: SheetRow) {
  if (!cell) return `${slot.label}：未到`
  const mark = row ? effectiveMark(row, slot.key) : null
  if (mark) {
    const machine = cell.state === 'present'
      ? `；机器签到 ${cell.time || '有时段在场记录'}（${cell.count} 次，仍有效）`
      : ''
    return `${slot.label}：${markTitleText(mark, mark.slotKey === '')}${machine}`
  }
  if (cell.state === 'future') return `${slot.label}：未开始`
  if (cell.state === 'pending') return `${slot.label}：待打卡`
  if (cell.state === 'absent') return `${slot.label}：未到`
  return cell.time
    ? `${slot.label}：${cell.time}（${cell.count} 次打卡）`
    : `${slot.label}：${exitEnabled.value ? '在场' : '已签到'}（时段内无打卡）`
}

// 手动标记考勤原因：和机器记录并存、互不影响。有机器记录时仍可标记，
// 前端默认显示最新手动标记并带警告，机器记录同时可见且机器仍可继续签到。
const markDialogVisible = ref(false)
const markSaving = ref(false)
const markDeleting = ref(false)
const markForm = ref({
  personId: 0,
  personName: '',
  slotKey: '',
  slotLabel: '',
  scope: 'slot' as 'slot' | 'day',
  reason: 'leave',
  note: '',
  editingId: null as number | null,
  hasMachineRecord: false,
})

function openMarkDialog(row: SheetRow, slot: SheetSlot) {
  const mark = effectiveMark(row, slot.key)
  markForm.value = {
    personId: row.person.id,
    personName: row.person.name,
    slotKey: mark?.slotKey ?? slot.key,
    slotLabel: slot.label,
    scope: mark ? (mark.slotKey ? 'slot' : 'day') : 'slot',
    reason: mark?.reason ?? 'leave',
    note: mark?.note ?? '',
    editingId: mark?.id ?? null,
    hasMachineRecord: row.slots[slot.key]?.state === 'present',
  }
  markDialogVisible.value = true
}

async function saveMark() {
  const form = markForm.value
  markSaving.value = true
  try {
    await $fetch('/api/admin/attendance/marks', {
      method: 'POST',
      body: {
        personId: form.personId,
        date: props.date,
        slotKey: form.scope === 'day' ? '' : form.slotKey,
        reason: form.reason,
        note: form.note,
      },
    })
    ElMessage.success('已标记考勤原因')
    markDialogVisible.value = false
    emit('refresh')
  } catch (err: any) {
    ElMessage.error(err?.data?.message || err?.message || '标记失败')
  } finally {
    markSaving.value = false
  }
}

async function deleteMark() {
  const id = markForm.value.editingId
  if (!id) return
  markDeleting.value = true
  try {
    await $fetch(`/api/admin/attendance/marks/${id}`, { method: 'DELETE' })
    ElMessage.success('已删除标记')
    markDialogVisible.value = false
    emit('refresh')
  } catch (err: any) {
    ElMessage.error(err?.data?.message || err?.message || '删除失败')
  } finally {
    markDeleting.value = false
  }
}
</script>

<template>
  <div class="sheet" :class="{ 'is-loading': loading, 'is-compact': isCompact }">
    <div class="sheet-toolbar">
      <div class="sheet-date-nav">
        <button class="btn btn-sm" type="button" aria-label="前一天" @click="goPrev">‹</button>
        <el-date-picker
          :model-value="date"
          class="sheet-date-input"
          type="date"
          value-format="YYYY-MM-DD"
          format="YYYY-MM-DD"
          placeholder="考勤日期"
          :clearable="false"
          :disabled-date="disableFutureDate"
          style="width: 150px;"
          @update:model-value="onDatePicked"
        />
        <button class="btn btn-sm" type="button" aria-label="后一天" :disabled="!canNext" @click="goNext">›</button>
        <button class="btn btn-sm" type="button" @click="goToday">今天</button>
      </div>

      <label class="field-inline sheet-workstart" title="第一个（上午）时段的应到时间：早于该时间显示为「待打卡」而不是「未到」。没有考勤时段的站点才需要改，通常保持默认。">
        <span>上班时间</span>
        <el-time-picker
          :model-value="workStart"
          format="HH:mm"
          value-format="HH:mm"
          placeholder="上班时间"
          :clearable="false"
          style="width: 112px;"
          @update:model-value="onWorkStartPicked"
        />
      </label>

      <label class="field-inline sheet-dept">
        <span>部门</span>
        <el-select
          :model-value="department"
          class="sheet-dept-select"
          filterable
          clearable
          placeholder="全部部门"
          :filter-method="(query: string) => { departmentQuery = query }"
          @visible-change="(visible: boolean) => { if (!visible) departmentQuery = '' }"
          @update:model-value="onDepartmentPicked"
        >
          <el-option v-if="!departmentQuery" label="全部部门" value="" />
          <el-option v-for="item in filteredDepartments" :key="item" :label="item" :value="item">
            <span v-for="(segment, index) in highlightSegments(item, departmentQuery)" :key="index" :class="{ 'search-hit': segment.hit }">{{ segment.text }}</span>
          </el-option>
        </el-select>
      </label>

      <input v-model="query" class="input sheet-search" placeholder="姓名 / uid / 部门" />

      <div class="seg sheet-filter" role="group" aria-label="考勤筛选">
        <button type="button" :class="{ active: filterMode === 'all' }" @click="filterMode = 'all'">全部</button>
        <button type="button" :class="{ active: filterMode === 'absent' }" @click="filterMode = 'absent'">
          未到 {{ absentCount }}
        </button>
        <button type="button" :class="{ active: filterMode === 'pending' }" @click="filterMode = 'pending'">
          待打卡 {{ pendingCount }}
        </button>
        <button type="button" :class="{ active: filterMode === 'incomplete' }" @click="filterMode = 'incomplete'">
          缺时段 {{ incompleteCount }}
        </button>
      </div>

      <div class="seg sheet-density" role="group" aria-label="显示密度">
        <button type="button" :class="{ active: isCompact }" @click="density = 'compact'">紧凑</button>
        <button type="button" :class="{ active: !isCompact }" @click="density = 'comfortable'">舒适</button>
      </div>

    </div>


    <div v-if="sheet && isCompact" class="sheet-summary-compact">
      <span class="ss-item">应到 <strong>{{ sheet.summary.totalPersons }}</strong></span>
      <span class="ss-item is-ok">已到 <strong>{{ sheet.summary.presentPersons }}</strong></span>
      <span class="ss-item is-danger">未到 <strong>{{ sheet.summary.absentPersons }}</strong></span>
      <span class="ss-item is-warn">待打卡 <strong>{{ sheet.summary.pendingPersons }}</strong></span>
      <template v-if="exitEnabled">
        <span class="ss-item is-ok">在场 <strong>{{ sheet.summary.inside }}</strong></span>
        <span class="ss-item is-warn">未签退 <strong>{{ sheet.summary.missingOut }}</strong></span>
      </template>
      <span v-else class="ss-item" title="当前站点未启用离场支持：仅记录进入签到，不计算在场/未签退">离场 <strong>—</strong></span>
      <span v-for="slot in slots" :key="slot.key" class="ss-item ss-slot">
        {{ slot.label }} <strong>{{ slotStats[slot.key]?.present ?? 0 }}</strong>
        <small v-if="slotStats[slot.key]?.pending">待 {{ slotStats[slot.key]?.pending }}</small>
        <small v-else-if="slotStats[slot.key]?.absent" class="is-danger">未 {{ slotStats[slot.key]?.absent }}</small>
        <small v-else-if="!slot.started">未开始</small>
      </span>
    </div>
    <div v-else-if="sheet" class="sheet-summary">
      <div class="sheet-stat">
        <span>应到</span>
        <strong>{{ sheet.summary.totalPersons }}</strong>
      </div>
      <div class="sheet-stat is-ok">
        <span>已到</span>
        <strong>{{ sheet.summary.presentPersons }}</strong>
      </div>
      <div class="sheet-stat is-danger">
        <span>未到</span>
        <strong>{{ sheet.summary.absentPersons }}</strong>
      </div>
      <div class="sheet-stat is-pending">
        <span>待打卡</span>
        <strong>{{ sheet.summary.pendingPersons }}</strong>
      </div>
      <template v-if="exitEnabled">
        <div class="sheet-stat is-inside">
          <span>在场</span>
          <strong>{{ sheet.summary.inside }}</strong>
        </div>
        <div class="sheet-stat is-warn is-missing">
          <span>未签退</span>
          <strong>{{ sheet.summary.missingOut }}</strong>
        </div>
      </template>
      <div v-else class="sheet-stat" title="当前站点未启用离场支持：仅记录进入签到，不计算在场/未签退">
        <span>离场</span>
        <strong>—</strong>
      </div>
      <div v-for="slot in slots" :key="slot.key" class="sheet-stat is-slot">
        <span>{{ slot.label }} <small>{{ slot.startTime }}–{{ slot.endTime }}</small></span>
        <strong>{{ slotStats[slot.key]?.present ?? 0 }}</strong>
        <small v-if="slotStats[slot.key]?.pending" class="sheet-stat-pending">
          待打卡 {{ slotStats[slot.key]?.pending }}
        </small>
        <small v-else-if="slotStats[slot.key]?.absent" class="sheet-stat-absent">
          未到 {{ slotStats[slot.key]?.absent }}
        </small>
        <small v-else-if="!slot.started">未开始</small>
      </div>
    </div>

    <p v-if="sheet?.truncated" class="notice-inline">
      人员或打卡数据超过单次统计上限，结果可能不完整。
    </p>

    <div v-if="filteredRows.length" class="table-wrap sheet-table-wrap">
      <table class="table sheet-table">
        <thead>
          <tr>
            <th>人员</th>
            <th>部门</th>
            <th v-for="slot in slots" :key="slot.key">
              <span>{{ slot.label }}</span>
              <small class="sheet-th-time">{{ slot.startTime }}–{{ slot.endTime }}</small>
              <small v-if="slotStats[slot.key]?.absent" class="sheet-th-absent">
                未到 {{ slotStats[slot.key]?.absent }}
              </small>
            </th>
            <th>状态</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in filteredRows" :key="row.person.id" :class="{ 'is-absent': row.state === 'absent', 'is-pending': row.state === 'pending' }">
            <td class="sheet-person">
              <strong><span v-for="(segment, index) in highlightSegments(row.person.name, query)" :key="index" :class="{ 'search-hit': segment.hit }">{{ segment.text }}</span></strong>
              <span class="mono muted">{{ row.person.uid }}</span>
              <small class="muted">{{ row.count }} 次</small>
            </td>
            <td class="muted">{{ row.person.department || '未分组' }}</td>
            <td
              v-for="slot in slots"
              :key="slot.key"
              class="sheet-slot-cell"
              :title="slotTitle(slot, row.slots[slot.key], row)"
            >
              <template v-if="effectiveMark(row, slot.key)">
                <button
                  type="button"
                  class="sheet-mark"
                  :title="slotTitle(slot, row.slots[slot.key], row)"
                  @click="openMarkDialog(row, slot)"
                >⚠ {{ attendanceMarkReasonLabel(effectiveMark(row, slot.key)!.reason) }}</button>
                <small v-if="row.slots[slot.key]?.state === 'present'" class="sheet-mark-machine">机器 {{ row.slots[slot.key]?.time }} · {{ row.slots[slot.key]?.count }} 次</small>
                <small v-else-if="effectiveMark(row, slot.key)?.note" class="sheet-mark-machine">{{ effectiveMark(row, slot.key)?.note }}</small>
              </template>
              <template v-else>
                <span v-if="row.slots[slot.key]?.state === 'future'" class="sheet-future">—</span>
                <span v-else-if="row.slots[slot.key]?.state === 'pending'" class="sheet-pending">待打卡</span>
                <span v-else-if="row.slots[slot.key]?.state === 'absent'" class="sheet-absent">未到</span>
                <span v-else class="sheet-present">
                  <i class="dot is-in" />{{ row.slots[slot.key]?.time || '在' }}
                </span>
                <button
                  v-if="row.slots[slot.key]?.state !== 'future'"
                  type="button"
                  class="sheet-mark-add"
                  title="手动标记考勤原因（如请假）"
                  @click="openMarkDialog(row, slot)"
                >＋标记</button>
              </template>
            </td>
            <td>
              <span class="badge" :class="statusClass(row.state)">{{ statusLabel(row.state) }}</span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="filteredRows.length" class="sheet-cards">
      <article
        v-for="row in filteredRows"
        :key="row.person.id"
        class="sheet-card"
        :class="{ 'is-absent': row.state === 'absent', 'is-pending': row.state === 'pending' }"
      >
        <div class="sheet-card-head">
          <div>
            <div class="sheet-card-name">
              <strong><span v-for="(segment, index) in highlightSegments(row.person.name, query)" :key="index" :class="{ 'search-hit': segment.hit }">{{ segment.text }}</span></strong>
              <span class="mono muted">{{ row.person.uid }}</span>
            </div>
            <div class="muted sheet-card-sub">
              {{ row.person.department || '未分组' }} · {{ row.count }} 次
            </div>
          </div>
          <span class="badge" :class="statusClass(row.state)">{{ statusLabel(row.state) }}</span>
        </div>

        <div class="sheet-card-slots">
          <div
            v-for="slot in slots"
            :key="slot.key"
            class="sheet-card-slot"
            :class="slotClass(row.slots[slot.key])"
          >
            <span>{{ slot.label }}</span>
            <button
              v-if="effectiveMark(row, slot.key)"
              type="button"
              class="sheet-mark"
              :title="slotTitle(slot, row.slots[slot.key], row)"
              @click="openMarkDialog(row, slot)"
            >⚠ {{ attendanceMarkReasonLabel(effectiveMark(row, slot.key)!.reason) }}</button>
            <strong v-else>{{ slotText(row, slot) }}</strong>
            <small v-if="effectiveMark(row, slot.key) && row.slots[slot.key]?.state === 'present'" class="sheet-mark-machine">机器 {{ row.slots[slot.key]?.time }} · {{ row.slots[slot.key]?.count }} 次</small>
            <button
              v-if="!effectiveMark(row, slot.key) && row.slots[slot.key]?.state !== 'future'"
              type="button"
              class="sheet-mark-add"
              title="手动标记考勤原因（如请假）"
              @click="openMarkDialog(row, slot)"
            >＋标记</button>
          </div>
        </div>
      </article>
    </div>

    <div v-if="!filteredRows.length" class="empty">
      <template v-if="loading && !sheet">加载中…</template>
      <template v-else>
        {{ filterMode === 'absent' ? '这个日期没有未到人员。' : filterMode === 'pending' ? '这个日期没有待打卡人员。' : filterMode === 'incomplete' ? '这个日期没有缺时段人员。' : '没有匹配的人员。' }}
      </template>
    </div>

    <p v-if="sheet" class="sheet-foot muted">
      {{ dateLabel(sheet.date) }} 周{{ weekdayLabel(sheet.date) }} ·
      {{ sheet.summary.totalPersons }} 名在册人员 · 按打卡时间判断，跨时段在场按连续区间计算
    </p>

    <el-dialog
      v-model="markDialogVisible"
      title="标记考勤原因"
      width="440px"
      :close-on-click-modal="false"
    >
      <p class="muted mark-dialog-person">
        {{ markForm.personName }} · {{ dateLabel(props.date) }} · {{ markForm.scope === 'day' ? '全天' : markForm.slotLabel }}
      </p>
      <p v-if="markForm.hasMachineRecord" class="mark-dialog-warn">
        ⚠ 该时段已有机器签到记录：手动标记会同时显示并带警告，机器记录仍可见，机器也可以继续签到。
      </p>
      <el-form label-position="top">
        <el-form-item label="原因">
          <el-select v-model="markForm.reason" style="width: 100%">
            <el-option
              v-for="reason in ATTENDANCE_MARK_REASONS"
              :key="reason.value"
              :value="reason.value"
              :label="reason.label"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="备注（可选）">
          <el-input
            v-model="markForm.note"
            maxlength="200"
            show-word-limit
            placeholder="如：家里有事 / XXXX 事情"
          />
        </el-form-item>
        <el-form-item v-if="!markForm.editingId" label="范围">
          <el-radio-group v-model="markForm.scope">
            <el-radio-button value="slot">本时段（{{ markForm.slotLabel }}）</el-radio-button>
            <el-radio-button value="day">全天</el-radio-button>
          </el-radio-group>
        </el-form-item>
      </el-form>
      <p class="muted mark-dialog-tip">
        手动标记仅作考勤说明，不影响机器签到；保存后考勤表默认显示最新标记并带 ⚠，机器记录同时可见。
      </p>
      <template #footer>
        <el-button
          v-if="markForm.editingId"
          type="danger"
          plain
          :loading="markDeleting"
          @click="deleteMark"
        >删除标记</el-button>
        <el-button @click="markDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="markSaving" @click="saveMark">确定</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.sheet-toolbar {
  gap: 8px 10px;
  margin-bottom: 8px;
}

.sheet-date-nav {
  gap: 4px;
}

.sheet-date-nav .btn-sm {
  padding: 4px 8px;
}

.sheet-toolbar .field-inline {
  gap: 2px;
}

.sheet.is-compact .sheet-toolbar {
  margin-bottom: 6px;
}

.sheet-summary {
  gap: 6px;
  margin-bottom: 8px;
}

.sheet-stat {
  padding: 6px 8px;
}

.sheet-stat strong {
  font-size: 16px;
}

.sheet.is-compact .sheet-summary-compact {
  gap: 2px 8px;
  padding: 3px 8px;
  margin-bottom: 6px;
  font-size: 11px;
}

.sheet.is-compact .sheet-toolbar .sheet-workstart {
  align-items: center;
}

.sheet.is-compact .sheet-workstart .el-input__wrapper {
  min-height: 24px;
  padding: 0 8px;
}

.sheet-table {
  line-height: 1.35;
}

.sheet.is-compact .sheet-table th,
.sheet.is-compact .sheet-table td {
  padding-left: 6px;
  padding-right: 6px;
}

.sheet.is-compact .sheet-table th {
  padding-top: 3px;
  padding-bottom: 3px;
}

.sheet.is-compact .sheet-table td {
  padding-top: 2px;
  padding-bottom: 2px;
}

.sheet-dept-select {
  width: 190px;
  max-width: 100%;
}

/* 紧凑在移动端卡片视图同样生效（此前只收紧桌面表格，手机上看不出区别） */
.sheet.is-compact .sheet-card {
  padding: 5px 8px;
}

.sheet.is-compact .sheet-card-name {
  font-size: 13px;
}

.sheet.is-compact .sheet-card-sub {
  display: none;
}

.sheet.is-compact .sheet-card-slots {
  margin-top: 4px;
  gap: 3px;
}

.sheet.is-compact .sheet-card-slot {
  padding: 2px 5px;
}

.sheet.is-compact .sheet-card-slot strong {
  font-size: 12px;
}

.sheet:not(.is-compact) .sheet-card {
  padding: 12px 14px;
}

.sheet:not(.is-compact) .sheet-card-slots {
  margin-top: 8px;
  gap: 6px;
}

.sheet:not(.is-compact) .sheet-card-slot {
  padding: 6px 8px;
}

.sheet-cards {
  gap: 6px;
}

.sheet-card {
  padding: 8px 10px;
}

.sheet-card-sub {
  margin-top: 1px;
}

.sheet-card-slots {
  gap: 4px;
  margin-top: 6px;
}

.sheet-card-slot {
  padding: 4px 6px;
}

.sheet-foot {
  margin: 6px 0 0;
}

.empty {
  padding: 18px;
}

/* 手动考勤标记：默认显示在机器记录之上并带警告，机器记录在其下小字可见 */
.sheet-mark {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 1px 7px;
  border: 1px solid #fedf89;
  border-radius: 999px;
  background: #fffaeb;
  color: #b54708;
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  line-height: 1.5;
  cursor: pointer;
}

.sheet-mark:hover {
  background: #fef0c7;
}

.sheet-mark-add {
  margin-left: 6px;
  padding: 0;
  border: 0;
  background: none;
  color: #98a2b3;
  font: inherit;
  font-size: 11px;
  line-height: 1.5;
  cursor: pointer;
}

.sheet-mark-add:hover {
  color: #175cd3;
  text-decoration: underline;
}

.sheet-mark-machine {
  display: block;
  margin-top: 1px;
  color: #98a2b3;
  font-size: 11px;
  line-height: 1.4;
}

.mark-dialog-person {
  margin: 0 0 4px;
}

.mark-dialog-warn {
  margin: 0 0 10px;
  padding: 8px 10px;
  border: 1px solid #fedf89;
  border-radius: 8px;
  background: #fffaeb;
  color: #93370d;
  font-size: 13px;
}

.mark-dialog-tip {
  margin: 4px 0 0;
  font-size: 12px;
}
</style>
