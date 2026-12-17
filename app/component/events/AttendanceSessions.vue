<script setup lang="ts">
interface SessionPerson {
  id: number
  uid: string
  name: string
  department: string | null
}

interface SessionDevice {
  id: number
  name: string
  publicId: string
}

interface SessionPunch {
  id: number
  occurredAt: string
  time: string
  direction: string
  device: SessionDevice
  clientEventId: string | null
  sourceIp: string | null
  meta: Record<string, unknown> | null
}

interface SessionItem {
  key: string
  date: string
  person: SessionPerson
  firstAt: string | null
  lastAt: string | null
  firstIn: string | null
  lastOut: string | null
  firstAtTime: string
  lastAtTime: string
  firstInTime: string | null
  lastOutTime: string | null
  count: number
  inCount: number
  outCount: number
  unknownCount: number
  lastDirection: string
  state: string
  inside: boolean
  spanSeconds: number
  workSeconds: number | null
  devices: SessionDevice[]
  punches: SessionPunch[]
}

const props = defineProps<{
  items: SessionItem[]
  today: string
  loading?: boolean
  total: number
  page: number
  pages: number
  exitEnabled?: boolean
}>()

const emit = defineEmits<{
  (e: 'page', page: number): void
}>()

const openKey = ref<string | null>(null)
const metaId = ref<number | null>(null)

const groups = computed(() => {
  const map = new Map<string, { date: string, sessions: SessionItem[], persons: number, events: number }>()
  for (const item of props.items) {
    let group = map.get(item.date)
    if (!group) {
      group = { date: item.date, sessions: [], persons: 0, events: 0 }
      map.set(item.date, group)
    }
    group.sessions.push(item)
    group.persons += 1
    group.events += item.count
  }
  return [...map.values()]
})

const weekdayLabels = ['日', '一', '二', '三', '四', '五', '六']

function weekday(date: string) {
  return weekdayLabels[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? ''
}

function dayLabel(date: string) {
  return `${Number(date.slice(5, 7))}月${Number(date.slice(8, 10))}日`
}

function toggle(key: string) {
  openKey.value = openKey.value === key ? null : key
  metaId.value = null
}

function toggleMeta(id: number) {
  metaId.value = metaId.value === id ? null : id
}

function directionLabel(value?: string | null) {
  if (value === 'in') return '进入'
  if (value === 'out') return '离开'
  return '未知'
}

function directionClass(value?: string | null) {
  if (value === 'in') return 'badge-ok'
  if (value === 'out') return 'badge-warn'
  return 'badge-muted'
}

function stateLabel(state: string) {
  if (props.exitEnabled === false) {
    if (state === 'unknown') return '记录不全'
    return state === 'inside' || state === 'missing-out' || state === 'left' ? '已签到' : '记录不全'
  }
  if (state === 'inside') return '在场'
  if (state === 'missing-out') return '未签退'
  if (state === 'left') return '已离开'
  return '记录不全'
}

function stateClass(state: string) {
  if (props.exitEnabled === false) {
    return state === 'unknown' || !state ? 'badge-muted' : 'badge-ok'
  }
  if (state === 'inside') return 'badge-ok'
  if (state === 'missing-out') return 'badge-warn'
  if (state === 'left') return 'badge-muted'
  return 'badge-muted'
}

function entryTime(session: SessionItem) {
  return session.firstInTime || session.firstAtTime || '—'
}

function exitTime(session: SessionItem) {
  if (props.exitEnabled === false) return '不支持'
  if (session.lastOutTime) return session.lastOutTime
  if (session.state === 'inside') return '进行中'
  if (session.state === 'missing-out') return '未签退'
  return '—'
}

function durationText(session: SessionItem) {
  if (props.exitEnabled === false) return '—'
  if (session.workSeconds == null) {
    return session.state === 'inside' ? '进行中' : '—'
  }
  return formatDuration(session.workSeconds)
}

function deviceText(session: SessionItem) {
  const first = session.devices[0]
  if (!first) return '—'
  const more = session.devices.length - 1
  return more > 0 ? `${first.name} +${more}` : first.name
}

function goPage(next: number) {
  emit('page', next)
}
</script>

<template>
  <div class="sessions" :class="{ 'is-loading': loading }">
    <div v-if="groups.length" class="table-wrap session-table-wrap">
      <table class="table session-table">
        <thead>
          <tr>
            <th>人员</th>
            <th>{{ exitEnabled === false ? '签到' : '进场' }}</th>
            <th>离场</th>
            <th>在场时长</th>
            <th>打卡</th>
            <th>设备</th>
            <th>状态</th>
            <th class="session-toggle-col"></th>
          </tr>
        </thead>
        <tbody>
          <template v-for="group in groups" :key="group.date">
            <tr class="day-row">
              <td colspan="8">
                <span class="day-title">{{ dayLabel(group.date) }}</span>
                <span class="day-week">周{{ weekday(group.date) }}</span>
                <span v-if="group.date === today" class="badge badge-ok day-today">今天</span>
                <span class="day-stats">{{ group.persons }} 人 · {{ group.events }} 次打卡</span>
              </td>
            </tr>
            <template v-for="session in group.sessions" :key="session.key">
              <tr>
                <td class="session-person">
                  <div class="person-name">
                    {{ session.person.name }}
                    <span class="mono muted">{{ session.person.uid }}</span>
                  </div>
                  <div class="person-meta">{{ session.person.department || '未分组' }}</div>
                </td>
                <td class="mono">{{ entryTime(session) }}</td>
                <td class="mono">{{ exitTime(session) }}</td>
                <td>{{ durationText(session) }}</td>
                <td>
                  <span class="strong">{{ session.count }}</span>
                  <span class="muted"> 次</span>
                  <span v-if="session.inCount || session.outCount" class="session-breakdown">
                    <template v-if="exitEnabled === false">{{ session.inCount }} 次签到</template>
                    <template v-else>{{ session.inCount }} 进 / {{ session.outCount }} 出</template>
                  </span>
                </td>
                <td class="session-device">{{ deviceText(session) }}</td>
                <td>
                  <span class="badge" :class="stateClass(session.state)">{{ stateLabel(session.state) }}</span>
                </td>
                <td class="session-toggle-col">
                  <button class="btn btn-sm" type="button" @click="toggle(session.key)">
                    {{ openKey === session.key ? '收起' : '详情' }}
                  </button>
                </td>
              </tr>
              <tr v-if="openKey === session.key" class="punch-row">
                <td colspan="8">
                  <div class="punch-wrap">
                    <div class="punch-head muted">
                      原始打卡 {{ session.punches.length }} 条 · 首次 {{ session.firstAtTime }} · 最后 {{ session.lastAtTime }}
                    </div>
                    <div class="punch-list">
                      <div v-for="punch in session.punches" :key="punch.id" class="punch">
                        <span class="punch-time">{{ punch.time }}</span>
                        <span class="badge" :class="directionClass(punch.direction)">
                          {{ directionLabel(punch.direction) }}
                        </span>
                        <span class="punch-device">{{ punch.device.name }}</span>
                        <span class="muted mono">{{ punch.clientEventId || '—' }}</span>
                        <span class="muted punch-ip">{{ punch.sourceIp || '—' }}</span>
                        <button
                          v-if="punch.meta"
                          class="btn btn-sm"
                          type="button"
                          @click="toggleMeta(punch.id)"
                        >
                          {{ metaId === punch.id ? '收起 Meta' : 'Meta' }}
                        </button>
                      </div>
                      <pre v-if="metaId" class="meta-json">{{ JSON.stringify(session.punches.find(item => item.id === metaId)?.meta, null, 2) }}</pre>
                    </div>
                  </div>
                </td>
              </tr>
            </template>
          </template>
        </tbody>
      </table>
    </div>

    <div v-if="groups.length" class="session-cards">
      <section v-for="group in groups" :key="group.date" class="session-day">
        <div class="session-day-head">
          <div class="session-day-title">
            <span class="day-title">{{ dayLabel(group.date) }}</span>
            <span class="day-week">周{{ weekday(group.date) }}</span>
            <span v-if="group.date === today" class="badge badge-ok day-today">今天</span>
          </div>
          <span class="muted">{{ group.persons }} 人 · {{ group.events }} 次</span>
        </div>

        <article v-for="session in group.sessions" :key="session.key" class="session-card">
          <div class="session-card-head">
            <div class="session-card-person">
              <span class="person-name">{{ session.person.name }}</span>
              <span class="mono muted">{{ session.person.uid }}</span>
              <span class="person-meta">{{ session.person.department || '未分组' }}</span>
            </div>
            <span class="badge" :class="stateClass(session.state)">{{ stateLabel(session.state) }}</span>
          </div>

          <div class="session-card-times">
            <div><span>进场</span><strong>{{ entryTime(session) }}</strong></div>
            <div><span>离场</span><strong>{{ exitTime(session) }}</strong></div>
            <div><span>时长</span><strong>{{ durationText(session) }}</strong></div>
          </div>

          <div class="session-card-foot">
            <span class="muted">
              {{ deviceText(session) }} · {{ session.count }} 次
              <template v-if="session.inCount || session.outCount">（{{ session.inCount }} 进 / {{ session.outCount }} 出）</template>
            </span>
            <button class="btn btn-sm" type="button" @click="toggle(session.key)">
              {{ openKey === session.key ? '收起' : '详情' }}
            </button>
          </div>

          <div v-if="openKey === session.key" class="session-card-detail">
            <div class="punch-head muted">
              原始打卡 {{ session.punches.length }} 条 · 首次 {{ session.firstAtTime }} · 最后 {{ session.lastAtTime }}
            </div>
            <div class="punch-list">
              <div v-for="punch in session.punches" :key="punch.id" class="punch">
                <span class="punch-time">{{ punch.time }}</span>
                <span class="badge" :class="directionClass(punch.direction)">
                  {{ directionLabel(punch.direction) }}
                </span>
                <span class="punch-device">{{ punch.device.name }}</span>
                <span class="muted mono">{{ punch.clientEventId || '—' }}</span>
                <button
                  v-if="punch.meta"
                  class="btn btn-sm"
                  type="button"
                  @click="toggleMeta(punch.id)"
                >
                  {{ metaId === punch.id ? '收起 Meta' : 'Meta' }}
                </button>
              </div>
              <pre v-if="metaId" class="meta-json">{{ JSON.stringify(session.punches.find(item => item.id === metaId)?.meta, null, 2) }}</pre>
            </div>
          </div>
        </article>
      </section>
    </div>

    <div v-if="!groups.length" class="empty">
      所选时间范围内没有打卡记录。
    </div>

    <div class="pagination">
      <span class="muted">共 {{ total }} 组 · 第 {{ page }} / {{ pages }} 页</span>
      <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
      <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
    </div>
  </div>
</template>

<style scoped>
.session-table {
  min-width: 700px;
  line-height: 1.35;
}

.session-table th,
.session-table td {
  padding: 5px 8px;
}

.session-person {
  min-width: 132px;
}

.session-device {
  max-width: 130px;
}

.session-toggle-col {
  width: 50px;
}

.day-row td {
  padding: 5px 8px;
}

.punch-row td {
  padding: 0 8px 6px;
}

.punch-wrap {
  margin-left: 6px;
  padding: 6px 8px;
}

.punch-head {
  margin-bottom: 4px;
}

.punch {
  gap: 8px;
}

.punch-list {
  gap: 3px;
}

.session-cards {
  gap: 8px;
}

.session-day {
  gap: 6px;
}

.session-card {
  padding: 8px 10px;
}

.session-card-times {
  gap: 6px;
  margin-top: 6px;
  padding: 6px 0;
}

.session-card-foot {
  margin-top: 6px;
}

.session-card-detail {
  margin-top: 6px;
  padding-top: 6px;
}

.session-card-detail .punch-list {
  padding-left: 6px;
}

.pagination {
  gap: 8px;
}

.empty {
  padding: 18px;
}
</style>
