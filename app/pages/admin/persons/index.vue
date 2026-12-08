<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '人员库 · Enevts Admin' })

const requestFetch = useRequestFetch()

const qInput = ref('')
const q = ref('')
const statusFilter = ref('')
const page = ref(1)
const limit = 20

const { data, pending, error, refresh } = await useAsyncData(
  'admin-persons',
  () => requestFetch<any>('/api/admin/persons', {
    query: { q: q.value || undefined, status: statusFilter.value || undefined, limit, offset: (page.value - 1) * limit },
  }),
  { watch: [q, statusFilter, page] },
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

const form = reactive({ uid: '', name: '', department: '' })
const creating = ref(false)
const formError = ref('')
const actionError = ref('')

async function createPerson() {
  formError.value = ''
  if (!form.name.trim()) {
    formError.value = '姓名必填'
    return
  }

  creating.value = true
  try {
    await $fetch('/api/admin/persons', {
      method: 'POST',
      body: {
        uid: form.uid.trim() || undefined,
        name: form.name.trim(),
        department: form.department.trim() || undefined,
      },
    })
    form.uid = ''
    form.name = ''
    form.department = ''
    page.value = 1
    await refresh()
  } catch (err) {
    formError.value = apiErrorMessage(err, '创建失败')
  } finally {
    creating.value = false
  }
}

const editingId = ref<number | null>(null)
const editForm = reactive({ name: '', department: '' })

function startEdit(person: any) {
  editingId.value = person.id
  editForm.name = person.name
  editForm.department = person.department || ''
}

function cancelEdit() {
  editingId.value = null
}

async function saveEdit(person: any) {
  actionError.value = ''
  if (!editForm.name.trim()) {
    actionError.value = '姓名不能为空'
    return
  }

  try {
    await $fetch(`/api/admin/persons/${person.id}`, {
      method: 'PATCH',
      body: {
        name: editForm.name.trim(),
        department: editForm.department.trim() || null,
      },
    })
    editingId.value = null
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '保存失败')
  }
}

async function toggleStatus(person: any) {
  actionError.value = ''
  try {
    await $fetch(`/api/admin/persons/${person.id}`, {
      method: 'PATCH',
      body: { status: person.status === 'active' ? 'disabled' : 'active' },
    })
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '操作失败')
  }
}

async function toggleArchive(person: any) {
  const archived = person.status === 'archived'
  const next = archived ? 'active' : 'archived'
  const verb = archived ? '恢复' : '归档'

  if (!confirm(`${verb}人员「${person.name}」？归档后设备上报会被拒绝，但历史记录保留。`)) return

  actionError.value = ''
  try {
    await $fetch(`/api/admin/persons/${person.id}`, {
      method: 'PATCH',
      body: { status: next },
    })
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, `${verb}失败`)
  }
}

function statusLabel(status: string) {
  if (status === 'archived') return '已归档'
  if (status === 'disabled') return '停用'
  return '在册'
}

function statusClass(status: string) {
  if (status === 'archived') return 'badge-warn'
  if (status === 'disabled') return 'badge-muted'
  return 'badge-ok'
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>人员库</h1>
        <p class="muted">uid 默认自动生成、可留空；设备上报时用它定位人员</p>
      </div>
      <span class="muted">{{ total }} 人</span>
    </header>

    <div class="card">
      <h2>新增人员</h2>
      <form class="form-grid" @submit.prevent="createPerson">
        <label class="field">
          <span>uid（留空自动生成）</span>
          <input v-model="form.uid" class="input" placeholder="留空由系统生成" />
        </label>
        <label class="field">
          <span>姓名 *</span>
          <input v-model="form.name" class="input" placeholder="张三" />
        </label>
        <label class="field">
          <span>部门</span>
          <input v-model="form.department" class="input" placeholder="研发部" />
        </label>
        <div class="form-actions">
          <button class="btn btn-primary" type="submit" :disabled="creating">
            {{ creating ? '创建中…' : '创建人员' }}
          </button>
        </div>
      </form>
      <p v-if="formError" class="error">{{ formError }}</p>
    </div>

    <p v-if="actionError" class="error">{{ actionError }}</p>

    <div class="card">
      <div class="toolbar">
        <form class="search" @submit.prevent="applySearch">
          <input v-model="qInput" class="input" placeholder="搜索编号、uid、姓名或部门" />
          <select v-model="statusFilter" class="select" style="width: auto;" @change="page = 1">
            <option value="">全部状态</option>
            <option value="active">在册</option>
            <option value="disabled">停用</option>
            <option value="archived">已归档</option>
          </select>
          <button class="btn" type="submit">搜索</button>
        </form>
        <span class="muted">每页 {{ limit }} 条</span>
      </div>

      <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>

      <div v-else class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>编号</th>
              <th>uid</th>
              <th>姓名</th>
              <th>部门</th>
              <th>状态</th>
              <th>创建时间</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="person in data?.items ?? []" :key="person.id">
              <td class="mono muted">{{ person.code || '—' }}</td>
              <td class="mono">{{ person.uid }}</td>
              <td>
                <input v-if="editingId === person.id" v-model="editForm.name" class="input" />
                <span v-else class="strong">{{ person.name }}</span>
              </td>
              <td>
                <input v-if="editingId === person.id" v-model="editForm.department" class="input" />
                <span v-else>{{ person.department || '—' }}</span>
              </td>
              <td>
                <span class="badge" :class="statusClass(person.status)">
                  {{ statusLabel(person.status) }}
                </span>
              </td>
              <td class="muted">{{ formatDateTime(person.createdAt) }}</td>
              <td>
                <div class="actions">
                  <template v-if="editingId === person.id">
                    <button class="btn btn-sm btn-primary" type="button" @click="saveEdit(person)">保存</button>
                    <button class="btn btn-sm" type="button" @click="cancelEdit">取消</button>
                  </template>
                  <template v-else>
                    <NuxtLink class="btn btn-sm" :to="`/admin/persons/${person.id}`">打卡记录</NuxtLink>
                    <button class="btn btn-sm" type="button" @click="startEdit(person)">编辑</button>
                    <button
                      v-if="person.status !== 'archived'"
                      class="btn btn-sm"
                      :class="{ 'btn-danger': person.status === 'active' }"
                      type="button"
                      @click="toggleStatus(person)"
                    >
                      {{ person.status === 'active' ? '停用' : '启用' }}
                    </button>
                    <button
                      class="btn btn-sm"
                      :class="{ 'btn-danger': person.status !== 'archived' }"
                      type="button"
                      @click="toggleArchive(person)"
                    >
                      {{ person.status === 'archived' ? '恢复' : '归档' }}
                    </button>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">
        还没有人员，先创建一个。
      </div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>
