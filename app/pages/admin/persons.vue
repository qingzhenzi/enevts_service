<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '人员库 · Enevts Admin' })

const requestFetch = useRequestFetch()

const qInput = ref('')
const q = ref('')
const page = ref(1)
const limit = 20

const { data, pending, error, refresh } = await useAsyncData(
  'admin-persons',
  () => requestFetch<any>('/api/admin/persons', {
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

const form = reactive({ uid: '', name: '', department: '' })
const creating = ref(false)
const formError = ref('')
const actionError = ref('')

async function createPerson() {
  formError.value = ''
  if (!form.uid.trim() || !form.name.trim()) {
    formError.value = 'uid 和姓名都必填'
    return
  }

  creating.value = true
  try {
    await $fetch('/api/admin/persons', {
      method: 'POST',
      body: {
        uid: form.uid.trim(),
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
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>人员库</h1>
        <p class="muted">设备上报时用 uid 定位人员；uid 创建后不可修改</p>
      </div>
      <span class="muted">{{ total }} 人</span>
    </header>

    <div class="card">
      <h2>新增人员</h2>
      <form class="form-grid" @submit.prevent="createPerson">
        <label class="field">
          <span>uid *</span>
          <input v-model="form.uid" class="input" placeholder="E1001" />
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
                <span class="badge" :class="person.status === 'active' ? 'badge-ok' : 'badge-muted'">
                  {{ person.status === 'active' ? '在册' : '停用' }}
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
                    <button class="btn btn-sm" type="button" @click="startEdit(person)">编辑</button>
                    <button
                      class="btn btn-sm"
                      :class="{ 'btn-danger': person.status === 'active' }"
                      type="button"
                      @click="toggleStatus(person)"
                    >
                      {{ person.status === 'active' ? '停用' : '启用' }}
                    </button>
                  </template>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">
        还没有人员，先录入一个 uid。
      </div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>
