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

// ---------------------------------------------------------------------------
// 人脸登记：控制面只生成一次性登记码和 subject 映射，图像直接进人脸服务。
// ---------------------------------------------------------------------------

const FACE_STATUS_LABELS: Record<string, string> = {
  none: '未录入',
  pending: '待采集',
  active: '已启用',
  delete_pending: '删除中',
  deleted: '已删除',
  failed: '失败',
}

function faceStatusLabel(status?: string) {
  return FACE_STATUS_LABELS[status || 'none'] || status || '未录入'
}

function faceBadgeClass(status?: string) {
  if (status === 'active') return 'badge-ok'
  if (status === 'delete_pending') return 'badge-warn'
  if (status === 'failed') return 'badge-danger'
  if (status === 'deleted') return 'badge-muted'
  return 'badge-muted'
}

const faceTarget = ref<any>(null)
const faceDetail = ref<any>(null)
const faceLoading = ref(false)
const faceError = ref('')
const faceCode = ref<any>(null)
const faceDeleting = ref(false)
const showRenew = ref(false)

const consentForm = reactive({
  accepted: false,
  version: 'v1',
  retentionDays: 365,
  groupId: 'default',
  note: '',
})

async function loadFaceDetail(personId: number) {
  faceDetail.value = await $fetch(`/api/admin/persons/${personId}/face`)
}

async function openFace(person: any) {
  faceTarget.value = person
  faceDetail.value = null
  faceCode.value = null
  faceError.value = ''
  faceDeleting.value = false
  showRenew.value = false
  consentForm.accepted = false
  consentForm.version = 'v1'
  consentForm.retentionDays = 365
  consentForm.groupId = 'default'
  consentForm.note = ''
  faceLoading.value = true
  try {
    await loadFaceDetail(person.id)
  } catch (err) {
    faceError.value = apiErrorMessage(err, '加载人脸信息失败')
  } finally {
    faceLoading.value = false
  }
}

function closeFace() {
  if (faceDeleting.value) return
  faceTarget.value = null
  faceDetail.value = null
  faceCode.value = null
  faceError.value = ''
}

async function createEnrollCode() {
  faceError.value = ''
  if (!consentForm.accepted) {
    faceError.value = '请先确认已取得本人对人脸信息处理的单独同意'
    return
  }
  if (!faceTarget.value) return

  faceLoading.value = true
  try {
    faceCode.value = await $fetch(`/api/admin/persons/${faceTarget.value.id}/face/enroll-code`, {
      method: 'POST',
      body: {
        consent: true,
        consentVersion: consentForm.version.trim() || 'v1',
        consentNote: consentForm.note.trim() || undefined,
        retentionDays: Number(consentForm.retentionDays),
        groupId: consentForm.groupId.trim() || 'default',
      },
    })
    showRenew.value = false
    await loadFaceDetail(faceTarget.value.id)
    await refresh()
  } catch (err) {
    faceError.value = apiErrorMessage(err, '生成登记码失败')
  } finally {
    faceLoading.value = false
  }
}

async function copyEnrollCode() {
  const code = faceCode.value?.enrollment?.code
  if (!code) return
  try {
    await navigator.clipboard.writeText(code)
    faceError.value = ''
  } catch {
    faceError.value = '复制失败，请手动抄写登记码'
  }
}

async function deleteFace() {
  if (!faceTarget.value) return
  if (!window.confirm(`确认删除 ${faceTarget.value.name} 的人脸模板？删除后需要重新采集。`)) return

  faceError.value = ''
  faceDeleting.value = true
  try {
    await $fetch(`/api/admin/persons/${faceTarget.value.id}/face`, { method: 'DELETE' })
    faceCode.value = null
    await loadFaceDetail(faceTarget.value.id)
    await refresh()
  } catch (err) {
    faceError.value = apiErrorMessage(err, '删除失败')
  } finally {
    faceDeleting.value = false
  }
}

async function toggleArchive(person: any) {
  const archived = person.status === 'archived'
  const next = archived ? 'active' : 'archived'
  const verb = archived ? '恢复' : '归档'

  if (!confirm(`${verb}人员「${person.name}」？归档后设备上报会被拒绝，但历史记录保留；人脸模板不会自动删除，需要到「人脸」里单独删除。`)) return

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
          <span>uid / 卡号（建议短，留空自动生成）</span>
          <input v-model="form.uid" class="input" placeholder="例如 1001；留空由系统生成" />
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

      <div v-else class="table-wrap person-table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th>编号</th>
              <th>uid</th>
              <th>姓名</th>
              <th>部门</th>
              <th>状态</th>
              <th>人脸</th>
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
              <td>
                <span class="badge" :class="faceBadgeClass(person.face?.status)">
                  {{ faceStatusLabel(person.face?.status) }}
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
                    <button class="btn btn-sm" type="button" @click="openFace(person)">人脸</button>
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


      <div v-if="!error && (data?.items?.length)" class="mobile-cards person-cards">
        <article v-for="person in data?.items ?? []" :key="person.id" class="mobile-card">
          <div class="mobile-card-head">
            <div class="mobile-card-title">
              <span>{{ person.name }}</span>
              <span class="badge" :class="statusClass(person.status)">{{ statusLabel(person.status) }}</span>
              <span class="badge" :class="faceBadgeClass(person.face?.status)">{{ faceStatusLabel(person.face?.status) }}</span>
            </div>
            <span class="mono muted">{{ person.uid }}</span>
          </div>
          <div class="mobile-card-sub">
            {{ person.code || '—' }} · {{ person.department || '未设置部门' }}
          </div>

          <template v-if="editingId === person.id">
            <div class="mobile-card-form">
              <input v-model="editForm.name" class="input" placeholder="姓名" />
              <input v-model="editForm.department" class="input" placeholder="部门" />
            </div>
            <div class="mobile-card-actions">
              <button class="btn btn-sm btn-primary" type="button" @click="saveEdit(person)">保存</button>
              <button class="btn btn-sm" type="button" @click="cancelEdit">取消</button>
            </div>
          </template>

          <template v-else>
            <div class="mobile-card-meta">创建 {{ formatDateTime(person.createdAt) }}</div>
            <div class="mobile-card-actions">
              <button class="btn btn-sm" type="button" @click="openFace(person)">人脸</button>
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
            </div>
          </template>
        </article>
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

    <!-- 人脸登记 / 删除 -->
    <div v-if="faceTarget" class="modal-backdrop" @click.self="closeFace">
      <div class="modal" role="dialog" aria-modal="true">
        <header class="modal-head">
          <div>
            <h2>人脸 · {{ faceTarget.name }}</h2>
            <p class="muted mono">uid {{ faceTarget.uid }}</p>
          </div>
          <button class="btn btn-sm" type="button" :disabled="faceDeleting" @click="closeFace">关闭</button>
        </header>

        <p v-if="faceError" class="error">{{ faceError }}</p>
        <p v-if="faceLoading && !faceDetail" class="muted">加载中…</p>

        <template v-if="faceDetail">
          <div class="face-summary">
            <span class="badge" :class="faceBadgeClass(faceDetail.face?.status)">
              {{ faceStatusLabel(faceDetail.face?.status) }}
            </span>
            <span class="muted">同意版本 {{ faceDetail.face?.consentVersion || '—' }}</span>
            <span class="muted">保存至 {{ formatDateTime(faceDetail.face?.retentionUntil) }}</span>
            <span v-if="faceDetail.face?.enrolledAt" class="muted">录入 {{ formatDateTime(faceDetail.face.enrolledAt) }}</span>
            <span v-if="faceDetail.face?.lastVerifiedAt" class="muted">最近验证 {{ formatDateTime(faceDetail.face.lastVerifiedAt) }}</span>
            <span v-if="faceDetail.face?.groupId" class="muted">分组 <code class="mono">{{ faceDetail.face.groupId }}</code></span>
          </div>

          <div v-if="faceDetail.face?.subjectId" class="detail-meta">
            <span>subject <code class="mono">{{ faceDetail.face.subjectId }}</code></span>
            <span v-if="faceDetail.face?.model">模型 <code class="mono">{{ faceDetail.face.model }}</code></span>
            <span v-if="faceDetail.face?.templateVersion">模板版本 {{ faceDetail.face.templateVersion }}</span>
          </div>

          <div class="face-actions">
            <button
              v-if="faceDetail.face?.status !== 'active' || showRenew"
              class="btn btn-primary"
              type="button"
              :disabled="faceLoading || faceDeleting"
              @click="createEnrollCode"
            >
              {{ faceLoading ? '处理中…' : '生成登记码' }}
            </button>
            <button
              v-if="faceDetail.face?.status === 'active' && !showRenew"
              class="btn"
              type="button"
              @click="showRenew = true"
            >
              重新采集 / 更新同意
            </button>
            <button
              v-if="faceDetail.face?.status && faceDetail.face.status !== 'none' && faceDetail.face.status !== 'deleted'"
              class="btn btn-danger"
              type="button"
              :disabled="faceDeleting"
              @click="deleteFace"
            >
              {{ faceDeleting ? '删除中…' : '删除人脸' }}
            </button>
          </div>

          <div
            v-if="faceDetail.face?.status !== 'active' || showRenew"
            class="consent-box"
          >
            <h3>单独同意（必须）</h3>
            <p class="muted">
              采集前请向本人说明：人脸信息用于门禁身份核验；图像只发送到独立人脸服务，
              控制面不保存图像和向量；可随时要求删除。请记录同意版本、时间和保存期限。
            </p>
            <label class="checkbox">
              <input v-model="consentForm.accepted" type="checkbox" />
              <span>已向本人告知并取得人脸信息处理的单独同意</span>
            </label>
            <div class="form-grid" style="margin-top: 10px;">
              <label class="field">
                <span>同意版本</span>
                <input v-model="consentForm.version" class="input" placeholder="v1" />
              </label>
              <label class="field">
                <span>保存期限（天）</span>
                <input v-model.number="consentForm.retentionDays" class="input" type="number" min="1" max="3650" />
              </label>
              <label class="field">
                <span>1:N 分组</span>
                <input v-model="consentForm.groupId" class="input" placeholder="default" />
              </label>
              <label class="field" style="grid-column: 1 / -1;">
                <span>同意说明 / 凭据（可选）</span>
                <input v-model="consentForm.note" class="input" placeholder="纸质同意书编号、OA 审批单号等" />
              </label>
            </div>
          </div>

          <div v-if="faceCode" class="card notice" style="margin-top: 16px;">
            <div class="notice-head">
              <h2>一次性登记码</h2>
              <button class="btn btn-sm" type="button" @click="copyEnrollCode">复制</button>
            </div>
            <code class="secret">{{ faceCode.enrollment.code }}</code>
            <p class="muted">有效期至 {{ formatDateTime(faceCode.enrollment.expiresAt) }}，只能使用一次。</p>
            <p class="muted" style="margin-top: 8px;">
              在门禁终端进入登记模式，输入人员 uid <code class="mono">{{ faceTarget.uid }}</code>
              和上面的登记码，按终端提示完成采集。终端会上报人脸服务签名的回执，控制面验证后状态变为「已启用」。
            </p>
          </div>

          <div v-if="faceDetail.audits?.length" style="margin-top: 16px;">
            <h3 style="font-size: 13px; margin-bottom: 6px;">最近人脸操作</h3>
            <ul class="activity-list">
              <li v-for="item in faceDetail.audits" :key="item.id">
                <span class="badge badge-muted">{{ item.action }}</span>
                <span>{{ item.outcome }}</span>
                <span class="muted">{{ formatDateTime(item.createdAt) }}</span>
              </li>
            </ul>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>
