<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '打卡记录 · Enevts Admin' })

const requestFetch = useRequestFetch()

const filters = reactive({ deviceId: '', direction: '', personUid: '', from: '', to: '' })
const submitted = ref(0)
const page = ref(1)
const limit = 50

const { data: deviceData } = await useAsyncData(
  'admin-events-devices',
  () => requestFetch<any>('/api/admin/devices', { query: { limit: 200 } }),
)

const { data, pending, error, refresh } = await useAsyncData(
  'admin-events',
  () => {
    const query: Record<string, string | number> = { limit, offset: (page.value - 1) * limit }
    if (filters.deviceId) query.deviceId = Number(filters.deviceId)
    if (filters.direction) query.direction = filters.direction
    if (filters.personUid.trim()) query.personUid = filters.personUid.trim()
    if (filters.from) query.from = new Date(filters.from).toISOString()
    if (filters.to) query.to = new Date(filters.to).toISOString()
    return requestFetch<any>('/api/admin/events', { query })
  },
  { watch: [submitted, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

function applyFilters() {
  page.value = 1
  submitted.value += 1
}

function resetFilters() {
  filters.deviceId = ''
  filters.direction = ''
  filters.personUid = ''
  filters.from = ''
  filters.to = ''
  applyFilters()
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

const expandedId = ref<number | null>(null)

function toggleMeta(id: number) {
  expandedId.value = expandedId.value === id ? null : id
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
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>打卡记录</h1>
        <p class="muted">按设备、人员或时间范围筛选；时间按东八区展示</p>
      </div>
      <span class="muted">{{ total }} 条</span>
    </header>

    <div class="card">
      <form class="form-grid" @submit.prevent="applyFilters">
        <label class="field">
          <span>设备</span>
          <select v-model="filters.deviceId" class="select">
            <option value="">全部设备</option>
            <option v-for="device in deviceData?.items ?? []" :key="device.id" :value="String(device.id)">
              {{ device.name }}（{{ device.publicId }}）
            </option>
          </select>
        </label>
        <label class="field">
          <span>方向</span>
          <select v-model="filters.direction" class="select">
            <option value="">全部方向</option>
            <option value="in">进入</option>
            <option value="out">离开</option>
          </select>
        </label>
        <label class="field">
          <span>人员 uid</span>
          <input v-model="filters.personUid" class="input" placeholder="E1001" />
        </label>
        <label class="field">
          <span>开始时间</span>
          <input v-model="filters.from" class="input" type="datetime-local" />
        </label>
        <label class="field">
          <span>结束时间</span>
          <input v-model="filters.to" class="input" type="datetime-local" />
        </label>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit">查询</button>
          <button class="btn" type="button" @click="resetFilters">重置</button>
        </div>
      </form>
    </div>

    <div class="card">
      <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>

      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>记录 ID</th>
              <th>打卡时间</th>
              <th>方向</th>
              <th>人员</th>
              <th>设备</th>
              <th>clientEventId</th>
              <th>接收时间</th>
              <th>来源 IP</th>
              <th>Meta</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="item in data?.items ?? []" :key="item.id">
              <tr>
                <td class="mono muted">{{ item.id }}</td>
                <td><span class="strong">{{ formatDateTime(item.occurredAt) }}</span></td>
                <td>
                  <span class="badge" :class="directionClass(item.direction)">
                    {{ directionLabel(item.direction) }}
                  </span>
                </td>
                <td>
                  <div class="strong">{{ item.person.name }}</div>
                  <div class="muted mono">{{ item.person.uid }}</div>
                  <div v-if="item.person.department" class="muted">{{ item.person.department }}</div>
                </td>
                <td>
                  <div>{{ item.device.name }}</div>
                  <div class="muted mono">{{ item.device.publicId }}</div>
                </td>
                <td class="mono muted">{{ item.clientEventId || '—' }}</td>
                <td class="muted">{{ formatDateTime(item.receivedAt) }}</td>
                <td class="muted">{{ item.sourceIp || '—' }}</td>
                <td>
                  <button class="btn btn-sm" type="button" @click="toggleMeta(item.id)">
                    {{ expandedId === item.id ? '收起' : '查看' }}
                  </button>
                </td>
              </tr>
              <tr v-if="expandedId === item.id" class="detail-row">
                <td colspan="9">
                  <pre class="meta-json">{{ item.meta ? JSON.stringify(item.meta, null, 2) : '（没有 meta）' }}</pre>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">
        没有符合条件的打卡记录。
      </div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>
