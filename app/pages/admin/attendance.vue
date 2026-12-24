<script setup lang="ts">
import { ElMessage } from 'element-plus'
import {
  ATTENDANCE_SLOTS,
  ATTENDANCE_SLOT_LABEL_MAX,
  ATTENDANCE_SLOT_LIMIT,
  attendanceSlotTime,
  validateAttendanceSlots,
} from '~~/shared/attendance'
import AttendanceSheet from '~/component/events/AttendanceSheet.vue'

definePageMeta({ layout: 'admin' })
useHead({ title: '考勤表 · Enevts Admin' })

const requestFetch = useRequestFetch()

function shanghaiTodayKey() {
  return new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 10)
}

const todayKey = shanghaiTodayKey()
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

const { data: sheet, pending: sheetPending, error: sheetError, refresh: refreshSheet } = await useAsyncData(
  'admin-attendance-sheet',
  () => requestFetch<any>('/api/admin/events/attendance-sheet', {
    query: {
      date: sheetDate.value,
      department: sheetDepartment.value || undefined,
      workStart: sheetWorkStart.value,
    },
  }),
  { watch: [sheetDate, sheetDepartment, sheetWorkStart] },
)

// 更新失败时保留上一次成功的数据，不清空成空白（与概览页同样的 last-good 规则）。
const lastGoodSheet = ref<any>(null)
watch(sheet, value => { if (value) lastGoodSheet.value = value }, { immediate: true })
const sheetView = computed(() => sheet.value ?? lastGoodSheet.value)

// ---- 自动刷新：与概览页同一套规则 ----
// 每 5 秒更新一次（仅查看「今天」时；看历史日期数据基本静止，不轮询也不弹窗）；
// 更新中显示滚动进度条且「更新于」时间冻结，直到拿到结果或单次超过 10 秒按失败处理并弹窗。
// 页面隐藏时不轮询，重新可见时立即补刷一次。失败不清空已有数据，点「稍后」后 60 秒内不再重复弹窗。
const AUTO_REFRESH_INTERVAL_MS = 5_000
const AUTO_REFRESH_TIMEOUT_MS = 10_000
const refreshDialogSuppressMs = 60_000
const refreshing = ref(false)
const refreshDialogVisible = ref(false)
const countdown = ref(AUTO_REFRESH_INTERVAL_MS / 1000)
const refreshCycle = ref(0)
const justUpdated = ref(false)
const isTodayView = computed(() => sheetDate.value === shanghaiTodayKey())
let autoRefreshTimer: ReturnType<typeof setInterval> | undefined
let justUpdatedTimer: ReturnType<typeof setTimeout> | undefined
let refreshInFlight = false
let suppressRefreshDialogUntil = 0

async function refreshSheetOnce(): Promise<boolean> {
  if (refreshInFlight) return false
  refreshInFlight = true
  refreshing.value = true
  countdown.value = AUTO_REFRESH_INTERVAL_MS / 1000
  refreshCycle.value += 1
  const startedAt = Date.now()
  try {
    await Promise.race([
      refreshSheet(),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('refresh_timeout')), AUTO_REFRESH_TIMEOUT_MS)
      }),
    ])
    if (sheetError.value) throw new Error('refresh_failed')
    refreshDialogVisible.value = false
    justUpdated.value = true
    if (justUpdatedTimer) clearTimeout(justUpdatedTimer)
    justUpdatedTimer = setTimeout(() => { justUpdated.value = false }, 900)
    return true
  }
  catch {
    if (Date.now() >= suppressRefreshDialogUntil) refreshDialogVisible.value = true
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
  void refreshSheetOnce()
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
  if (!document.hidden && isTodayView.value) void refreshSheetOnce()
}

// 每秒走一个倒计时格；归零即触发刷新（实际周期约 5 秒），与概览页一致。
function onCountdownTick() {
  if (document.hidden || refreshInFlight || !isTodayView.value) return
  if (countdown.value > 0) countdown.value -= 1
  if (countdown.value <= 0) void refreshSheetOnce()
}

watch(sheetDate, () => { countdown.value = AUTO_REFRESH_INTERVAL_MS / 1000 })

onMounted(() => {
  autoRefreshTimer = setInterval(onCountdownTick, 1000)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})
onBeforeUnmount(() => {
  if (autoRefreshTimer) clearInterval(autoRefreshTimer)
  if (justUpdatedTimer) clearTimeout(justUpdatedTimer)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})

interface SlotDraft {
  key: string
  label: string
  start: string
  end: string
}

const slotEditorVisible = ref(false)
const savingSlots = ref(false)
const slotDraft = ref<SlotDraft[]>([])

function parseSlotTime(value: string, allow24: boolean) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (minutes < 0 || minutes > 59) return null
  if (hours === 24 && minutes === 0 && allow24) return 24 * 60
  if (hours < 0 || hours > 23) return null
  return hours * 60 + minutes
}

const lastSlotAtEnd = computed(() => {
  const last = slotDraft.value[slotDraft.value.length - 1]
  return Boolean(last && (parseSlotTime(last.end, true) ?? 0) >= 24 * 60)
})

function openSlotEditor() {
  const slots = sheet.value?.slots?.length
    ? sheet.value.slots
    : ATTENDANCE_SLOTS.map(slot => ({
        ...slot,
        startTime: attendanceSlotTime(slot.startMinute),
        endTime: attendanceSlotTime(slot.endMinute),
      }))
  slotDraft.value = slots.map((slot: any) => ({
    key: slot.key,
    label: slot.label,
    start: slot.startTime,
    end: slot.endTime,
  }))
  slotEditorVisible.value = true
}

function addSlot() {
  if (slotDraft.value.length >= ATTENDANCE_SLOT_LIMIT) {
    ElMessage.warning(`考勤时段最多 ${ATTENDANCE_SLOT_LIMIT} 个`)
    return
  }
  const last = slotDraft.value[slotDraft.value.length - 1]
  const lastEnd = last ? parseSlotTime(last.end, true) : 0
  if (lastEnd === null || lastEnd >= 24 * 60) {
    ElMessage.warning('最后一个时段已到 24:00，请先调整结束时间再添加')
    return
  }
  const end = Math.min(24 * 60, lastEnd + 60)
  slotDraft.value.push({
    key: `custom-${Date.now()}-${slotDraft.value.length}`,
    label: `时段 ${slotDraft.value.length + 1}`,
    start: attendanceSlotTime(lastEnd),
    end: attendanceSlotTime(end),
  })
}

function removeSlot(index: number) {
  if (slotDraft.value.length <= 1) {
    ElMessage.warning('至少保留一个考勤时段')
    return
  }
  slotDraft.value.splice(index, 1)
}

function resetSlots() {
  slotDraft.value = ATTENDANCE_SLOTS.map(slot => ({
    key: slot.key,
    label: slot.label,
    start: attendanceSlotTime(slot.startMinute),
    end: attendanceSlotTime(slot.endMinute),
  }))
}

async function saveSlots() {
  const payload = slotDraft.value.map(slot => ({
    key: slot.key,
    label: slot.label.trim(),
    startMinute: parseSlotTime(slot.start, false),
    endMinute: parseSlotTime(slot.end, true),
  }))
  const validation = validateAttendanceSlots(payload)
  if (!validation.ok) {
    ElMessage.error(validation.error)
    return
  }

  savingSlots.value = true
  try {
    await $fetch('/api/admin/settings', {
      method: 'PATCH',
      body: { attendanceSlots: validation.slots },
    })
    ElMessage.success('考勤时段已保存')
    slotEditorVisible.value = false
    await refreshSheet()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '保存考勤时段失败'))
  } finally {
    savingSlots.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-head events-head">
      <div>
        <h1>考勤表</h1>
        <p class="muted">
          按在册人员查看各时段到场情况；时段可自定义，默认紧凑视图，方便一次看很多人
          <span v-if="isTodayView && sheetView?.generatedAt"> · 更新于 {{ formatDateTime(sheetView.generatedAt) }}</span>
          <span v-if="refreshing" class="refreshing-hint">· 更新中…</span>
          <span v-else-if="isTodayView">· {{ countdown }} 秒后自动刷新</span>
        </p>
      </div>
      <div class="events-head-actions">
        <button class="btn btn-sm" type="button" @click="openSlotEditor">时段设置</button>
        <NuxtLink to="/admin/events" class="btn btn-sm">← 打卡看板</NuxtLink>
      </div>
    </header>

    <div v-if="isTodayView" class="refresh-progress refresh-progress--standalone" :class="{ 'is-refreshing': refreshing }">
      <span :key="refreshCycle" />
    </div>

    <div class="card" :class="{ 'just-updated': justUpdated }">
      <p v-if="sheetError && !sheetView" class="error">加载失败：{{ apiErrorMessage(sheetError) }}</p>

      <AttendanceSheet
        v-model:date="sheetDate"
        v-model:department="sheetDepartment"
        v-model:work-start="sheetWorkStart"
        :sheet="sheetView"
        :today="todayKey"
        :loading="sheetPending"
        @refresh="refreshSheet()"
      />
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

    <el-dialog v-model="slotEditorVisible" title="考勤时段设置" width="620px" :close-on-click-modal="false">
      <p class="muted slot-tip">
        按东八区时间，可留间隔但不能重叠；「上班时间」作用于第一个时段的应到时间。
      </p>
      <div class="slot-editor">
        <div class="slot-row slot-row-head">
          <span>名称</span>
          <span>开始</span>
          <span>结束</span>
          <span />
        </div>
        <div v-for="(slot, index) in slotDraft" :key="slot.key || index" class="slot-row">
          <input
            v-model="slot.label"
            class="input"
            :maxlength="ATTENDANCE_SLOT_LABEL_MAX"
            placeholder="例如：上午"
          />
          <input v-model="slot.start" class="input mono" inputmode="numeric" placeholder="09:00" />
          <input v-model="slot.end" class="input mono" inputmode="numeric" placeholder="12:00 或 24:00" />
          <button class="btn btn-sm btn-danger" type="button" :disabled="slotDraft.length <= 1" @click="removeSlot(index)">
            删除
          </button>
        </div>
      </div>
      <div class="slot-actions">
        <button
          class="btn btn-sm"
          type="button"
          :disabled="slotDraft.length >= ATTENDANCE_SLOT_LIMIT || lastSlotAtEnd"
          @click="addSlot"
        >
          添加时段
        </button>
        <button class="btn btn-sm" type="button" @click="resetSlots">恢复默认</button>
        <span class="muted">最多 {{ ATTENDANCE_SLOT_LIMIT }} 个时段</span>
      </div>
      <template #footer>
        <el-button @click="slotEditorVisible = false">取消</el-button>
        <el-button type="primary" :loading="savingSlots" @click="saveSlots">保存</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.events-head {
  margin-bottom: 10px;
}

.card {
  padding: 10px 12px;
  margin-bottom: 8px;
}

.card .error {
  margin-top: 0;
  margin-bottom: 8px;
}

.slot-tip {
  margin-bottom: 10px;
  font-size: 12px;
}

.slot-editor {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.slot-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 110px 130px 64px;
  align-items: center;
  gap: 8px;
}

.slot-row-head {
  color: var(--muted);
  font-size: 12px;
  padding: 0 8px;
}

.slot-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

@media (max-width: 640px) {
  .slot-row {
    grid-template-columns: 1fr 1fr;
  }

  .slot-row-head {
    display: none;
  }
}

/* 自动刷新（与概览页同一套设计）：进度条、更新中提示、成功闪烁 */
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

.card.just-updated {
  animation: sheet-flash 0.9s ease;
}

@keyframes sheet-flash {
  0% { box-shadow: 0 0 0 2px var(--el-color-primary-light-5, #79bbff); }
  100% { box-shadow: 0 0 0 0 transparent; }
}

.refresh-dialog-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.6;
}
</style>
