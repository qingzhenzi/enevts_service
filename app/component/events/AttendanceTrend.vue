<script setup lang="ts">
const props = defineProps<{
  trend: Array<{
    date: string
    persons: number
    events: number
    inCount: number
    outCount: number
  }>
  loading?: boolean
  exitEnabled?: boolean
}>()

function dayOut(day: { outCount: number }) {
  return props.exitEnabled === false ? 0 : day.outCount
}

function dayTotal(day: { inCount: number, outCount: number }) {
  return day.inCount + dayOut(day)
}

const maxTotal = computed(() => Math.max(1, ...props.trend.map(day => dayTotal(day))))
const totalPunches = computed(() => props.trend.reduce((sum, day) => sum + dayTotal(day), 0))
const activeDays = computed(() => props.trend.filter(day => dayTotal(day) > 0).length)

function weekdayLabel(date: string) {
  return ['日', '一', '二', '三', '四', '五', '六'][new Date(`${date}T00:00:00Z`).getUTCDay()] ?? ''
}

function isWeekend(date: string) {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return day === 0 || day === 6
}

function dateLabel(date: string) {
  return `${Number(date.slice(5, 7))}/${Number(date.slice(8, 10))}`
}

function barHeight(day: { inCount: number, outCount: number }) {
  const total = dayTotal(day)
  return total > 0 ? `${(total / maxTotal.value) * 100}%` : '0%'
}

function segmentHeight(value: number, day: { inCount: number, outCount: number }) {
  const total = dayTotal(day)
  return total > 0 ? `${(value / total) * 100}%` : '0%'
}

function tooltip(day: { date: string, persons: number, events: number, inCount: number, outCount: number }) {
  const base = `${day.date} 周${weekdayLabel(day.date)}`
  if (!day.events) return `${base}：没有打卡`
  if (props.exitEnabled === false) {
    return day.inCount
      ? `${base}：${day.persons} 人 · ${day.inCount} 次签到`
      : `${base}：无签到`
  }
  return `${base}：${day.persons} 人 · ${day.events} 次（进入 ${day.inCount} / 离开 ${day.outCount}）`
}
</script>

<template>
  <div class="trend" :class="{ 'is-loading': loading }">
    <div v-if="trend.length" class="trend-plot">
      <div
        v-for="(day, index) in trend"
        :key="day.date"
        class="trend-col"
        :class="{ 'is-weekend': isWeekend(day.date) }"
        :title="tooltip(day)"
      >
        <div v-if="dayTotal(day)" class="trend-bar" :style="{ height: barHeight(day) }">
          <span
            v-if="exitEnabled !== false && day.outCount"
            class="trend-seg is-out"
            :style="{ height: segmentHeight(day.outCount, day) }"
          />
          <span
            v-if="day.inCount"
            class="trend-seg is-in"
            :style="{ height: segmentHeight(day.inCount, day) }"
          />
        </div>
        <span v-else class="trend-empty-slot" />
        <span class="trend-x">
          {{ index % 5 === 0 || index === trend.length - 1 ? dateLabel(day.date) : '' }}
        </span>
      </div>
    </div>

    <div v-else class="empty trend-empty">
      这个时间窗口内还没有打卡数据。
    </div>

    <div v-if="trend.length" class="trend-foot">
      <span class="muted">{{ activeDays }} 天有记录 · 合计 {{ totalPunches }} 次</span>
      <span class="trend-legend">
        <span class="legend-item"><i class="dot is-in" /> {{ exitEnabled === false ? '签到' : '进入' }}</span>
        <span v-if="exitEnabled !== false" class="legend-item"><i class="dot is-out" /> 离开</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.trend-plot {
  height: 120px;
  padding: 6px 2px 0;
}

.trend-foot {
  margin-top: 6px;
}

.trend-empty {
  margin: 4px 0;
}

@media (max-width: 560px) {
  .trend-plot {
    height: 100px;
    gap: 1px;
  }
}
</style>
