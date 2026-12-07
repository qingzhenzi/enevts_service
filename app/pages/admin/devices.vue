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
        heartbeatIntervalSec: Number(form.heartbeatIntervalSec) || 60,
      },
    })

    showSecret('设备已创建，令牌只显示一次', result.token.value)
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

const secretPanel = ref<null | { title: string, value: string }>(null)
const copied = ref(false)

function showSecret(title: string, value: string) {
  secretPanel.value = { title, value }
  copied.value = false
}

async function copySecret() {
  if (!secretPanel.value) return
  try {
    await navigator.clipboard.writeText(secretPanel.value.value)
    copied.value = true
    setTimeout(() => { copied.value = false }, 1500)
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
  } catch (err) {
    actionError.value = apiErrorMessage(err, '操作失败')
  }
}

async function rotate(device: any) {
  actionError.value = ''
  if (!confirm(`为「${device.name}」签发新令牌，并立即吊销旧令牌？`)) return

  try {
    const result = await $fetch<any>(`/api/admin/devices/${device.id}/tokens`, {
      method: 'POST',
      body: { label: '轮换', revokePrevious: true },
    })
    showSecret(`新令牌 · ${device.name}`, result.token.value)
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '签发失败')
  }
}

async function enableHmac(device: any) {
  actionError.value = ''
  if (!confirm(`为「${device.name}」启用 HMAC 签名？启用后旧设备若不带签名将无法上报。`)) return

  try {
    const result = await $fetch<any>(`/api/admin/devices/${device.id}/hmac`, { method: 'POST' })
    showSecret(`HMAC 密钥 · ${device.name}`, result.secret)
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '启用失败')
  }
}

async function disableHmac(device: any) {
  actionError.value = ''
  if (!confirm(`关闭「${device.name}」的 HMAC 签名，退回令牌模式？`)) return

  try {
    await $fetch(`/api/admin/devices/${device.id}/hmac`, { method: 'DELETE' })
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '操作失败')
  }
}

const detailId = ref<number | null>(null)
const detail = ref<any>(null)

async function toggleDetail(device: any) {
  if (detailId.value === device.id) {
    detailId.value = null
    detail.value = null
    return
  }

  detailId.value = device.id
  detail.value = null
  try {
    detail.value = await $fetch(`/api/admin/devices/${device.id}`)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '加载详情失败')
  }
}

async function revokeToken(device: any, token: any) {
  if (!confirm(`吊销令牌 ${token.tokenPrefix}…？`)) return
  try {
    await $fetch(`/api/admin/devices/${device.id}/tokens/${token.id}`, { method: 'DELETE' })
    detail.value = await $fetch(`/api/admin/devices/${device.id}`)
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '吊销失败')
  }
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
        <p class="muted">设备令牌、在线状态与签名模式</p>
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
      <p class="muted">明文只显示这一次，请立刻保存到设备或密钥管理系统。</p>
      <code class="secret">{{ secretPanel.value }}</code>
      <button class="btn btn-sm" type="button" @click="copySecret">
        {{ copied ? '已复制' : '复制' }}
      </button>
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
              <th>认证</th>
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
                  <span class="badge" :class="device.authMode === 'hmac' ? 'badge-ok' : 'badge-muted'">
                    {{ device.authMode === 'hmac' ? 'HMAC' : '令牌' }}
                  </span>
                </td>
                <td class="muted">{{ formatDateTime(device.lastSeenAt) }}</td>
                <td>{{ device.activeTokens }}</td>
                <td>
                  <div class="actions">
                    <button class="btn btn-sm" type="button" @click="toggleDetail(device)">
                      {{ detailId === device.id ? '收起' : '详情' }}
                    </button>
                    <button class="btn btn-sm" type="button" @click="rotate(device)">轮换</button>
                    <button class="btn btn-sm" type="button" @click="device.authMode === 'hmac' ? disableHmac(device) : enableHmac(device)">
                      {{ device.authMode === 'hmac' ? '关闭签名' : '启用签名' }}
                    </button>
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
                    </div>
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
