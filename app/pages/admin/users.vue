<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '用户与角色 · Enevts Admin' })

const requestFetch = useRequestFetch()
const { user: me } = useUserSession()

const qInput = ref('')
const q = ref('')
const page = ref(1)
const limit = 20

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
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>用户与角色</h1>
        <p class="muted">只有管理员能进入后台；ADMIN_EMAILS 中的账号强制为管理员</p>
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

      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>用户</th>
              <th>登录方式</th>
              <th>角色</th>
              <th>标记</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in data?.items ?? []" :key="item.dbId">
              <td>
                <div class="strong">{{ item.name || item.username }}</div>
                <div class="muted">{{ item.email }}</div>
                <div class="muted mono">{{ item.username }}</div>
              </td>
              <td class="muted">{{ item.provider }}</td>
              <td>
                <select
                  class="select"
                  :value="item.role"
                  :disabled="item.dbId === me?.dbId"
                  @change="changeRole(item, $event)"
                >
                  <option value="user">普通用户</option>
                  <option value="admin">管理员</option>
                </select>
              </td>
              <td>
                <span v-if="item.dbId === me?.dbId" class="badge badge-muted">本人</span>
                <span v-if="item.bootstrapAdmin" class="badge badge-warn">ADMIN_EMAILS</span>
              </td>
            </tr>
          </tbody>
        </table>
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
