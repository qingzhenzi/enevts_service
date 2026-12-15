<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '联动运行记录 · Enevts Admin' })

const requestFetch = useRequestFetch()

const STATUS_OPTIONS = [
  { value: '', label: '全部状态' },
  { value: 'succeeded', label: '成功' },
  { value: 'partial', label: '部分成功' },
  { value: 'failed', label: '失败' },
  { value: 'skipped', label: '跳过' },
  { value: 'expired', label: '过期' },
  { value: 'running', label: '执行中' },
  { value: 'queued', label: '排队' },
]

const status = ref('')
const page = ref(1)
const limit = 20

const { data, pending, error, refresh } = await useAsyncData(
  'admin-automation-runs',
  () => requestFetch<any>('/api/admin/automation/runs', {
    query: {
      limit,
      offset: (page.value - 1) * limit,
      ...(status.value ? { status: status.value } : {}),
    },
  }),
  { watch: [status, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))

function statusLabel(value?: string | null) {
  return STATUS_OPTIONS.find(option => option.value === value)?.label ?? value ?? '—'
}

function statusTagType(value?: string | null) {
  if (value === 'succeeded') return 'success'
  if (value === 'failed' || value === 'expired') return 'danger'
  if (value === 'partial' || value === 'running') return 'warning'
  return 'info'
}

function triggerLabel(value?: string | null) {
  const map: Record<string, string> = {
    'face.verified': '人脸通过',
    'access.verified': '刷卡/PIN',
    'face.rejected': '人脸拒绝',
    manual: '手动',
  }
  return value ? map[value] ?? value : '—'
}

function goPage(next: number) {
  page.value = next
}

async function reload() {
  page.value = 1
  await refresh()
}
</script>

<template>
  <section class="runs-page">
    <header class="page-head">
      <div>
        <h1>联动运行记录</h1>
        <p class="muted">触发、规则命中、动作投递与门锁 ack 的完整链路。</p>
      </div>
      <el-button @click="navigateTo('/admin/automation/rules')">联动规则</el-button>
    </header>

    <el-card shadow="never">
      <div class="toolbar">
        <el-form inline @submit.prevent="reload">
          <el-form-item label="状态">
            <el-select v-model="status" style="width: 150px;" @change="reload">
              <el-option v-for="option in STATUS_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
            </el-select>
          </el-form-item>
        </el-form>
        <span class="muted">共 {{ total }} 条</span>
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
        stripe
        empty-text="暂无运行记录"
      >
        <el-table-column type="expand">
          <template #default="{ row }">
            <div class="run-detail">
              <div class="muted run-trace">
                traceId: {{ row.traceId || '—' }} · 触发引用: {{ row.triggerRef || '—' }}
              </div>

              <el-table :data="row.actions ?? []" size="small" border empty-text="没有动作记录">
                <el-table-column label="#" prop="seq" width="60" />
                <el-table-column label="动作" prop="type" width="160" />
                <el-table-column label="目标设备" min-width="160">
                  <template #default="{ row: action }">
                    <span class="muted">{{ action.deviceName || action.deviceId || '—' }}</span>
                  </template>
                </el-table-column>
                <el-table-column label="状态" width="110">
                  <template #default="{ row: action }">
                    <el-tag size="small" :type="statusTagType(action.status)" effect="light">{{ action.status }}</el-tag>
                  </template>
                </el-table-column>
                <el-table-column label="错误" min-width="180">
                  <template #default="{ row: action }">
                    <span class="muted">{{ action.error || '—' }}</span>
                  </template>
                </el-table-column>
              </el-table>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="时间" width="170">
          <template #default="{ row }">
            <span class="muted">{{ formatDateTime(row.createdAt) }}</span>
          </template>
        </el-table-column>

        <el-table-column label="规则" min-width="180">
          <template #default="{ row }">
            <span class="strong">{{ row.ruleName || '—' }}</span>
            <span v-if="row.ruleVersion" class="muted"> v{{ row.ruleVersion }}</span>
          </template>
        </el-table-column>

        <el-table-column label="触发" width="120">
          <template #default="{ row }">{{ triggerLabel(row.triggerType) }}</template>
        </el-table-column>

        <el-table-column label="来源设备" min-width="140">
          <template #default="{ row }">
            <span class="muted">{{ row.sourceDeviceName || '—' }}</span>
          </template>
        </el-table-column>

        <el-table-column label="动作" width="80">
          <template #default="{ row }">
            <span class="muted">{{ row.actions?.length ?? 0 }} 个</span>
          </template>
        </el-table-column>

        <el-table-column label="状态" min-width="140">
          <template #default="{ row }">
            <el-tag :type="statusTagType(row.status)" effect="light">{{ statusLabel(row.status) }}</el-tag>
            <span v-if="row.reason" class="muted" style="margin-left: 6px;">{{ row.reason }}</span>
          </template>
        </el-table-column>

        <el-table-column label="耗时" width="100">
          <template #default="{ row }">
            <span class="muted">{{ row.latencyMs != null ? `${row.latencyMs} ms` : '—' }}</span>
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
.runs-page :deep(.el-card__body) {
  padding: 12px;
}

.runs-page :deep(.el-table .el-table__cell) {
  padding-top: 5px;
  padding-bottom: 5px;
}

.runs-page :deep(.el-table .cell) {
  line-height: 1.4;
}

.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}

.toolbar :deep(.el-form-item) {
  margin-bottom: 0;
}

.run-detail {
  padding: 6px 8px 8px;
}

.run-trace {
  font-size: 12px;
  margin-bottom: 6px;
  overflow-wrap: anywhere;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 8px;
}
</style>
