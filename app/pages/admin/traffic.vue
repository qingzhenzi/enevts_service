<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '路径分析 · Enevts Admin' })

const requestFetch = useRequestFetch()
const limit = 50
const page = ref(1)
const submitted = ref(0)
const filters = reactive({
  range: '24h',
  q: '',
  kind: '',
  status: '',
  user: '',
  ip: '',
})
const qInput = ref('')
const userInput = ref('')
const ipInput = ref('')

const groupQuery = computed(() => {
  const result: Record<string, unknown> = { range: filters.range }
  if (filters.q) result.q = filters.q
  if (filters.kind) result.kind = filters.kind
  return result
})

const requestQuery = computed(() => {
  const result: Record<string, unknown> = {
    range: filters.range,
    limit,
    offset: (page.value - 1) * limit,
  }
  if (filters.q) result.q = filters.q
  if (filters.kind) result.kind = filters.kind
  if (filters.status) result.status = filters.status
  if (filters.user) result.user = filters.user
  if (filters.ip) result.ip = filters.ip
  return result
})

const { data: groupData, pending: groupPending, error: groupError } = await useAsyncData(
  'admin-traffic-groups',
  () => requestFetch<any>('/api/admin/traffic', { query: groupQuery.value }),
  { watch: [submitted] },
)
const { data: requestData, pending: requestPending, error: requestError } = await useAsyncData(
  'admin-traffic-requests',
  () => requestFetch<any>('/api/admin/traffic/requests', { query: requestQuery.value }),
  { watch: [submitted, page] },
)

const groups = computed(() => groupData.value?.items ?? [])
const requests = computed(() => requestData.value?.items ?? [])
const total = computed(() => Number(requestData.value?.total ?? 0))
const detailRef = ref<HTMLElement | null>(null)

function applyFilters() {
  filters.q = qInput.value.trim()
  filters.user = userInput.value.trim()
  filters.ip = ipInput.value.trim()
  page.value = 1
  submitted.value += 1
}

function applySelect() {
  page.value = 1
  submitted.value += 1
}

function resetFilters() {
  qInput.value = ''
  userInput.value = ''
  ipInput.value = ''
  filters.q = ''
  filters.user = ''
  filters.ip = ''
  filters.kind = ''
  filters.status = ''
  filters.range = '24h'
  page.value = 1
  submitted.value += 1
}

function goPage(value: number) {
  page.value = value
}

function drillInto(row: any) {
  qInput.value = row.path
  filters.q = row.path
  page.value = 1
  submitted.value += 1
  nextTick(() => detailRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' }))
}

function fmtBytes(value?: number | null): string {
  const bytes = Number(value ?? 0)
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function statusTagType(status: number): string {
  if (status >= 500) return 'danger'
  if (status >= 400) return 'warning'
  return 'success'
}

function userLabel(row: any): string {
  return row.userName || row.userEmail || '未登录'
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>路径分析</h1>
        <p class="muted">所有请求路径与对应用户/IP：按路径汇总 + 逐条请求明细（自本功能部署起逐条记录，保留 90 天）</p>
      </div>
      <div class="head-actions">
        <span class="muted">明细共 {{ total }} 条</span>
        <el-button size="small" @click="applySelect">刷新</el-button>
      </div>
    </header>

    <el-alert v-if="groupError || requestError" type="error" :closable="false" show-icon title="路径分析数据加载失败，请稍后重试" style="margin-bottom: 10px;" />

    <el-card shadow="never">
      <div class="traffic-toolbar">
        <el-select v-model="filters.range" size="small" style="width: 120px;" @change="applySelect">
          <el-option label="近 24 小时" value="24h" />
          <el-option label="近 7 天" value="7d" />
          <el-option label="近 30 天" value="30d" />
        </el-select>
        <el-input
          v-model="qInput"
          placeholder="路径关键词，如 /api/admin/persons"
          clearable
          size="small"
          style="width: 230px;"
          @keyup.enter="applyFilters"
        />
        <el-input
          v-model="userInput"
          placeholder="用户（姓名/邮箱）"
          clearable
          size="small"
          style="width: 170px;"
          @keyup.enter="applyFilters"
        />
        <el-input
          v-model="ipInput"
          placeholder="IP 地址"
          clearable
          size="small"
          style="width: 150px;"
          @keyup.enter="applyFilters"
        />
        <el-select v-model="filters.kind" placeholder="类型" clearable size="small" style="width: 110px;" @change="applySelect">
          <el-option label="API 请求" value="api" />
          <el-option label="页面访问" value="page" />
        </el-select>
        <el-select v-model="filters.status" placeholder="状态" clearable size="small" style="width: 110px;" @change="applySelect">
          <el-option label="成功 (<400)" value="ok" />
          <el-option label="错误 (≥400)" value="error" />
          <el-option label="4xx" value="4xx" />
          <el-option label="5xx" value="5xx" />
        </el-select>
        <el-button type="primary" size="small" @click="applyFilters">查询</el-button>
        <el-button size="small" @click="resetFilters">重置</el-button>
      </div>

      <h2 class="section-title">按路径汇总</h2>
      <el-table :data="groups" size="small" v-loading="groupPending" empty-text="暂无请求记录" @row-click="drillInto">
        <el-table-column label="路径" min-width="260">
          <template #default="{ row }">
            <span class="mono path-cell" :title="row.path">{{ row.path }}</span>
          </template>
        </el-table-column>
        <el-table-column label="类型" width="80">
          <template #default="{ row }">
            <el-tag size="small" effect="plain" :type="row.kind === 'api' ? 'primary' : 'info'">{{ row.kind === 'api' ? 'API' : '页面' }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="请求" width="90" align="right">
          <template #default="{ row }">{{ row.count }}</template>
        </el-table-column>
        <el-table-column label="错误" width="80" align="right">
          <template #default="{ row }">
            <span :class="{ 'error-text': row.errors > 0 }">{{ row.errors }}</span>
          </template>
        </el-table-column>
        <el-table-column label="用户数" width="90" align="right">
          <template #default="{ row }">{{ row.users }}</template>
        </el-table-column>
        <el-table-column label="IP 数" width="80" align="right">
          <template #default="{ row }">{{ row.ips }}</template>
        </el-table-column>
        <el-table-column label="响应字节" width="110" align="right">
          <template #default="{ row }">{{ fmtBytes(row.bytesOut) }}</template>
        </el-table-column>
        <el-table-column label="最近请求" width="170">
          <template #default="{ row }">
            <span class="muted nowrap">{{ formatDateTime(row.lastAt) }}</span>
          </template>
        </el-table-column>
      </el-table>
      <p class="muted hint">点任意一行路径，可在下方明细中只看该路径的逐条请求。</p>

      <h2 class="section-title" ref="detailRef">请求明细</h2>
      <el-table :data="requests" size="small" v-loading="requestPending" empty-text="暂无符合条件的请求记录">
        <el-table-column label="时间" width="170">
          <template #default="{ row }">
            <span class="mono muted nowrap">{{ formatDateTime(row.createdAt) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="方法" width="70">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ row.method }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="路径" min-width="240">
          <template #default="{ row }">
            <span class="mono path-cell" :title="row.path">{{ row.path }}</span>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="80">
          <template #default="{ row }">
            <el-tag size="small" effect="plain" :type="statusTagType(row.status)">{{ row.status }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="用户" min-width="170">
          <template #default="{ row }">
            <span :title="`${userLabel(row)}${row.userEmail && row.userName ? ' <' + row.userEmail + '>' : ''}`">
              {{ userLabel(row) }}
              <span v-if="row.userEmail && row.userName" class="muted user-email">{{ row.userEmail }}</span>
            </span>
          </template>
        </el-table-column>
        <el-table-column label="IP" width="150">
          <template #default="{ row }">
            <span class="mono">{{ row.ip || '—' }}</span>
          </template>
        </el-table-column>
        <el-table-column label="耗时" width="90" align="right">
          <template #default="{ row }">{{ row.durationMs != null ? `${row.durationMs} ms` : '—' }}</template>
        </el-table-column>
        <el-table-column label="字节" width="90" align="right">
          <template #default="{ row }">{{ fmtBytes(row.bytesOut) }}</template>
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
.traffic-toolbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  margin-bottom: 4px;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.section-title {
  font-size: 15px;
  margin: 14px 0 8px;
}

.path-cell {
  word-break: break-all;
}

.hint {
  font-size: 12px;
  margin: 8px 0 0;
}

.error-text {
  color: var(--el-color-danger, #f56c6c);
  font-weight: 600;
}

.user-email {
  font-size: 12px;
}

.nowrap {
  white-space: nowrap;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 12px;
}
</style>
