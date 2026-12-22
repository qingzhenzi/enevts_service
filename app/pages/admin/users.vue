<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'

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

function roleLabel(role: string) {
  if (role === 'superadmin') return '超级管理员'
  if (role === 'admin') return '管理员'
  return '普通用户'
}

/** 姓名 / 用户名 / 邮箱只展示去重后的补充信息，避免三行重复 */
/** 登录方式按账号实际凭据显示：有密码可邮箱密码登录；绑定过 OAuth（如最初经微软登录建号）再叠加显示 */
function loginMethodLabel(row: any) {
  const methods: string[] = []
  if (row.hasPassword) methods.push('邮箱密码')
  const provider = String(row.provider ?? '')
  if (provider === 'microsoft') methods.push('Microsoft')
  else if (provider && provider !== 'local') methods.push(provider)
  return methods.length ? methods.join(' + ') : '邮箱密码'
}

function userMeta(row: any) {
  const primary = row.name || row.username
  const parts: string[] = []
  if (row.username && row.username !== primary) parts.push(row.username)
  if (row.email && row.email !== primary && row.email !== row.username) parts.push(row.email)
  return parts.join(' · ')
}

const createVisible = ref(false)
const creating = ref(false)
const createForm = reactive({
  username: '',
  name: '',
  email: '',
  password: '',
  role: 'user',
})

function openCreate() {
  createForm.username = ''
  createForm.name = ''
  createForm.email = ''
  createForm.password = ''
  createForm.role = 'user'
  createVisible.value = true
}

async function submitCreate() {
  creating.value = true
  try {
    await $fetch('/api/admin/users', {
      method: 'POST',
      body: {
        username: createForm.username.trim(),
        name: createForm.name.trim() || undefined,
        email: createForm.email.trim() || undefined,
        password: createForm.password,
        role: createForm.role,
      },
    })
    ElMessage.success('用户已创建')
    createVisible.value = false
    createForm.password = ''
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '创建用户失败'))
  } finally {
    creating.value = false
  }
}

function canToggle(item: any) {
  return !item.superadmin && item.dbId !== me.value?.dbId
}

function applySearch() {
  q.value = qInput.value.trim()
  page.value = 1
}

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

async function changeRole(target: any, role: string) {
  try {
    await $fetch(`/api/admin/users/${target.dbId}/role`, {
      method: 'PATCH',
      body: { role },
    })
    ElMessage.success('角色已更新')
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改角色失败'))
  }
}

async function toggleStatus(target: any) {
  const next = target.status === 'active' ? 'disabled' : 'active'
  const verb = next === 'disabled' ? '封禁' : '解封'

  try {
    await ElMessageBox.confirm(
      `确定要${verb}用户「${target.name || target.email}」吗？`,
      `${verb}用户`,
      { type: 'warning', confirmButtonText: verb, cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    await $fetch(`/api/admin/users/${target.dbId}/status`, {
      method: 'PATCH',
      body: { status: next },
    })
    ElMessage.success(`已${verb}`)
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, `${verb}失败`))
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>用户与角色</h1>
        <p class="muted">超级管理员（首个用户或 SUPER_ADMIN_EMAILS）不能在系统内改角色或封禁</p>
      </div>
      <div class="head-actions">
        <span class="muted">共 {{ total }} 人</span>
        <el-button type="primary" @click="openCreate">新增用户</el-button>
      </div>
    </header>

    <el-card shadow="never">
      <div class="toolbar">
        <el-form inline @submit.prevent="applySearch">
          <el-form-item>
            <el-input
              v-model="qInput"
              placeholder="搜索用户名、姓名或邮箱"
              clearable
              class="search-input"
              @keyup.enter="applySearch"
            />
          </el-form-item>
          <el-form-item>
            <el-button type="primary" @click="applySearch">搜索</el-button>
          </el-form-item>
        </el-form>
        <span class="muted">每页 {{ limit }} 条</span>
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
        row-key="dbId"
        stripe
        empty-text="没有匹配的用户"
      >
        <el-table-column label="用户" min-width="220">
          <template #default="{ row }">
            <div class="user-cell">
              <div class="user-name">
                {{ row.name || row.username }}
                <el-tag v-if="row.bootstrapAdmin" type="warning" size="small">ADMIN_EMAILS</el-tag>
              </div>
              <div v-if="userMeta(row)" class="muted user-sub">{{ userMeta(row) }}</div>
            </div>
          </template>
        </el-table-column>

        <el-table-column label="登录方式" width="160">
          <template #default="{ row }">{{ loginMethodLabel(row) }}</template>
        </el-table-column>

        <el-table-column label="角色" width="160">
          <template #default="{ row }">
            <el-tag v-if="row.superadmin" type="warning" effect="light">超级管理员</el-tag>
            <el-tag v-else-if="row.dbId === me?.dbId" type="info" effect="light">{{ roleLabel(row.role) }}（本人）</el-tag>
            <el-select
              v-else
              :model-value="row.role"
              size="small"
              style="width: 120px;"
              @change="(value: string) => changeRole(row, value)"
            >
              <el-option label="普通用户" value="user" />
              <el-option label="管理员" value="admin" />
            </el-select>
          </template>
        </el-table-column>

        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag :type="row.status === 'active' ? 'success' : 'danger'" effect="light">
              {{ row.status === 'active' ? '正常' : '已封禁' }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="最近登录" width="170">
          <template #default="{ row }">
            <span class="muted">{{ formatDateTime(row.lastLoginAt) }}</span>
          </template>
        </el-table-column>

        <el-table-column label="操作" width="100" align="right">
          <template #default="{ row }">
            <el-button
              v-if="canToggle(row)"
              size="small"
              :type="row.status === 'active' ? 'danger' : 'primary'"
              plain
              @click="toggleStatus(row)"
            >
              {{ row.status === 'active' ? '封禁' : '解封' }}
            </el-button>
            <span v-else class="muted">—</span>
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

    <el-dialog
      v-model="createVisible"
      title="新增用户"
      width="480px"
      :close-on-click-modal="!creating"
      :show-close="!creating"
    >
      <el-form label-width="84px" @submit.prevent="submitCreate">
        <el-form-item label="用户名" required>
          <el-input v-model="createForm.username" placeholder="登录名，可用邮箱" />
        </el-form-item>
        <el-form-item label="姓名">
          <el-input v-model="createForm.name" placeholder="显示名称，留空则用用户名" />
        </el-form-item>
        <el-form-item label="邮箱">
          <el-input v-model="createForm.email" placeholder="选填；留空时用户名是邮箱则自动沿用" />
        </el-form-item>
        <el-form-item label="密码" required>
          <el-input
            v-model="createForm.password"
            type="password"
            show-password
            placeholder="至少 10 位，需同时包含字母和数字"
          />
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="createForm.role" style="width: 100%;">
            <el-option label="普通用户" value="user" />
            <el-option label="管理员" value="admin" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="creating" @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="submitCreate">创建</el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.toolbar :deep(.el-form-item) {
  margin-bottom: 0;
  margin-right: 8px;
}

.search-input {
  width: 240px;
}

.user-cell {
  display: flex;
  flex-direction: column;
  gap: 1px;
  line-height: 1.4;
}

.user-name {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
}

.user-sub {
  font-size: 12px;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 10px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

:deep(.el-table td.el-table__cell),
:deep(.el-table th.el-table__cell) {
  padding: 5px 0;
}
</style>
