<script setup lang="ts">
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

const { data: sheet, pending: sheetPending, error: sheetError } = await useAsyncData(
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
</script>

<template>
  <section>
    <header class="page-head events-head">
      <div>
        <h1>考勤表</h1>
        <p class="muted">按在册人员查看上午 / 中午 / 下午到场情况；默认紧凑视图，方便一次看很多人</p>
      </div>
      <div class="events-head-actions">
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
      />
    </div>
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
</style>
