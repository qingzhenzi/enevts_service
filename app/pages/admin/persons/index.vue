<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'

definePageMeta({ layout: 'admin' })
useHead({ title: '人员库 · Enevts Admin' })

const requestFetch = useRequestFetch()

const qInput = ref('')
const q = ref('')
const statusFilter = ref('active')
const page = ref(1)
const limit = 20

const { data, pending, error, refresh } = await useAsyncData(
  'admin-persons',
  () => requestFetch<any>('/api/admin/persons', {
    query: { q: q.value || undefined, status: statusFilter.value === 'all' ? undefined : statusFilter.value, limit, offset: (page.value - 1) * limit },
  }),
  { watch: [q, statusFilter, page] },
)

const total = computed(() => Number(data.value?.total ?? 0))

function onPersonCommand(row: any, command: string) {
  if (command === 'edit') startEdit(row)
  else if (command === 'status') toggleStatus(row)
  else toggleArchive(row)
}

function onFaceVisible(value: boolean) {
  if (!value) closeFace()
}

function applySearch() {
  q.value = qInput.value.trim()
  page.value = 1
}

function goPage(next: number) {
  page.value = next
}

const form = reactive({ uid: '', name: '', department: '' })
const creating = ref(false)
const createVisible = ref(false)

async function createPerson() {
  if (!form.name.trim()) {
    ElMessage.warning('姓名必填')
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
    ElMessage.success('人员已创建')
    form.uid = ''
    form.name = ''
    form.department = ''
    createVisible.value = false
    page.value = 1
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '创建失败'))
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
  if (!editForm.name.trim()) {
    ElMessage.warning('姓名不能为空')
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
    ElMessage.success('已保存')
    editingId.value = null
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '保存失败'))
  }
}

async function toggleStatus(person: any) {
  try {
    await $fetch(`/api/admin/persons/${person.id}`, {
      method: 'PATCH',
      body: { status: person.status === 'active' ? 'disabled' : 'active' },
    })
    ElMessage.success(person.status === 'active' ? '已停用' : '已启用')
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '操作失败'))
  }
}

async function toggleArchive(person: any) {
  const archived = person.status === 'archived'
  const next = archived ? 'active' : 'archived'
  const verb = archived ? '恢复' : '归档'
  const message = archived
    ? `确定要恢复人员「${person.name}」吗？恢复后设备上报重新接受；已删除的人脸不会恢复，需要重新采集。`
    : `确定要归档人员「${person.name}」吗？归档后设备上报会被拒绝，历史记录保留；将自动删除人脸模板（若已登记）。`

  try {
    await ElMessageBox.confirm(
      message,
      `${verb}人员`,
      { type: 'warning', confirmButtonText: verb, cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  try {
    const result = await $fetch<any>(`/api/admin/persons/${person.id}`, {
      method: 'PATCH',
      body: { status: next },
    })
    if (result?.faceDeletion?.warning) {
      ElMessage.warning(result.faceDeletion.warning)
    } else if (result?.faceDeletion?.attempted) {
      ElMessage.success(`已${verb}并清理人脸登记`)
    } else {
      ElMessage.success(`已${verb}`)
    }
    await refresh()
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, `${verb}失败`))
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

function faceTagType(status?: string) {
  if (status === 'active') return 'success'
  if (status === 'delete_pending' || status === 'pending') return 'warning'
  if (status === 'failed') return 'danger'
  return 'info'
}

function statusLabel(status: string) {
  if (status === 'archived') return '已归档'
  if (status === 'disabled') return '停用'
  return '在册'
}

function statusTagType(status: string) {
  if (status === 'archived') return 'warning'
  if (status === 'disabled') return 'info'
  return 'success'
}

const faceVisible = ref(false)
const faceTarget = ref<any>(null)
const faceDetail = ref<any>(null)
const faceLoading = ref(false)
const faceError = ref('')
const faceCode = ref<any>(null)
const faceDeleting = ref(false)
const consentVisible = ref(false)
const consentSubmitting = ref(false)
const consentError = ref('')

// 「临时终端」：签发 2 小时有效的网页临时终端凭据，并在新标签打开人脸页自动完成终端认证
// （免填设备 Token/HMAC）；录入登记码仍在人员详情里生成、到终端页录入模式输入。
// 过期时间存 localStorage 供页头显示可用时间，密钥本身只经 sessionStorage 带入新标签一次。
const TEMP_TERMINAL_KEY = 'enevts.pendingTempTerminal'
// localStorage 标记：点击「临时终端」时同步写入，人脸页据此知道要等一枚正在签发的临时凭据并轮询拉取。
// 不能只靠 opener/sessionStorage：兜底链接带 rel=noopener、部分移动浏览器会切断 opener，凭据就传不过去。
const TEMP_TERMINAL_PENDING_KEY = 'enevts.pendingTempTerminal:pending'
const TEMP_TERMINAL_INFO_KEY = 'enevts.temp-terminal.v1'
const TEMP_TERMINAL_MINUTES = 120
const tempTerminalOpening = ref(false)
// 点「临时终端」先弹窗选识别模式/打卡方向（并明确提示这是临时终端），确定后才签发创建。
const tempDialogVisible = ref(false)
const tempTerminalForm = reactive({
  mode: 'identify' as 'identify' | 'verify',
  direction: 'in' as 'in' | 'out',
  personUid: '',
})

async function confirmTempTerminal() {
  if (tempTerminalForm.mode === 'verify' && !tempTerminalForm.personUid.trim()) {
    ElMessage.warning('1:1 核验模式需要填写人员 UID')
    return
  }
  tempDialogVisible.value = false
  await openTempTerminal()
}
const tempTerminalFallback = ref(false)
let tempTerminalCleanupTimer: ReturnType<typeof setTimeout> | null = null
const tempTerminalExpiresAt = ref(0)
const tempNow = ref(Date.now())
let tempTerminalTimer: ReturnType<typeof setInterval> | null = null

function readTempTerminalInfo() {
  try {
    const raw = localStorage.getItem(TEMP_TERMINAL_INFO_KEY) || ''
    if (!raw) {
      tempTerminalExpiresAt.value = 0
      return
    }
    const exp = new Date(JSON.parse(raw).expiresAt || '').getTime()
    tempTerminalExpiresAt.value = Number.isFinite(exp) && exp > Date.now() ? exp : 0
    if (!tempTerminalExpiresAt.value) localStorage.removeItem(TEMP_TERMINAL_INFO_KEY)
  }
  catch {
    tempTerminalExpiresAt.value = 0
  }
}

const tempTerminalHint = computed(() => {
  if (!tempTerminalExpiresAt.value || tempTerminalExpiresAt.value <= tempNow.value) return ''
  const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }).format(tempTerminalExpiresAt.value)
  const mins = Math.max(1, Math.ceil((tempTerminalExpiresAt.value - tempNow.value) / 60_000))
  return `可用至 ${time}（剩余约 ${mins} 分钟）`
})

function clearPendingTempTerminal() {
  try { sessionStorage.removeItem(TEMP_TERMINAL_KEY) } catch { /* ignore */ }
  try { localStorage.removeItem(TEMP_TERMINAL_KEY) } catch { /* ignore */ }
  try { localStorage.removeItem(TEMP_TERMINAL_PENDING_KEY) } catch { /* ignore */ }
}

async function openTempTerminal() {
  if (tempTerminalOpening.value) return
  tempTerminalOpening.value = true
  tempTerminalFallback.value = false
  // 必须在点击同步上下文里先开窗：等 fetch 返回再 window.open 会被移动端浏览器弹窗拦截。
  // 新标签先打开人脸页，签发完成后把凭据直接写进它的 sessionStorage（同源可达），
  // 它那边的消费逻辑也会轮询本标签的 sessionStorage，两种方式互为兜底。
  let win: Window | null = null
  // 同步写入「正在签发」标记：新标签人脸页挂载时据此轮询等待凭据落到 localStorage（不依赖 opener）。
  try { localStorage.setItem(TEMP_TERMINAL_PENDING_KEY, String(Date.now())) } catch { /* ignore */ }
  try { win = window.open('/device/face', '_blank') } catch { win = null }
  try {
    const result = await $fetch<any>('/api/admin/face/temp-terminal', {
      method: 'POST',
      body: { minutes: TEMP_TERMINAL_MINUTES },
    })
    const expiresAt = String(result.expiresAt || '')
    // 只带令牌进新标签：人脸页凭令牌自动拉取 HMAC 密钥（仅临时终端令牌可拉取），密钥不经手本标签。
    const payload = JSON.stringify({
      token: result.token,
      expiresAt,
      mode: tempTerminalForm.mode,
      direction: tempTerminalForm.direction,
      personUid: tempTerminalForm.personUid.trim(),
    })
    try {
      sessionStorage.setItem(TEMP_TERMINAL_KEY, payload)
      // 同源 localStorage 兜底：opener 被切断的新标签也能拿到凭据（人脸页消费后立即清除）。
      localStorage.setItem(TEMP_TERMINAL_KEY, payload)
      localStorage.setItem(TEMP_TERMINAL_INFO_KEY, JSON.stringify({
        expiresAt,
        devicePublicId: result.device?.publicId || 'web-temp-terminal',
      }))
    } catch { /* ignore */ }
    readTempTerminalInfo()
    tempNow.value = Date.now()
    if (win) {
      try { win.sessionStorage.setItem(TEMP_TERMINAL_KEY, payload) } catch { /* 新标签会自行轮询本标签 */ }
      ElMessage.success(`临时终端已签发（${TEMP_TERMINAL_MINUTES / 60} 小时），人脸页将自动完成终端认证`)
      if (tempTerminalCleanupTimer) clearTimeout(tempTerminalCleanupTimer)
      tempTerminalCleanupTimer = setTimeout(clearPendingTempTerminal, 60_000)
    }
    else {
      // 浏览器拦截了预开窗口：页面顶部会出现兜底链接，点它同样会把授权带入新标签。
      tempTerminalFallback.value = true
      ElMessage.warning('临时终端已签发，但浏览器拦截了自动打开的新窗口，请点页面顶部提示中的链接打开')
    }
  }
  catch (err) {
    try { win?.close() } catch { /* ignore */ }
    ElMessage.error(apiErrorMessage(err, '签发临时终端失败'))
  }
  finally {
    tempTerminalOpening.value = false
  }
}

onMounted(() => {
  readTempTerminalInfo()
  tempTerminalTimer = setInterval(() => {
    tempNow.value = Date.now()
    readTempTerminalInfo()
  }, 30_000)
})

onBeforeUnmount(() => {
  if (tempTerminalTimer) clearInterval(tempTerminalTimer)
})

const consentForm = reactive({
  accepted: false,
  version: 'v1',
  retentionDays: 365,
  groupId: 'default',
  note: '',
})

const canSubmitConsent = computed(() => (
  consentForm.accepted
  && consentForm.version.trim().length > 0
  && Number.isInteger(consentForm.retentionDays)
  && consentForm.retentionDays >= 1
  && consentForm.retentionDays <= 3650
  && consentForm.groupId.trim().length > 0
))

async function loadFaceDetail(personId: number) {
  faceDetail.value = await $fetch(`/api/admin/persons/${personId}/face`)
}

async function openFace(person: any) {
  pendingOpenFacePageAfterConsent.value = false
  faceTarget.value = person
  faceVisible.value = true
  faceDetail.value = null
  faceCode.value = null
  faceError.value = ''
  faceDeleting.value = false
  consentVisible.value = false
  consentSubmitting.value = false
  consentError.value = ''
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
  pendingOpenFacePageAfterConsent.value = false
  faceVisible.value = false
  faceTarget.value = null
  faceDetail.value = null
  faceCode.value = null
  faceError.value = ''
  consentVisible.value = false
}

function openConsentDialog() {
  if (!faceTarget.value || !faceDetail.value) return
  const face = faceDetail.value.face
  consentForm.accepted = false
  consentForm.version = face?.consentVersion || 'v1'
  consentForm.retentionDays = 365
  consentForm.groupId = face?.groupId || 'default'
  consentForm.note = face?.consentNote || ''
  consentError.value = ''
  consentVisible.value = true
}

async function submitConsent() {
  if (!faceTarget.value) return
  if (!canSubmitConsent.value) {
    consentError.value = '请先确认已取得单独同意，并填写完整的同意信息'
    return
  }

  consentError.value = ''
  consentSubmitting.value = true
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
    consentVisible.value = false
    await loadFaceDetail(faceTarget.value.id)
    await refresh()
    ElMessage.success('已记录单独同意并生成登记码')
  } catch (err) {
    consentError.value = apiErrorMessage(err, '生成登记码失败')
  } finally {
    consentSubmitting.value = false
  }
}

async function copyEnrollCode() {
  const code = faceCode.value?.enrollment?.code
  if (!code) return
  try {
    await navigator.clipboard.writeText(code)
    ElMessage.success('登记码已复制')
  } catch {
    faceError.value = '复制失败，请手动抄写登记码'
  }
}

async function deleteFace() {
  if (!faceTarget.value) return

  try {
    await ElMessageBox.confirm(
      `确认删除「${faceTarget.value.name}」的人脸模板？人脸服务会真正删除模板并清理本地存储，控制面只保留删除状态和审计记录，不保留模板或图像；删除后需要重新采集。`,
      '删除人脸',
      { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

  faceError.value = ''
  faceDeleting.value = true
  try {
    await $fetch(`/api/admin/persons/${faceTarget.value.id}/face`, { method: 'DELETE' })
    faceCode.value = null
    await loadFaceDetail(faceTarget.value.id)
    await refresh()
    ElMessage.success('人脸模板已真正删除')
  } catch (err) {
    faceError.value = apiErrorMessage(err, '删除失败')
  } finally {
    faceDeleting.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>人员库</h1>
        <p class="muted">uid 默认自动生成、可留空；设备上报时用它定位人员</p>
      </div>
      <div class="head-actions">
        <span class="muted">{{ total }} 人</span>
        <span v-if="tempTerminalHint" class="muted temp-terminal-avail">{{ tempTerminalHint }}</span>
        <el-button type="primary" @click="createVisible = true">新增人员</el-button>
        <el-button plain type="success" :loading="tempTerminalOpening" title="签发 2 小时有效的网页临时终端并在新标签打开人脸页自动完成终端认证；重新签发会使之前打开的临时终端失效" @click="tempDialogVisible = true">临时终端</el-button>
      </div>
    </header>

    <el-alert
      v-if="tempTerminalFallback"
      type="warning"
      :closable="true"
      show-icon
      style="margin-bottom: 10px;"
      @close="tempTerminalFallback = false; clearPendingTempTerminal()"
    >
      临时终端已签发，但浏览器拦截了自动打开的新窗口：
      <a href="/device/face" target="_blank" rel="noopener" class="temp-terminal-link">点此打开人脸页</a>
      （会自动完成终端认证，授权会带入新标签）
    </el-alert>

    <el-card shadow="never">
      <div class="toolbar">
        <el-form inline @submit.prevent="applySearch">
          <el-form-item>
            <el-input
              v-model="qInput"
              placeholder="搜索编号、uid、姓名或部门"
              clearable
              class="search-input"
              @keyup.enter="applySearch"
            />
          </el-form-item>
          <el-form-item>
            <el-select v-model="statusFilter" style="width: 130px;" @change="applySearch">
              <el-option label="在册" value="active" />
              <el-option label="停用" value="disabled" />
              <el-option label="已归档" value="archived" />
              <el-option label="全部状态" value="all" />
            </el-select>
          </el-form-item>
          <el-form-item>
            <el-button type="primary" @click="applySearch">搜索</el-button>
            <el-button @click="qInput = ''; statusFilter = 'active'; applySearch()">重置</el-button>
          </el-form-item>
        </el-form>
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
        row-key="id"
        stripe
        empty-text="还没有人员，点右上角新增"
      >
        <el-table-column label="编号" width="120">
          <template #default="{ row }">
            <span class="mono muted">{{ row.code || '—' }}</span>
          </template>
        </el-table-column>

        <el-table-column label="uid" width="130">
          <template #default="{ row }">
            <span class="mono">{{ row.uid }}</span>
          </template>
        </el-table-column>

        <el-table-column label="姓名" min-width="100">
          <template #default="{ row }">
            <el-input v-if="editingId === row.id" v-model="editForm.name" size="small" />
            <span v-else class="strong">{{ row.name }}</span>
          </template>
        </el-table-column>

        <el-table-column label="部门" min-width="90">
          <template #default="{ row }">
            <el-input v-if="editingId === row.id" v-model="editForm.department" size="small" />
            <span v-else>{{ row.department || '—' }}</span>
          </template>
        </el-table-column>

        <el-table-column label="状态" width="76">
          <template #default="{ row }">
            <el-tag :type="statusTagType(row.status)" effect="light">{{ statusLabel(row.status) }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="人脸" width="84">
          <template #default="{ row }">
            <el-tag :type="faceTagType(row.face?.status)" effect="light">{{ faceStatusLabel(row.face?.status) }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="创建时间" width="160">
          <template #default="{ row }">
            <span class="muted">{{ formatDateTime(row.createdAt) }}</span>
          </template>
        </el-table-column>

        <el-table-column label="操作" width="262" align="right">
          <template #default="{ row }">
            <template v-if="editingId === row.id">
              <el-button size="small" type="primary" @click="saveEdit(row)">保存</el-button>
              <el-button size="small" @click="cancelEdit">取消</el-button>
            </template>

            <template v-else>
              <div class="row-actions">
                <el-button size="small" type="primary" plain @click="openFace(row)">人脸</el-button>
                <el-button size="small" @click="navigateTo(`/admin/persons/${row.id}`)">记录</el-button>
                <el-dropdown trigger="click" @command="command => onPersonCommand(row, command)">
                  <el-button size="small" plain>更多</el-button>
                  <template #dropdown>
                    <el-dropdown-menu>
                      <el-dropdown-item command="edit">编辑</el-dropdown-item>
                      <el-dropdown-item v-if="row.status !== 'archived'" command="status">
                        {{ row.status === 'active' ? '停用' : '启用' }}
                      </el-dropdown-item>
                      <el-dropdown-item command="archive" divided>
                        {{ row.status === 'archived' ? '恢复' : '归档' }}
                      </el-dropdown-item>
                    </el-dropdown-menu>
                  </template>
                </el-dropdown>
              </div>
            </template>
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

    <!-- 新增人员 -->
    <el-dialog v-model="tempDialogVisible" title="创建临时终端" width="480px">
      <el-alert type="warning" :closable="false" show-icon style="margin-bottom: 12px;">
        临时终端仅在当前浏览器临时使用，授权有效期 2 小时，到期后人脸页会自动退出；重新签发会使之前打开的临时终端立即失效。
      </el-alert>
      <el-form label-width="90px">
        <el-form-item label="识别模式">
          <el-select v-model="tempTerminalForm.mode" style="width: 100%;">
            <el-option label="自动识别（1:N）" value="identify" />
            <el-option label="人员 UID 核验（1:1）" value="verify" />
          </el-select>
        </el-form-item>
        <el-form-item v-if="tempTerminalForm.mode === 'verify'" label="人员 UID">
          <el-input v-model="tempTerminalForm.personUid" placeholder="核验目标人员的 uid" />
        </el-form-item>
        <el-form-item label="打卡方向">
          <el-select v-model="tempTerminalForm.direction" style="width: 100%;">
            <el-option label="进入" value="in" />
            <el-option label="离开" value="out" />
          </el-select>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="tempDialogVisible = false">取消</el-button>
        <el-button type="primary" :loading="tempTerminalOpening" @click="confirmTempTerminal">确定创建并打开人脸页</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="createVisible" title="新增人员" width="520px">
      <el-form label-position="top" @submit.prevent="createPerson">
        <el-form-item label="姓名">
          <el-input v-model="form.name" placeholder="张三" />
        </el-form-item>
        <el-form-item label="uid / 卡号（留空自动生成）">
          <el-input v-model="form.uid" placeholder="例如 1001" />
        </el-form-item>
        <el-form-item label="部门">
          <el-input v-model="form.department" placeholder="研发部" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="createVisible = false">取消</el-button>
        <el-button type="primary" :loading="creating" @click="createPerson">创建人员</el-button>
      </template>
    </el-dialog>

    <!-- 人脸登记 / 删除 -->
    <el-dialog
      :model-value="faceVisible"
      width="720px"
      top="5vh"
      :close-on-click-modal="!faceDeleting"
      :show-close="!faceDeleting"
      @update:model-value="onFaceVisible"
    >
      <template #header>
        <div v-if="faceTarget">
          <div style="font-size: 16px; font-weight: 650;">人脸 · {{ faceTarget.name }}</div>
          <div class="muted mono" style="font-size: 12px;">uid {{ faceTarget.uid }}</div>
        </div>
      </template>

      <div v-loading="faceLoading">
        <el-alert v-if="faceError" type="error" :closable="false" show-icon :title="faceError" style="margin-bottom: 14px;" />

        <template v-if="faceDetail">
          <el-descriptions :column="2" size="small" border>
            <el-descriptions-item label="状态">
              <el-tag :type="faceTagType(faceDetail.face?.status)" effect="light">{{ faceStatusLabel(faceDetail.face?.status) }}</el-tag>
            </el-descriptions-item>
            <el-descriptions-item label="同意版本">{{ faceDetail.face?.consentVersion || '—' }}</el-descriptions-item>
            <el-descriptions-item label="保存至">{{ formatDateTime(faceDetail.face?.retentionUntil) }}</el-descriptions-item>
            <el-descriptions-item label="分组">{{ faceDetail.face?.groupId || '—' }}</el-descriptions-item>
            <el-descriptions-item label="录入时间">{{ formatDateTime(faceDetail.face?.enrolledAt) }}</el-descriptions-item>
            <el-descriptions-item label="最近验证">{{ formatDateTime(faceDetail.face?.lastVerifiedAt) }}</el-descriptions-item>
            <el-descriptions-item v-if="faceDetail.face?.subjectId" label="subject" :span="2">
              <code class="mono">{{ faceDetail.face.subjectId }}</code>
            </el-descriptions-item>
            <el-descriptions-item v-if="faceDetail.face?.consentNote" label="同意说明" :span="2">
              {{ faceDetail.face.consentNote }}
            </el-descriptions-item>
          </el-descriptions>

          <div class="face-actions">
            <el-button
              v-if="faceDetail.face?.status !== 'active'"
              type="primary"
              :disabled="faceDeleting"
              @click="openConsentDialog"
            >
              生成登记码
            </el-button>
            <el-button
              v-if="faceDetail.face?.status === 'active'"
              :disabled="faceDeleting"
              @click="openConsentDialog"
            >
              重新采集 / 更新同意
            </el-button>
            <el-button
              v-if="faceDetail.face?.status && faceDetail.face.status !== 'none' && faceDetail.face.status !== 'deleted'"
              type="danger"
              plain
              :loading="faceDeleting"
              @click="deleteFace"
            >
              删除人脸
            </el-button>
          </div>

          <el-card v-if="faceCode" shadow="never" class="notice" style="margin-top: 10px;">
            <div class="notice-head">
              <h2>一次性登记码</h2>
              <div>
                <el-button size="small" @click="copyEnrollCode">复制</el-button>
              </div>
            </div>
            <code class="secret">{{ faceCode.enrollment.code }}</code>
            <p class="muted">有效期至 {{ formatDateTime(faceCode.enrollment.expiresAt) }}，只能使用一次。</p>
            <p class="muted" style="margin-top: 8px;">
              点人员库右上角「临时终端」会在新标签打开已自动完成终端认证的刷脸终端页，在录入模式输入上面的登记码后按提示采集；也可以把登记码拿到门禁终端录入。控制面验证回执后状态变为「已启用」。
            </p>
          </el-card>

          <div v-if="faceDetail.audits?.length" style="margin-top: 12px;">
            <h3 style="font-size: 13px; margin-bottom: 6px;">最近人脸操作</h3>
            <div class="activity-scroll">
              <ul class="activity-list">
                <li v-for="item in faceDetail.audits" :key="item.id">
                  <el-tag size="small" type="info">{{ item.action }}</el-tag>
                  <span>{{ item.outcome }}</span>
                  <span class="muted">{{ formatDateTime(item.createdAt) }}</span>
                </li>
              </ul>
            </div>
          </div>
        </template>
      </div>

      <template #footer>
        <el-button :disabled="faceDeleting" @click="closeFace">关闭</el-button>
      </template>
    </el-dialog>

    <!-- 人脸信息处理的单独同意单独弹窗，避免和登记码操作混在一起 -->
    <el-dialog
      v-model="consentVisible"
      width="640px"
      top="8vh"
      append-to-body
      :close-on-click-modal="false"
      :close-on-press-escape="!consentSubmitting"
      :show-close="!consentSubmitting"
      @closed="consentError = ''"
    >
      <template #header>
        <div>
          <div class="consent-title">人脸信息处理单独同意</div>
          <div class="muted mono" style="font-size: 12px;">
            {{ faceTarget?.name }} · uid {{ faceTarget?.uid }}
          </div>
        </div>
      </template>

      <div class="consent-dialog">
        <el-alert
          type="warning"
          :closable="false"
          show-icon
          title="采集前请向本人说明以下内容，并取得单独同意"
        />

        <div class="consent-points">
          <div class="consent-point">
            <span>使用目的</span>
            <strong>门禁人脸核验与考勤打卡</strong>
          </div>
          <div class="consent-point">
            <span>处理方式</span>
            <strong>图像只发送到独立人脸服务，控制面不保存图像和向量</strong>
          </div>
          <div class="consent-point">
            <span>保存期限</span>
            <strong>从提交当天起计算，到期或删除后清理</strong>
          </div>
          <div class="consent-point">
            <span>本人权利</span>
            <strong>可随时要求查询、更正或删除人脸信息</strong>
          </div>
        </div>

        <div class="consent-confirm">
          <el-checkbox v-model="consentForm.accepted" :disabled="consentSubmitting">
            已向本人告知上述内容，并取得人脸信息处理的单独同意
          </el-checkbox>
        </div>

        <el-form label-position="top" class="consent-form" @submit.prevent="submitConsent">
          <el-row :gutter="12">
            <el-col :span="8">
              <el-form-item label="同意版本" required>
                <el-input v-model="consentForm.version" placeholder="例如 v1" :disabled="consentSubmitting" />
              </el-form-item>
            </el-col>
            <el-col :span="8">
              <el-form-item label="保存期限（天）" required>
                <el-input-number
                  v-model="consentForm.retentionDays"
                  :min="1"
                  :max="3650"
                  controls-position="right"
                  style="width: 100%;"
                  :disabled="consentSubmitting"
                />
              </el-form-item>
            </el-col>
            <el-col :span="8">
              <el-form-item label="1:N 分组" required>
                <el-input v-model="consentForm.groupId" placeholder="default" :disabled="consentSubmitting" />
              </el-form-item>
            </el-col>
            <el-col :span="24">
              <el-form-item label="同意说明 / 凭据（可选）">
                <el-input
                  v-model="consentForm.note"
                  type="textarea"
                  :rows="2"
                  placeholder="纸质同意书编号、OA 审批单号等"
                  :disabled="consentSubmitting"
                />
              </el-form-item>
            </el-col>
          </el-row>
        </el-form>

        <el-alert
          v-if="consentError"
          type="error"
          :closable="false"
          show-icon
          :title="consentError"
        />

        <p class="muted consent-tip">
          保存期限从提交当天起算；生成登记码后请在有效期内到门禁终端完成采集。
        </p>
      </div>

      <template #footer>
        <el-button :disabled="consentSubmitting" @click="consentVisible = false">取消</el-button>
        <el-button
          type="primary"
          :loading="consentSubmitting"
          :disabled="!canSubmitConsent"
          @click="submitConsent"
        >
          确认同意并生成登记码
        </el-button>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped>
.head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.temp-terminal-avail {
  white-space: nowrap;
}

.temp-terminal-link {
  font-weight: 600;
  text-decoration: underline;
}

.search-input {
  width: 240px;
}

.toolbar {
  margin-bottom: 4px;
}

.toolbar :deep(.el-form-item) {
  margin-bottom: 0;
  margin-right: 10px;
}

.mono {
  font-family: var(--mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 10px;
}

.row-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
}

.row-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

.face-actions {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.consent-title {
  font-size: 16px;
  font-weight: 650;
}

.consent-dialog {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.consent-points {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.consent-point {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 10px 12px;
  border: 1px solid #e2e8f0;
  border-radius: 10px;
  background: #f8fafc;
}

.consent-point span {
  color: #64748b;
  font-size: 12px;
}

.consent-point strong {
  color: #0f172a;
  font-size: 13px;
  font-weight: 500;
  line-height: 1.5;
}

.consent-confirm {
  padding: 10px 12px;
  border: 1px solid #fde68a;
  border-radius: 10px;
  background: #fffbeb;
}

.consent-confirm :deep(.el-checkbox) {
  height: auto;
  white-space: normal;
}

.consent-confirm :deep(.el-checkbox__label) {
  line-height: 1.5;
  white-space: normal;
}

.consent-form :deep(.el-form-item) {
  margin-bottom: 10px;
}

.consent-tip {
  margin: 0;
  font-size: 12px;
}

.notice-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 10px;
}

.notice-head h2 {
  font-size: 15px;
  font-weight: 650;
}

.notice :deep(.el-card__body) {
  padding: 12px 14px;
}

.secret {
  display: block;
  padding: 10px 12px;
  background: #101828;
  color: #f8fafc;
  border-radius: 8px;
  font-size: 18px;
  letter-spacing: 1px;
  margin-bottom: 10px;
}

.activity-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.activity-scroll {
  max-height: 132px;
  overflow-y: auto;
  padding-right: 4px;
}

.activity-list li {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 13px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

:deep(.el-table td.el-table__cell),
:deep(.el-table th.el-table__cell) {
  padding: 5px 0;
}
</style>
