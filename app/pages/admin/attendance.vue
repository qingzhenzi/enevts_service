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
        <p class="muted">按在册人员查看各时段到场情况；时段可自定义，默认紧凑视图，方便一次看很多人</p>
      </div>
      <div class="events-head-actions">
        <button class="btn btn-sm" type="button" @click="openSlotEditor">时段设置</button>
        <NuxtLink to="/admin/events" class="btn btn-sm">← 打卡看板</NuxtLink>
      </div>
    </header>

    <div class="card">
      <p v-if="sheetError" class="error">加载失败：{{ apiErrorMessage(sheetError) }}</p>

      <AttendanceSheet
        v-model:date="sheetDate"
        v-model:department="sheetDepartment"
        v-model:work-start="sheetWorkStart"
        :sheet="sheet"
        :today="todayKey"
        :loading="sheetPending"
        @refresh="refreshSheet()"
      />
    </div>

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
</style>
