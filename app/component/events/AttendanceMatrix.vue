<script setup lang="ts">
interface MatrixCell {
  count: number
  inCount: number
  outCount: number
  firstAtTime: string
  lastAtTime: string
  firstInTime: string | null
  lastOutTime: string | null
  lastDirection: string
  state: string
  inside: boolean
}

interface MatrixPerson {
  id: number
  uid: string
  name: string
  department: string | null
  presenceDays: number
  arrivalDays: number
  totalEvents: number
  lastAt: string | null
  cells: Array<MatrixCell | null>
}

const props = defineProps<{
  days: string[]
  people: MatrixPerson[]
  today: string
  totalPeople?: number
  truncatedPeople?: number
  loading?: boolean
  exitEnabled?: boolean
}>()

const weekdayShort = ['日', '一', '二', '三', '四', '五', '六']

function weekday(date: string) {
  return weekdayShort[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? ''
}

function isWeekend(date: string) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return day === 0 || day === 6
}

function cellClass(cell: MatrixCell | null, date: string) {
  const exitEnabled = props.exitEnabled !== false
  return {
    'is-empty': !cell,
    'is-weekend': isWeekend(date),
    'is-today': date === props.today,
    'is-inside': exitEnabled && cell?.state === 'inside',
    // 不启用离场时，所有有打卡的日期都按“已签到”展示，不再区分在场/未签退。
    'is-left': exitEnabled ? cell?.state === 'left' : Boolean(cell),
    'is-missing': exitEnabled && cell?.state === 'missing-out',
    'is-unknown': exitEnabled && cell?.state === 'unknown',
    'is-dense': Boolean(cell && cell.count >= 4),
  }
}

function cellText(cell: MatrixCell | null) {
  if (!cell) return ''
  return cell.firstInTime || cell.firstAtTime
}

function cellTooltip(cell: MatrixCell | null, date: string) {
  const dateLabel = `${date} 周${weekday(date)}`
  if (!cell) return `${dateLabel}：未打卡`
  if (props.exitEnabled === false) {
    const parts = [dateLabel]
    parts.push(`签到 ${cell.firstInTime || cell.firstAtTime}`)
    if (cell.lastAtTime !== cell.firstAtTime) parts.push(`最后 ${cell.lastAtTime}`)
    parts.push(`${cell.count} 次打卡`)
    parts.push('已签到')
    return parts.join(' · ')
  }
  const parts = [dateLabel]
  if (cell.firstInTime) parts.push(`进入 ${cell.firstInTime}`)
  else parts.push(`首次 ${cell.firstAtTime}`)
  if (cell.lastOutTime) parts.push(`离开 ${cell.lastOutTime}`)
  if (cell.lastAtTime !== cell.firstAtTime) parts.push(`最后 ${cell.lastAtTime}`)
  parts.push(`${cell.count} 次打卡`)
  if (cell.state === 'inside') parts.push('当前在场')
  if (cell.state === 'missing-out') parts.push('未签退')
  return parts.join(' · ')
}

function personSummary(person: MatrixPerson) {
  return `出勤 ${person.presenceDays} 天 · ${person.totalEvents} 次`
}

const scrollRef = ref<HTMLElement | null>(null)

function scrollToLatest() {
  nextTick(() => {
    if (scrollRef.value) scrollRef.value.scrollLeft = scrollRef.value.scrollWidth
  })
}

onMounted(scrollToLatest)
watch(() => [props.days, props.people], scrollToLatest)

const gridStyle = computed(() => ({
  gridTemplateColumns: `148px repeat(${Math.max(1, props.days.length)}, minmax(var(--matrix-cell-min, 26px), 1fr))`,
}))
</script>

<template>
  <div class="matrix-wrap" :class="{ 'is-loading': loading }">
    <div v-if="people.length" ref="scrollRef" class="matrix-scroll">
      <div class="matrix" :style="gridStyle">
        <div class="matrix-corner">人员</div>
        <div
          v-for="date in days"
          :key="date"
          class="matrix-day"
          :class="{ 'is-today': date === today, 'is-weekend': isWeekend(date) }"
        >
          <span class="matrix-day-num">{{ Number(date.slice(5, 7)) }}/{{ Number(date.slice(8, 10)) }}</span>
          <span class="matrix-day-wd">{{ weekday(date) }}</span>
        </div>

        <template v-for="person in people" :key="person.id">
          <div class="matrix-person" :title="`${person.name} · ${person.uid}`">
            <div class="matrix-person-name">{{ person.name }}</div>
            <div class="matrix-person-sub">
              <span>{{ person.department || '未分组' }}</span>
              <span>{{ personSummary(person) }}</span>
            </div>
          </div>
          <div
            v-for="(cell, index) in person.cells"
            :key="`${person.id}-${days[index]}`"
            class="matrix-cell"
            :class="cellClass(cell, days[index] || '')"
            :title="cellTooltip(cell, days[index] || '')"
          >
            <span v-if="cell" class="matrix-time">{{ cellText(cell) }}</span>
          </div>
        </template>
      </div>
    </div>

    <div v-else class="empty">
      这个时间窗口内还没有人员打卡。
    </div>

    <p v-if="people.length" class="matrix-hint muted">左右滑动查看全部日期</p>

    <p v-if="truncatedPeople" class="matrix-note muted">
      仅显示最近活跃的 {{ people.length }} 人，另有 {{ truncatedPeople }} 人未展示。
    </p>
  </div>
</template>

<style scoped>
.matrix-corner,
.matrix-person {
  padding: 3px 6px;
}

.matrix-day {
  padding: 3px 0;
}

.matrix-cell {
  min-height: 28px;
}

.matrix-person-name {
  line-height: 1.25;
}

.matrix-person-sub {
  gap: 4px;
  line-height: 1.2;
}

.matrix-time {
  transform: scale(0.9);
}

.matrix-scroll {
  padding-bottom: 2px;
}

.matrix-hint {
  margin-bottom: 4px;
}

.matrix-note {
  margin-top: 4px;
}

.empty {
  padding: 18px;
}
</style>
