<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '设备 · Enevts Admin' })

const requestFetch = useRequestFetch()

const qInput = ref('')
const q = ref('')
const page = ref(1)
const limit = 20

const { data, pending, error, refresh } = await useAsyncData(
  'admin-devices',
  () => requestFetch<any>('/api/admin/devices', {
    query: { q: q.value || undefined, limit, offset: (page.value - 1) * limit },
  }),
  { watch: [q, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

function applySearch() {
  q.value = qInput.value.trim()
  page.value = 1
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

const form = reactive({ name: '', publicId: '', location: '', heartbeatIntervalSec: 60 })
const creating = ref(false)
const formError = ref('')

async function createDevice() {
  formError.value = ''
  if (!form.name.trim()) {
    formError.value = '请填写设备名称'
    return
  }

  creating.value = true
  try {
    const result = await $fetch<any>('/api/admin/devices', {
      method: 'POST',
      body: {
        name: form.name.trim(),
        publicId: form.publicId.trim() || undefined,
        location: form.location.trim() || undefined,
        heartbeatIntervalSec: Number(form.heartbeatIntervalSec) || undefined,
      },
    })

    showCredentials('设备已创建，凭据只显示一次', result.token.value, result.secret)
    form.name = ''
    form.publicId = ''
    form.location = ''
    page.value = 1
    await refresh()
  } catch (err) {
    formError.value = apiErrorMessage(err, '创建失败')
  } finally {
    creating.value = false
  }
}

const secretPanel = ref<null | { title: string, entries: { label: string, value: string }[] }>(null)
const copiedValue = ref('')

function showCredentials(title: string, token: string, secret: string) {
  secretPanel.value = {
    title,
    entries: [
      { label: '设备令牌（Bearer）', value: token },
      { label: '签名密钥（HMAC）', value: secret },
    ],
  }
  copiedValue.value = ''
}

async function copyValue(value: string) {
  try {
    await navigator.clipboard.writeText(value)
    copiedValue.value = value
    setTimeout(() => {
      if (copiedValue.value === value) copiedValue.value = ''
    }, 1500)
  } catch {}
}

const actionError = ref('')

async function toggleStatus(device: any) {
  actionError.value = ''
  try {
    await $fetch(`/api/admin/devices/${device.id}`, {
      method: 'PATCH',
      body: { status: device.status === 'active' ? 'disabled' : 'active' },
    })
    await refresh()
    await refreshDetail(device.id)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '操作失败')
  }
}

async function resetCredentials(device: any) {
  actionError.value = ''
  if (!confirm(`重置「${device.name}」的凭据？旧令牌立即失效，设备需要用新令牌和新签名密钥重新配置。`)) return

  try {
    const result = await $fetch<any>(`/api/admin/devices/${device.id}/credentials`, { method: 'POST' })
    showCredentials(`新凭据 · ${device.name}`, result.token.value, result.secret)
    await refresh()
    await refreshDetail(device.id)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '重置失败')
  }
}

const detailId = ref<number | null>(null)
const detail = ref<any>(null)
const history = ref<any>(null)
const historyDays = ref(7)

async function loadDetailAndHistory(deviceId: number) {
  const [deviceDetail, deviceHistory] = await Promise.all([
    $fetch(`/api/admin/devices/${deviceId}`),
    $fetch(`/api/admin/devices/${deviceId}/history`, { query: { days: historyDays.value } }),
  ])
  detail.value = deviceDetail
  history.value = deviceHistory
}

async function refreshDetail(deviceId: number) {
  if (detailId.value !== deviceId) return
  try {
    await loadDetailAndHistory(deviceId)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '刷新详情失败')
  }
}

async function toggleDetail(device: any) {
  if (detailId.value === device.id) {
    detailId.value = null
    detail.value = null
    history.value = null
    return
  }

  detailId.value = device.id
  detail.value = null
  history.value = null
  try {
    await loadDetailAndHistory(device.id)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '加载详情失败')
  }
}

async function revokeToken(device: any, token: any) {
  if (!confirm(`吊销令牌 ${token.tokenPrefix}…？`)) return
  try {
    await $fetch(`/api/admin/devices/${device.id}/tokens/${token.id}`, { method: 'DELETE' })
    await refresh()
    await refreshDetail(device.id)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '吊销失败')
  }
}

const CLOSE_REASON_LABELS: Record<string, string> = {
  timeout: '超时离线',
  disabled: '设备停用',
  credentials_rotated: '凭据重置',
}

const ACTIVITY_LABELS: Record<string, string> = {
  created: '创建',
  enabled: '启用',
  disabled: '停用',
  updated: '修改',
  credentials_rotated: '重置凭据',
  token_revoked: '吊销令牌',
}

function closeReasonLabel(value?: string | null) {
  if (!value) return '—'
  return CLOSE_REASON_LABELS[value] || value
}

function activityLabel(value?: string | null) {
  if (!value) return '—'
  return ACTIVITY_LABELS[value] || value
}

function statusBadge(device: any) {
  if (device.status !== 'active') return { label: '停用', class: 'badge-muted' }
  return device.online
    ? { label: '在线', class: 'badge-ok' }
    : { label: '离线', class: 'badge-warn' }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>设备</h1>
        <p class="muted">每台设备使用「令牌 + HMAC 签名」两层凭据</p>
      </div>
      <span class="muted">{{ total }} 台</span>
    </header>

    <div class="card">
      <h2>新增设备</h2>
      <form class="form-grid" @submit.prevent="createDevice">
        <label class="field">
          <span>名称 *</span>
          <input v-model="form.name" class="input" placeholder="前台打卡机" />
        </label>
        <label class="field">
          <span>publicId</span>
          <input v-model="form.publicId" class="input" placeholder="留空自动生成" />
        </label>
        <label class="field">
          <span>位置</span>
          <input v-model="form.location" class="input" placeholder="1F 大厅" />
        </label>
        <label class="field">
          <span>心跳间隔（秒）</span>
          <input v-model.number="form.heartbeatIntervalSec" class="input" type="number" min="5" max="86400" />
        </label>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit" :disabled="creating">
            {{ creating ? '创建中…' : '创建设备' }}
          </button>
        </div>
      </form>
      <p v-if="formError" class="error">{{ formError }}</p>
    </div>

    <div v-if="secretPanel" class="card notice">
      <div class="notice-head">
        <strong>{{ secretPanel.title }}</strong>
        <button class="btn btn-ghost btn-sm" type="button" @click="secretPanel = null">关闭</button>
      </div>
      <p class="muted">令牌和签名密钥都只显示这一次，请立刻保存到设备或密钥管理系统。</p>
      <div v-for="entry in secretPanel.entries" :key="entry.label" class="secret-block">
        <div class="muted">{{ entry.label }}</div>
        <code class="secret">{{ entry.value }}</code>
        <button class="btn btn-sm" type="button" @click="copyValue(entry.value)">
          {{ copiedValue === entry.value ? '已复制' : '复制' }}
        </button>
      </div>
    </div>

    <p v-if="actionError" class="error">{{ actionError }}</p>

    <div class="card">
      <div class="toolbar">
        <form class="search" @submit.prevent="applySearch">
          <input v-model="qInput" class="input" placeholder="搜索名称或 publicId" />
          <button class="btn" type="submit">搜索</button>
        </form>
        <span class="muted">每页 {{ limit }} 条</span>
      </div>

      <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>

      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>设备</th>
              <th>状态</th>
              <th>凭据</th>
              <th>最后活跃</th>
              <th>有效令牌</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="device in data?.items ?? []" :key="device.id">
              <tr>
                <td>
                  <div class="strong">{{ device.name }}</div>
                  <div class="muted mono">{{ device.publicId }}</div>
                  <div v-if="device.location" class="muted">{{ device.location }}</div>
                </td>
                <td>
                  <span class="badge" :class="statusBadge(device).class">{{ statusBadge(device).label }}</span>
                </td>
                <td>
                  <span class="badge" :class="device.signingKeySet ? 'badge-ok' : 'badge-danger'">
                    {{ device.signingKeySet ? '令牌 + HMAC' : '缺少签名密钥' }}
                  </span>
                </td>
                <td class="muted">{{ formatDateTime(device.lastSeenAt) }}</td>
                <td>{{ device.activeTokens }}</td>
                <td>
                  <div class="actions">
                    <button class="btn btn-sm" type="button" @click="toggleDetail(device)">
                      {{ detailId === device.id ? '收起' : '详情' }}
                    </button>
                    <button class="btn btn-sm" type="button" @click="resetCredentials(device)">重置凭据</button>
                    <button class="btn btn-sm" :class="{ 'btn-danger': device.status === 'active' }" type="button" @click="toggleStatus(device)">
                      {{ device.status === 'active' ? '停用' : '启用' }}
                    </button>
                  </div>
                </td>
              </tr>

              <tr v-if="detailId === device.id" class="detail-row">
                <td colspan="6">
                  <div v-if="detail" class="detail">
                    <div class="detail-meta">
                      <span>位置：{{ detail.device.location || '—' }}</span>
                      <span>最后 IP：{{ detail.device.lastIp || '—' }}</span>
                      <span>创建：{{ formatDateTime(detail.device.createdAt) }}</span>
                      <span>签名密钥：{{ detail.device.signingKeySet ? '已配置' : '缺失' }}</span>
                    </div>

                    <div v-if="history" class="history-block">
                      <div class="history-head">
                        <h3 class="detail-title">在线历史</h3>
                        <select v-model.number="historyDays" class="select history-days" @change="refreshDetail(device.id)">
                          <option :value="1">近 1 天</option>
                          <option :value="7">近 7 天</option>
                          <option :value="30">近 30 天</option>
                          <option :value="90">近 90 天</option>
                        </select>
                      </div>

                      <div class="history-summary">
                        <div class="stat">
                          <span>当前状态</span>
                          <strong>{{ history.summary.currentOnline ? '在线' : '离线' }}</strong>
                        </div>
                        <div class="stat">
                          <span>在线时长</span>
                          <strong>{{ formatDuration(history.summary.onlineSeconds) }}</strong>
                        </div>
                        <div class="stat">
                          <span>在线率</span>
                          <strong>{{ Math.round(history.summary.uptimeRatio * 100) }}%</strong>
                        </div>
                        <div class="stat">
                          <span>会话数</span>
                          <strong>{{ history.summary.sessionCount }}</strong>
                        </div>
                      </div>

                      <table class="table table-sm">
                        <thead>
                          <tr>
                            <th>开始</th>
                            <th>结束</th>
                            <th>时长</th>
                            <th>结束原因</th>
                            <th>来源 IP</th>
                          </tr>
                        </thead>
                        <tbody>
                          <tr v-for="session in history.sessions" :key="session.id">
                            <td>{{ formatDateTime(session.startedAt) }}</td>
                            <td>{{ session.endedAt ? formatDateTime(session.endedAt) : '在线中' }}</td>
                            <td>{{ formatDuration(session.durationSec) }}</td>
                            <td>{{ closeReasonLabel(session.closeReason) }}</td>
                            <td class="muted">{{ session.sourceIp || '—' }}</td>
                          </tr>
                        </tbody>
                      </table>
                      <div v-if="!history.sessions.length" class="muted">这段时间没有上线记录。</div>

                      <div class="history-grid">
                        <div>
                          <h3 class="detail-title">操作记录</h3>
                          <ul class="activity-list">
                            <li v-for="activity in history.activities" :key="activity.id">
                              <span class="badge badge-muted">{{ activityLabel(activity.type) }}</span>
                              <span class="muted">{{ formatDateTime(activity.createdAt) }}</span>
                              <span class="muted">{{ activity.actor?.name || activity.actor?.email || '系统' }}</span>
                            </li>
                          </ul>
                          <div v-if="!history.activities.length" class="muted">暂无操作记录。</div>
                        </div>
                        <div>
                          <h3 class="detail-title">最近打卡</h3>
                          <ul class="activity-list">
                            <li v-for="item in history.recentEvents" :key="item.id">
                              <span class="strong">{{ item.person.name }}</span>
                              <span class="muted mono">{{ item.person.uid }}</span>
                              <span class="muted">{{ formatDateTime(item.occurredAt) }}</span>
                            </li>
                          </ul>
                          <div v-if="!history.recentEvents.length" class="muted">这段时间没有打卡。</div>
                        </div>
                      </div>
                    </div>

                    <h3 class="detail-title">令牌</h3>
                    <table class="table table-sm">
                      <thead>
                        <tr>
                          <th>令牌前缀</th>
                          <th>标签</th>
                          <th>状态</th>
                          <th>最后使用</th>
                          <th>过期</th>
                          <th></th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr v-for="token in detail.tokens" :key="token.id">
                          <td class="mono">{{ token.tokenPrefix }}…</td>
                          <td>{{ token.label || '—' }}</td>
                          <td>
                            <span class="badge" :class="token.active ? 'badge-ok' : 'badge-muted'">
                              {{ token.active ? '有效' : (token.revokedAt ? '已吊销' : '已过期') }}
                            </span>
                          </td>
                          <td class="muted">{{ formatDateTime(token.lastUsedAt) }}</td>
                          <td class="muted">{{ token.expiresAt ? formatDateTime(token.expiresAt) : '永久' }}</td>
                          <td>
                            <button class="btn btn-sm btn-danger" type="button" :disabled="!token.active" @click="revokeToken(device, token)">
                              吊销
                            </button>
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>
                  <div v-else class="muted">加载中…</div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">
        还没有设备，先在上方创建一台。
      </div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>
