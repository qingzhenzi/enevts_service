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
const expanded = ref<number | null>(null)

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
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

function statusLabel(value?: string | null) {
  return STATUS_OPTIONS.find(option => option.value === value)?.label ?? value ?? '—'
}

function statusClass(value?: string | null) {
  if (value === 'succeeded') return 'badge-ok'
  if (value === 'partial' || value === 'pending' || value === 'running') return 'badge-warn'
  if (value === 'failed' || value === 'expired') return 'badge-danger'
  return 'badge-muted'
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
  page.value = Math.min(Math.max(1, next), pages.value)
}

function toggle(id: number) {
  expanded.value = expanded.value === id ? null : id
}

async function reload() {
  page.value = 1
  await refresh()
}
</script>

<template>
  <section>
    <div class="page-head">
      <div>
        <h1>联动运行记录</h1>
        <p class="muted">触发、规则命中、动作投递与门锁 ack 的完整链路。</p>
      </div>
      <NuxtLink class="btn btn-ghost" to="/admin/automation/rules">联动规则</NuxtLink>
    </div>

    <div class="card">
      <div class="filters">
        <label class="field">
          <span>状态</span>
          <select v-model="status" class="select" @change="reload">
            <option v-for="option in STATUS_OPTIONS" :key="option.value" :value="option.value">
              {{ option.label }}
            </option>
          </select>
        </label>
        <span class="muted">共 {{ total }} 条</span>
      </div>

      <p v-if="error" class="error">{{ apiErrorMessage(error, '加载失败') }}</p>

      <div class="table-wrap runs-table-wrap">
      <table class="table">
        <thead>
          <tr>
            <th>时间</th>
            <th>规则</th>
            <th>触发</th>
            <th>来源设备</th>
            <th>动作</th>
            <th>状态</th>
            <th>耗时</th>
          </tr>
        </thead>
        <tbody>
          <template v-for="item in data?.items ?? []" :key="item.id">
            <tr class="row-click" @click="toggle(item.id)">
              <td class="muted">{{ formatDateTime(item.createdAt) }}</td>
              <td>
                <span class="strong">{{ item.ruleName || '—' }}</span>
                <span v-if="item.ruleVersion" class="muted"> v{{ item.ruleVersion }}</span>
              </td>
              <td>{{ triggerLabel(item.triggerType) }}</td>
              <td class="muted">{{ item.sourceDeviceName || '—' }}</td>
              <td class="muted">{{ item.actions?.length ?? 0 }} 个</td>
              <td>
                <span class="badge" :class="statusClass(item.status)">
                  {{ statusLabel(item.status) }}
                </span>
                <span v-if="item.reason" class="muted"> {{ item.reason }}</span>
              </td>
              <td class="muted">{{ item.latencyMs != null ? `${item.latencyMs} ms` : '—' }}</td>
            </tr>
            <tr v-if="expanded === item.id">
              <td colspan="7">
                <div class="run-detail">
                  <div class="muted">
                    traceId: {{ item.traceId || '—' }} · 触发引用: {{ item.triggerRef || '—' }}
                  </div>
                  <table class="table">
                    <thead>
                      <tr>
                        <th>#</th>
                        <th>动作</th>
                        <th>目标设备</th>
                        <th>状态</th>
                        <th>错误</th>
                      </tr>
                    </thead>
                    <tbody>
                      <tr v-for="action in item.actions ?? []" :key="action.actionId">
                        <td class="muted">{{ action.seq }}</td>
                        <td>{{ action.type }}</td>
                        <td class="muted">{{ action.deviceName || action.deviceId || '—' }}</td>
                        <td>
                          <span class="badge" :class="statusClass(action.status)">{{ action.status }}</span>
                        </td>
                        <td class="muted">{{ action.error || '—' }}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>
              </td>
            </tr>
          </template>
          <tr v-if="!pending && !(data?.items ?? []).length">
            <td colspan="7" class="muted">暂无运行记录。</td>
          </tr>
        </tbody>
      </table>
      </div>

      <div v-if="(data?.items ?? []).length" class="mobile-cards run-cards">
        <article v-for="item in data?.items ?? []" :key="item.id" class="mobile-card">
          <div class="mobile-card-head" @click="toggle(item.id)">
            <div>
              <div class="mobile-card-title">
                <span>{{ item.ruleName || '—' }}</span>
                <span v-if="item.ruleVersion" class="muted">v{{ item.ruleVersion }}</span>
              </div>
              <div class="mobile-card-sub">{{ formatDateTime(item.createdAt) }}</div>
            </div>
            <div class="run-card-status">
              <span class="badge" :class="statusClass(item.status)">{{ statusLabel(item.status) }}</span>
              <button class="btn btn-sm" type="button" @click.stop="toggle(item.id)">
                {{ expanded === item.id ? '收起' : '详情' }}
              </button>
            </div>
          </div>

          <div class="mobile-card-rows">
            <div class="mobile-card-row">
              <span class="muted">触发</span>
              <span>{{ triggerLabel(item.triggerType) }}</span>
            </div>
            <div class="mobile-card-row">
              <span class="muted">来源设备</span>
              <span>{{ item.sourceDeviceName || '—' }}</span>
            </div>
            <div class="mobile-card-row">
              <span class="muted">动作</span>
              <span>{{ item.actions?.length ?? 0 }} 个</span>
            </div>
            <div class="mobile-card-row">
              <span class="muted">耗时</span>
              <span>{{ item.latencyMs != null ? `${item.latencyMs} ms` : '—' }}</span>
            </div>
            <div v-if="item.reason" class="mobile-card-row">
              <span class="muted">原因</span>
              <span>{{ item.reason }}</span>
            </div>
          </div>

          <div v-if="expanded === item.id" class="run-card-detail">
            <div class="muted run-card-trace">
              traceId: {{ item.traceId || '—' }} · 触发引用: {{ item.triggerRef || '—' }}
            </div>
            <div v-for="action in item.actions ?? []" :key="action.actionId" class="run-action">
              <span class="badge" :class="statusClass(action.status)">{{ action.status }}</span>
              <span class="strong">{{ action.type }}</span>
              <span class="muted">{{ action.deviceName || action.deviceId || '—' }}</span>
              <span v-if="action.error" class="run-action-error">{{ action.error }}</span>
            </div>
            <div v-if="!(item.actions ?? []).length" class="muted">没有动作记录。</div>
          </div>
        </article>
      </div>

      <div class="pager">
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">
          上一页
        </button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-ghost btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">
          下一页
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.filters {
  display: flex;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 1rem;
  margin-bottom: 1rem;
}

.row-click {
  cursor: pointer;
}

.run-detail {
  padding: 0.5rem 0;
}

.run-card-status {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}

.run-card-trace {
  margin-bottom: 6px;
  font-size: 11px;
  overflow-wrap: anywhere;
}

.run-action {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 6px 0;
  border-bottom: 1px solid #f0f2f5;
  font-size: 11px;
}

.run-action:last-child {
  border-bottom: 0;
}

.run-action-error {
  color: var(--danger);
  overflow-wrap: anywhere;
}

.pager {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 0.75rem;
  margin-top: 1rem;
}
</style>
