<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '用户与角色 · Enevts Admin' })

const requestFetch = useRequestFetch()

const qInput = ref('')
const q = ref('')
const page = ref(1)
const limit = 20

const { data: meData } = await useAsyncData(
  'admin-users-me',
  () => requestFetch<any>('/api/me'),
)
const me = computed(() => meData.value?.user ?? null)

const { data, pending, error, refresh } = await useAsyncData(
  'admin-users',
  () => requestFetch<any>('/api/admin/users', {
    query: { q: q.value || undefined, limit, offset: (page.value - 1) * limit },
  }),
  { watch: [q, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

const actionError = ref('')

function roleLabel(role: string) {
  if (role === 'superadmin') return '超级管理员'
  if (role === 'admin') return '管理员'
  return '普通用户'
}

function applySearch() {
  q.value = qInput.value.trim()
  page.value = 1
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

async function changeRole(target: any, event: Event) {
  const select = event.target as HTMLSelectElement
  const role = select.value
  actionError.value = ''

  try {
    await $fetch(`/api/admin/users/${target.dbId}/role`, {
      method: 'PATCH',
      body: { role },
    })
    await refresh()
  } catch (err) {
    select.value = target.role
    actionError.value = apiErrorMessage(err, '修改角色失败')
  }
}

async function toggleStatus(target: any) {
  const next = target.status === 'active' ? 'disabled' : 'active'
  const verb = next === 'disabled' ? '封禁' : '解封'
  if (!confirm(`${verb}用户「${target.name || target.email}」？`)) return

  actionError.value = ''
  try {
    await $fetch(`/api/admin/users/${target.dbId}/status`, {
      method: 'PATCH',
      body: { status: next },
    })
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, `${verb}失败`)
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>用户与角色</h1>
        <p class="muted">超级管理员由系统配置，不能在系统内修改或封禁</p>
      </div>
      <span class="muted">{{ total }} 人</span>
    </header>

    <p v-if="actionError" class="error">{{ actionError }}</p>

    <div class="card">
      <div class="toolbar">
        <form class="search" @submit.prevent="applySearch">
          <input v-model="qInput" class="input" placeholder="搜索用户名、姓名或邮箱" />
          <button class="btn" type="submit">搜索</button>
        </form>
        <span class="muted">每页 {{ limit }} 条</span>
      </div>

      <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>

      <div v-else class="table-wrap user-table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>用户</th>
              <th>登录方式</th>
              <th>角色</th>
              <th>状态</th>
              <th>最近登录</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in data?.items ?? []" :key="item.dbId">
              <td>
                <div class="strong">
                  {{ item.name || item.username }}
                  <span v-if="item.bootstrapAdmin" class="badge badge-warn" style="margin-left: 6px;">ADMIN_EMAILS</span>
                </div>
                <div class="muted">{{ item.email }}</div>
                <div class="muted mono">{{ item.username }}</div>
              </td>
              <td class="muted">{{ item.provider }}</td>
              <td>
                <span v-if="item.superadmin" class="badge badge-warn">超级管理员（系统保留）</span>
                <span v-else-if="item.dbId === me?.dbId" class="badge badge-muted">{{ roleLabel(item.role) }}（本人）</span>
                <select v-else class="select" :value="item.role" @change="changeRole(item, $event)">
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              </td>
              <td>
                <span class="badge" :class="item.status === 'active' ? 'badge-ok' : 'badge-danger'">
                  {{ item.status === 'active' ? '正常' : '已封禁' }}
                </span>
              </td>
              <td class="muted">{{ formatDateTime(item.lastLoginAt) }}</td>
              <td>
                <button
                  v-if="!item.superadmin && item.dbId !== me?.dbId"
                  class="btn btn-sm"
                  :class="{ 'btn-danger': item.status === 'active' }"
                  type="button"
                  @click="toggleStatus(item)"
                >
                  {{ item.status === 'active' ? '封禁' : '解封' }}
                </button>
                <span v-else class="muted">—</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>


      <div v-if="!error && (data?.items?.length)" class="mobile-cards user-cards">
        <article v-for="item in data?.items ?? []" :key="item.dbId" class="mobile-card">
          <div class="mobile-card-head">
            <div>
              <div class="mobile-card-title">
                <span>{{ item.name || item.username }}</span>
                <span v-if="item.bootstrapAdmin" class="badge badge-warn">ADMIN_EMAILS</span>
                <span class="badge" :class="item.status === 'active' ? 'badge-ok' : 'badge-danger'">
                  {{ item.status === 'active' ? '正常' : '已封禁' }}
                </span>
              </div>
              <div class="mobile-card-sub">{{ item.email || '—' }}</div>
              <div class="mobile-card-sub mono">{{ item.username }}</div>
            </div>
          </div>

          <div class="mobile-card-rows">
            <div class="mobile-card-row">
              <span class="muted">登录方式</span>
              <span>{{ item.provider }}</span>
            </div>
            <div class="mobile-card-row">
              <span class="muted">角色</span>
              <span v-if="item.superadmin" class="badge badge-warn">超级管理员（系统保留）</span>
              <span v-else-if="item.dbId === me?.dbId" class="badge badge-muted">{{ roleLabel(item.role) }}（本人）</span>
              <select v-else class="select mobile-role-select" :value="item.role" @change="changeRole(item, $event)">
                <option value="user">普通用户</option>
                <option value="admin">管理员</option>
              </select>
            </div>
            <div class="mobile-card-row">
              <span class="muted">最近登录</span>
              <span>{{ formatDateTime(item.lastLoginAt) }}</span>
            </div>
          </div>

          <div class="mobile-card-actions">
            <button
              v-if="!item.superadmin && item.dbId !== me?.dbId"
              class="btn btn-sm"
              :class="{ 'btn-danger': item.status === 'active' }"
              type="button"
              @click="toggleStatus(item)"
            >
              {{ item.status === 'active' ? '封禁' : '解封' }}
            </button>
            <span v-else class="muted mobile-card-note">系统保留账号或当前登录账号，不能在此封禁。</span>
          </div>
        </article>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">没有匹配的用户。</div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>
