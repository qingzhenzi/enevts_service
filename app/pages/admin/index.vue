<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '概览 · Enevts Admin' })

const requestFetch = useRequestFetch()

const { data: devicesData, error: devicesError } = await useAsyncData(
  'admin-overview-devices',
  () => requestFetch<any>('/api/admin/devices', { query: { limit: 1 } }),
)
const { data: insights, error: insightsError } = await useAsyncData(
  'admin-overview-insights',
  () => requestFetch<any>('/api/admin/events/insights'),
)
const { data: recentData, error: recentError } = await useAsyncData(
  'admin-overview-recent',
  () => requestFetch<any>('/api/admin/events', { query: { limit: 8 } }),
)

const summary = computed(() => devicesData.value?.summary ?? { total: 0, online: 0, offline: 0, disabled: 0 })
const today = computed(() => insights.value?.today ?? { date: '', events: 0, uniquePersons: 0, inside: 0, left: 0 })
const month = computed(() => insights.value?.month ?? { uniquePersons: 0, activeDays: 0 })
const recent = computed(() => recentData.value?.items ?? [])

const directionLabel: Record<string, string> = { in: '进入', out: '离开' }

const deviceStates = computed(() => [
  { key: 'online', label: '在线', count: summary.value.online, cls: 'status-ok' },
  { key: 'offline', label: '离线', count: summary.value.offline, cls: 'status-off' },
  { key: 'disabled', label: '禁用', count: summary.value.disabled, cls: 'status-danger' },
])

const loadError = computed(() => devicesError.value || insightsError.value || recentError.value)
</script>

<template>
  <div>
    <div class="page-head">
      <div>
        <h1>概览</h1>
        <p class="muted">今日 {{ today.date }}</p>
      </div>
    </div>

    <p v-if="loadError" class="error">概览数据加载失败，请刷新重试。</p>

    <div class="kpi-grid">
      <NuxtLink class="kpi kpi-ok" to="/admin/devices">
        <div class="kpi-label">设备在线</div>
        <div class="kpi-value">{{ summary.online }}<small>/ {{ summary.total }}</small></div>
        <div class="kpi-sub">离线 {{ summary.offline }} · 禁用 {{ summary.disabled }}</div>
      </NuxtLink>
      <NuxtLink class="kpi kpi-accent" to="/admin/events">
        <div class="kpi-label">今日打卡</div>
        <div class="kpi-value">{{ today.events }}<small>次</small></div>
        <div class="kpi-sub">今日已离场 {{ today.left }} 人</div>
      </NuxtLink>
      <NuxtLink class="kpi" to="/admin/attendance">
        <div class="kpi-label">今日在场</div>
        <div class="kpi-value">{{ today.inside }}<small>人</small></div>
        <div class="kpi-sub">今日到访 {{ today.uniquePersons }} 人</div>
      </NuxtLink>
      <NuxtLink class="kpi kpi-warn" to="/admin/attendance">
        <div class="kpi-label">本月到访</div>
        <div class="kpi-value">{{ month.uniquePersons }}<small>人</small></div>
        <div class="kpi-sub">有记录 {{ month.activeDays }} 天</div>
      </NuxtLink>
    </div>

    <div class="overview-grid">
      <section class="card">
        <div class="card-head">
          <div>
            <h2>最近打卡</h2>
          </div>
          <NuxtLink class="btn btn-sm" to="/admin/events">打卡看板</NuxtLink>
        </div>
        <div class="table-wrap">
          <table class="table table-sm">
            <thead>
              <tr>
                <th>时间</th>
                <th>人员</th>
                <th>设备</th>
                <th>方向</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="item in recent" :key="item.id">
                <td class="mono">{{ formatDateTime(item.occurredAt) }}</td>
                <td>{{ item.person?.name ?? '—' }}</td>
                <td>{{ item.device?.name ?? '—' }}</td>
                <td>{{ item.direction ? directionLabel[item.direction] ?? item.direction : '—' }}</td>
              </tr>
              <tr v-if="!recent.length">
                <td colspan="4" class="muted">暂无打卡记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h2>设备状态</h2>
          </div>
          <NuxtLink class="btn btn-sm" to="/admin/devices">全部设备</NuxtLink>
        </div>
        <ul class="state-list">
          <li v-for="state in deviceStates" :key="state.key">
            <span class="status" :class="state.cls">{{ state.label }}</span>
            <strong>{{ state.count }}</strong>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.overview-grid {
  display: grid;
  grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
  gap: 10px;
  align-items: start;
}

.state-list {
  list-style: none;
  margin: 0;
  padding: 0;
}

.state-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 0;
  border-bottom: 1px solid var(--border);
}

.state-list li:last-child {
  border-bottom: 0;
}

@media (max-width: 1100px) {
  .overview-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
</style>
