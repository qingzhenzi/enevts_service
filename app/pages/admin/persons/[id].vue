<script setup lang="ts">
definePageMeta({ layout: 'admin' })

const route = useRoute()
const id = Number(route.params.id)
if (!Number.isInteger(id) || id <= 0) {
  throw createError({ statusCode: 404, message: '人员不存在' })
}

const requestFetch = useRequestFetch()

const { data: summary, error: summaryError, refresh: refreshSummary } = await useAsyncData(
  `admin-person-summary-${id}`,
  () => requestFetch<any>(`/api/admin/persons/${id}/summary`, { query: { days: 30 } }),
)

const person = computed(() => summary.value?.person ?? null)
useHead(() => ({
  title: person.value ? `${person.value.name} · 打卡记录` : '人员打卡记录',
}))

const page = ref(1)
const limit = 20

const { data: events, pending, refresh: refreshEvents } = await useAsyncData(
  `admin-person-events-${id}`,
  () => requestFetch<any>('/api/admin/events', {
    query: { personId: id, limit, offset: (page.value - 1) * limit },
  }),
  { watch: [page] },
)

const total = computed(() => Number(events.value?.total ?? 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))
const maxDaily = computed(() => Math.max(1, ...(summary.value?.daily ?? []).map((day: any) => day.count)))

const expandedId = ref<number | null>(null)
const actionError = ref('')

function toggleMeta(eventId: number) {
  expandedId.value = expandedId.value === eventId ? null : eventId
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

function directionLabel(value?: string | null) {
  if (value === 'in') return '进入'
  if (value === 'out') return '离开'
  return '—'
}

function directionClass(value?: string | null) {
  if (value === 'in') return 'badge-ok'
  if (value === 'out') return 'badge-warn'
  return 'badge-muted'
}

function statusLabel(status?: string | null) {
  if (status === 'archived') return '已归档'
  if (status === 'disabled') return '停用'
  return '在册'
}

function statusClass(status?: string | null) {
  if (status === 'archived') return 'badge-warn'
  if (status === 'disabled') return 'badge-muted'
  return 'badge-ok'
}

async function toggleArchive() {
  if (!person.value) return
  const archived = person.value.status === 'archived'
  const next = archived ? 'active' : 'archived'
  const verb = archived ? '恢复' : '归档'

  if (!confirm(`${verb}人员「${person.value.name}」？归档后设备上报会被拒绝，但历史记录保留。`)) return

  actionError.value = ''
  try {
    await $fetch(`/api/admin/persons/${id}`, {
      method: 'PATCH',
      body: { status: next },
    })
    await refreshSummary()
    await refreshEvents()
  } catch (err) {
    actionError.value = apiErrorMessage(err, `${verb}失败`)
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <p class="muted"><NuxtLink to="/admin/persons">← 人员库</NuxtLink></p>
        <h1>{{ person?.name || '人员' }}</h1>
        <p class="muted" v-if="person">
          <span class="mono">{{ person.code }}</span>
          ·
          <span class="mono">{{ person.uid }}</span>
          · {{ person.department || '未设置部门' }}
        </p>
      </div>
      <div v-if="person" class="actions">
        <span class="badge" :class="statusClass(person.status)">{{ statusLabel(person.status) }}</span>
        <button
          class="btn btn-sm"
          :class="{ 'btn-danger': person.status !== 'archived' }"
          type="button"
          @click="toggleArchive"
        >
          {{ person.status === 'archived' ? '恢复' : '归档' }}
        </button>
      </div>
    </header>

    <p v-if="summaryError" class="error">加载失败：{{ apiErrorMessage(summaryError) }}</p>
    <p v-if="actionError" class="error">{{ actionError }}</p>

    <template v-if="summary">
      <div class="card">
        <div class="stat-grid">
          <div class="stat">
            <span>全部打卡</span>
            <strong>{{ summary.totals.allTime }}</strong>
          </div>
          <div class="stat">
            <span>近 {{ summary.window.days }} 天</span>
            <strong>{{ summary.totals.inWindow }}</strong>
          </div>
          <div class="stat">
            <span>今日</span>
            <strong>{{ summary.totals.today }}</strong>
          </div>
          <div class="stat">
            <span>近 {{ summary.window.days }} 天进入 / 离开</span>
            <strong>{{ summary.totals.direction.in }} / {{ summary.totals.direction.out }}</strong>
          </div>
        </div>
        <p class="muted" style="margin-top: 12px;">
          窗口内首次：{{ formatDateTime(summary.firstAt) }} ·
          最近：{{ formatDateTime(summary.lastAt) }} ·
          创建：{{ formatDateTime(person?.createdAt) }}
        </p>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin: 0;">近 30 天打卡分布</h2>
          <span class="muted">按东八区日期统计</span>
        </div>
        <div class="person-chart">
          <div
            v-for="(day, index) in summary.daily"
            :key="day.date"
            class="chart-col"
            :title="`${day.date}：${day.count} 次（进入 ${day.in} / 离开 ${day.out}）`"
          >
            <div class="chart-bar" :style="{ height: `${(day.count / maxDaily) * 100}%` }" />
            <span v-if="index % 5 === 0 || index === summary.daily.length - 1" class="chart-label">
              {{ day.date.slice(5) }}
            </span>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="toolbar">
          <h2 style="margin: 0;">打卡记录</h2>
          <span class="muted">{{ total }} 条</span>
        </div>

        <div class="table-wrap">
          <table class="table">
            <thead>
              <tr>
                <th>记录 ID</th>
                <th>打卡时间</th>
                <th>方向</th>
                <th>设备</th>
                <th>clientEventId</th>
                <th>接收时间</th>
                <th>Meta</th>
              </tr>
            </thead>
            <tbody>
              <template v-for="item in events?.items ?? []" :key="item.id">
                <tr>
                  <td class="mono muted">{{ item.id }}</td>
                  <td><span class="strong">{{ formatDateTime(item.occurredAt) }}</span></td>
                  <td>
                    <span class="badge" :class="directionClass(item.direction)">
                      {{ directionLabel(item.direction) }}
                    </span>
                  </td>
                  <td>
                    <div>{{ item.device.name }}</div>
                    <div class="muted mono">{{ item.device.publicId }}</div>
                  </td>
                  <td class="mono muted">{{ item.clientEventId || '—' }}</td>
                  <td class="muted">{{ formatDateTime(item.receivedAt) }}</td>
                  <td>
                    <button class="btn btn-sm" type="button" @click="toggleMeta(item.id)">
                      {{ expandedId === item.id ? '收起' : '查看' }}
                    </button>
                  </td>
                </tr>
                <tr v-if="expandedId === item.id" class="detail-row">
                  <td colspan="7">
                    <pre class="meta-json">{{ item.meta ? JSON.stringify(item.meta, null, 2) : '（没有 meta）' }}</pre>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>

        <div v-if="!pending && !(events?.items?.length)" class="empty">还没有打卡记录。</div>

        <div class="pagination">
          <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
          <span class="muted">{{ page }} / {{ pages }}</span>
          <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
        </div>
      </div>
    </template>
  </section>
</template>
