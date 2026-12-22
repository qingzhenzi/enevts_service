<script setup lang="ts">
import {
  AUDIT_ACTION_OPTIONS,
  AUDIT_TARGET_TYPE_OPTIONS,
  auditActionLabel,
  auditTargetTypeLabel,
} from '~~/shared/audit'

definePageMeta({ layout: 'admin' })
useHead({ title: '审计日志 · Enevts Admin' })

const requestFetch = useRequestFetch()
const route = useRoute()
const limit = 50
const page = ref(1)
const submitted = ref(0)
// 支持从概览等页面带参跳转自动筛选：?action=auth.login,auth.login.totp&outcome=success
function actionsFromQuery(value: unknown): string[] {
  return String(value ?? '').split(',').map(s => s.trim()).filter(Boolean)
}
function outcomeFromQuery(value: unknown): string {
  const outcome = String(value ?? '')
  return outcome === 'success' || outcome === 'failure' ? outcome : ''
}
const qInput = ref(String(route.query.q ?? ''))
const filters = reactive({
  q: String(route.query.q ?? ''),
  action: actionsFromQuery(route.query.action),
  targetType: '',
  outcome: outcomeFromQuery(route.query.outcome),
  range: [] as string[],
})

watch(() => route.query, (query) => {
  qInput.value = String(query.q ?? '')
  filters.q = qInput.value
  filters.action = actionsFromQuery(query.action)
  filters.outcome = outcomeFromQuery(query.outcome)
  page.value = 1
  submitted.value += 1
})

function dayBoundary(key: string, endOfDay = false) {
  return new Date(`${key}T${endOfDay ? '23:59:59.999' : '00:00:00'}+08:00`).toISOString()
}

const query = computed(() => {
  const result: Record<string, unknown> = {
    limit,
    offset: (page.value - 1) * limit,
  }
  if (filters.q) result.q = filters.q
  if (filters.action.length) result.action = filters.action.join(',')
  if (filters.targetType) result.targetType = filters.targetType
  if (filters.outcome) result.outcome = filters.outcome
  if (filters.range.length === 2) {
    result.from = dayBoundary(filters.range[0]!)
    result.to = dayBoundary(filters.range[1]!, true)
  }
  return result
})

const { data, pending, error } = await useAsyncData(
  'admin-audit',
  () => requestFetch<any>('/api/admin/audit', { query: query.value }),
  { watch: [submitted, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))

function applyFilters() {
  filters.q = qInput.value.trim()
  page.value = 1
  submitted.value += 1
}

function resetFilters() {
  qInput.value = ''
  filters.q = ''
  filters.action = []
  filters.targetType = ''
  filters.outcome = ''
  filters.range = []
  page.value = 1
  submitted.value += 1
}

function refreshList() {
  submitted.value += 1
}

function goPage(next: number) {
  page.value = next
}

function actorTitle(row: any) {
  const name = row.actorName || ''
  const email = row.actorEmail || ''
  if (name && email) return `${name} <${email}>`
  return name || email || (row.action?.startsWith('auth.') ? '未认证' : '系统')
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>审计日志</h1>
        <p class="muted">管理操作、登录与配置变更留痕；记录操作者、动作、对象、结果和来源 IP</p>
      </div>
      <div class="head-actions">
        <span class="muted">共 {{ total }} 条</span>
        <el-button size="small" @click="refreshList">刷新</el-button>
      </div>
    </header>

    <el-card shadow="never">
      <div class="audit-toolbar">
        <el-input
          v-model="qInput"
          placeholder="搜索操作者、动作、对象、IP、traceId"
          clearable
          size="small"
          style="width: 210px;"
          @keyup.enter="applyFilters"
        />
        <el-select v-model="filters.action" placeholder="动作" clearable filterable multiple collapse-tags collapse-tags-tooltip size="small" style="width: 220px;">
          <el-option
            v-for="item in AUDIT_ACTION_OPTIONS"
            :key="item.value"
            :label="item.label"
            :value="item.value"
          />
        </el-select>
        <el-select v-model="filters.targetType" placeholder="对象类型" clearable size="small" style="width: 120px;">
          <el-option
            v-for="item in AUDIT_TARGET_TYPE_OPTIONS"
            :key="item.value"
            :label="item.label"
            :value="item.value"
          />
        </el-select>
        <el-select v-model="filters.outcome" placeholder="结果" clearable size="small" style="width: 96px;">
          <el-option label="成功" value="success" />
          <el-option label="失败" value="failure" />
        </el-select>
        <el-date-picker
          v-model="filters.range"
          type="daterange"
          value-format="YYYY-MM-DD"
          range-separator="至"
          start-placeholder="开始日期"
          end-placeholder="结束日期"
          size="small"
          style="width: 230px;"
        />
        <el-button type="primary" size="small" @click="applyFilters">筛选</el-button>
        <el-button size="small" @click="resetFilters">重置</el-button>
      </div>

      <el-alert
        v-if="error"
        type="error"
        :closable="false"
        show-icon
        title="加载失败"
        :description="apiErrorMessage(error)"
      />

      <el-table
        v-else
        v-loading="pending"
        :data="data?.items ?? []"
        row-key="id"
        size="small"
        stripe
        empty-text="暂无审计记录（升级前的历史操作不回溯，新的管理操作会出现在这里）"
      >
        <el-table-column type="expand" width="36">
          <template #default="{ row }">
            <pre class="meta-json">{{ row.meta ? JSON.stringify(row.meta, null, 2) : '（没有附加信息）' }}</pre>
          </template>
        </el-table-column>

        <el-table-column label="时间" width="158">
          <template #default="{ row }">
            <span class="muted nowrap">{{ formatDateTime(row.createdAt) }}</span>
          </template>
        </el-table-column>

        <el-table-column label="操作者" min-width="200">
          <template #default="{ row }">
            <div class="actor-cell" :title="actorTitle(row)">
              <template v-if="row.actorName || row.actorEmail">
                <span class="actor-name">{{ row.actorName || row.actorEmail }}</span>
                <span v-if="row.actorEmail && row.actorName" class="muted actor-email">{{ row.actorEmail }}</span>
              </template>
              <span v-else class="muted">{{ row.action.startsWith('auth.') ? '未认证' : '系统' }}</span>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="动作" min-width="120">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ auditActionLabel(row.action) }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="对象" min-width="120">
          <template #default="{ row }">
            <span>{{ auditTargetTypeLabel(row.targetType) }}</span>
            <span v-if="row.targetId" class="mono muted"> #{{ row.targetId }}</span>
          </template>
        </el-table-column>

        <el-table-column label="结果" width="80">
          <template #default="{ row }">
            <el-tag
              size="small"
              :type="row.outcome === 'failure' ? 'danger' : 'success'"
              effect="light"
            >
              {{ row.outcome === 'failure' ? '失败' : '成功' }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="来源 IP" width="112">
          <template #default="{ row }">
            <span class="mono muted">{{ row.ip || '—' }}</span>
          </template>
        </el-table-column>

        <el-table-column label="traceId" width="190">
          <template #default="{ row }">
            <span class="mono muted trace-id" :title="row.requestId || ''">{{ row.requestId || '—' }}</span>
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
  </section>
</template>

<style scoped>
.audit-toolbar {
  display: flex;
  align-items: center;
  gap: 6px 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.trace-id {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 11px;
}

.nowrap {
  white-space: nowrap;
}

.actor-cell {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  white-space: nowrap;
}

.actor-cell > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actor-name {
  flex: none;
}

.actor-email {
  color: var(--muted, #667085);
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 8px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

:deep(.el-table td.el-table__cell),
:deep(.el-table th.el-table__cell) {
  padding: 4px 0;
}
</style>
