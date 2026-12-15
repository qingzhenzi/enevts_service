<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'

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
const maxDaily = computed(() => Math.max(1, ...(summary.value?.daily ?? []).map((day: any) => day.count)))

function goPage(next: number) {
  page.value = next
}

function directionLabel(value?: string | null) {
  if (value === 'in') return '进入'
  if (value === 'out') return '离开'
  return '—'
}

function directionTagType(value?: string | null) {
  if (value === 'in') return 'success'
  if (value === 'out') return 'warning'
  return 'info'
}

function statusLabel(status?: string | null) {
  if (status === 'archived') return '已归档'
  if (status === 'disabled') return '停用'
  return '在册'
}

function statusTagType(status?: string | null) {
  if (status === 'archived') return 'warning'
  if (status === 'disabled') return 'info'
  return 'success'
}

async function toggleArchive() {
  if (!person.value) return
  const archived = person.value.status === 'archived'
  const next = archived ? 'active' : 'archived'
  const verb = archived ? '恢复' : '归档'

  try {
    await ElMessageBox.confirm(
      `${verb}人员「${person.value.name}」？归档后设备上报会被拒绝，但历史记录保留。`,
      `${verb}人员`,
      { type: 'warning', confirmButtonText: verb, cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await $fetch(`/api/admin/persons/${id}`, {
      method: 'PATCH',
      body: { status: next },
    })
    ElMessage.success(`已${verb}`)
    await refreshSummary()
    await refreshEvents()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, `${verb}失败`))
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <el-button link type="primary" @click="navigateTo('/admin/persons')">← 人员库</el-button>
        <h1 style="margin-top: 2px;">{{ person?.name || '人员' }}</h1>
        <p v-if="person" class="muted">
          <span class="mono">{{ person.code }}</span>
          ·
          <span class="mono">{{ person.uid }}</span>
          · {{ person.department || '未设置部门' }}
        </p>
      </div>
      <div v-if="person" class="head-actions">
        <el-tag :type="statusTagType(person.status)" effect="light">{{ statusLabel(person.status) }}</el-tag>
        <el-button
          size="small"
          :type="person.status === 'archived' ? 'primary' : 'danger'"
          plain
          @click="toggleArchive"
        >
          {{ person.status === 'archived' ? '恢复' : '归档' }}
        </el-button>
      </div>
    </header>

    <el-alert
      v-if="summaryError"
      type="error"
      :closable="false"
      show-icon
      title="加载失败"
      :description="apiErrorMessage(summaryError)"
      style="margin-bottom: 12px;"
    />

    <template v-if="summary">
      <el-card shadow="never">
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
        <p class="muted" style="margin-top: 8px;">
          窗口内首次：{{ formatDateTime(summary.firstAt) }} ·
          最近：{{ formatDateTime(summary.lastAt) }} ·
          创建：{{ formatDateTime(person?.createdAt) }}
        </p>
      </el-card>

      <el-card shadow="never" style="margin-top: 8px;">
        <template #header>
          <div class="card-head">
            <h2>近 30 天打卡分布</h2>
            <span class="muted">按东八区日期统计</span>
          </div>
        </template>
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
      </el-card>

      <el-card shadow="never" style="margin-top: 8px;">
        <template #header>
          <div class="card-head">
            <h2>打卡记录</h2>
            <span class="muted">共 {{ total }} 条</span>
          </div>
        </template>

        <el-table
          v-loading="pending"
          :data="events?.items ?? []"
          row-key="id"
          stripe
          empty-text="还没有打卡记录"
        >
          <el-table-column type="expand">
            <template #default="{ row }">
              <pre class="meta-json">{{ row.meta ? JSON.stringify(row.meta, null, 2) : '（没有 meta）' }}</pre>
            </template>
          </el-table-column>

          <el-table-column label="记录 ID" width="100">
            <template #default="{ row }">
              <span class="mono muted">{{ row.id }}</span>
            </template>
          </el-table-column>

          <el-table-column label="打卡时间" width="180">
            <template #default="{ row }">
              <span class="strong">{{ formatDateTime(row.occurredAt) }}</span>
            </template>
          </el-table-column>

          <el-table-column label="方向" width="90">
            <template #default="{ row }">
              <el-tag :type="directionTagType(row.direction)" effect="light">{{ directionLabel(row.direction) }}</el-tag>
            </template>
          </el-table-column>

          <el-table-column label="设备" min-width="160">
            <template #default="{ row }">
              <div>{{ row.device.name }}</div>
              <div class="muted mono">{{ row.device.publicId }}</div>
            </template>
          </el-table-column>

          <el-table-column label="clientEventId" min-width="150">
            <template #default="{ row }">
              <span class="mono muted">{{ row.clientEventId || '—' }}</span>
            </template>
          </el-table-column>

          <el-table-column label="接收时间" width="180">
            <template #default="{ row }">
              <span class="muted">{{ formatDateTime(row.receivedAt) }}</span>
            </template>
          </el-table-column>
        </el-table>

        <div class="pager">
          <el-pagination
            layout="total, prev, pager, next"
            :total="total"
            :page-size="limit"
            :current-page="page"
            background
            @current-change="goPage"
          />
        </div>
      </el-card>
    </template>
  </section>
</template>

<style scoped>
.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 0;
}

.card-head h2 {
  margin: 0;
}

.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 8px;
}

.stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 7px 10px;
  background: var(--bg, #f7f8fa);
  border-radius: 10px;
}

.stat span {
  color: var(--muted);
  font-size: 12px;
}

.stat strong {
  font-size: 18px;
}

.person-chart {
  display: flex;
  align-items: flex-end;
  gap: 4px;
  height: 90px;
  padding-top: 4px;
}

.chart-col {
  flex: 1;
  height: 100%;
  display: flex;
  flex-direction: column;
  justify-content: flex-end;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.chart-bar {
  width: 100%;
  background: var(--el-color-primary, #2563eb);
  border-radius: 4px 4px 0 0;
  min-height: 2px;
}

.chart-label {
  font-size: 11px;
  color: var(--muted);
  white-space: nowrap;
}

.meta-json {
  margin: 0;
  padding: 8px 10px;
  background: #101828;
  color: #e4e7ec;
  border-radius: 8px;
  font-size: 12px;
  overflow-x: auto;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 8px;
}

:deep(.el-card__header) {
  padding: 8px 12px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

:deep(.el-table td.el-table__cell),
:deep(.el-table th.el-table__cell) {
  padding: 5px 0;
}
</style>
