<script setup lang="ts">
import { ElMessage, ElMessageBox } from 'element-plus'
import { DEFAULT_TERMINAL_BRAND } from '~~/shared/terminal'

definePageMeta({ layout: 'admin' })
useHead({ title: '设备 · Enevts Admin' })

const requestFetch = useRequestFetch()
const route = useRoute()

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

type FaceMode = 'verify' | 'identify' | 'both'

const FACE_MODE_OPTIONS: Array<{ value: FaceMode, label: string }> = [
  { value: 'verify', label: '仅 1:1 核验' },
  { value: 'identify', label: '仅 1:N 识别' },
  { value: 'both', label: '1:1 + 1:N' },
]

/** 与服务端 normalizeFaceMode 保持一致：提交时未配置/非法值按 verify（最小权限）处理 */
function normalizeFaceMode(value: unknown): FaceMode {
  return value === 'identify' || value === 'both' ? value : 'verify'
}

function faceModeLabel(value: unknown) {
  // 老设备没有 meta.faceMode：服务端仍按全局开关放行，这里不能显示成“仅 1:1”
  if (value === undefined || value === null || value === '') return '未配置（按全局开关）'
  return FACE_MODE_OPTIONS.find(option => option.value === normalizeFaceMode(value))!.label
}

/** 下拉框的当前值：未配置单独显示；非法值按服务端语义落到 verify */
function faceModeSelectValue(value: unknown) {
  if (value === undefined || value === null || value === '') return ''
  return normalizeFaceMode(value)
}

type SecurityLevel = 'L1' | 'L2'

const SECURITY_LEVEL_OPTIONS: Array<{ value: SecurityLevel, label: string }> = [
  { value: 'L1', label: 'L1 标准（RGB 活体 + 卡/PIN 兜底）' },
  { value: 'L2', label: 'L2 加强（人脸 + 卡/PIN，关闭 1:N）' },
]

/** 与服务端 normalizeSecurityLevel 保持一致：未配置/非法值按 L1（最小权限） */
function normalizeSecurityLevel(value: unknown): SecurityLevel {
  return typeof value === 'string' && value.trim().toUpperCase() === 'L2' ? 'L2' : 'L1'
}

function securityLevelLabel(value: unknown) {
  return SECURITY_LEVEL_OPTIONS.find(option => option.value === normalizeSecurityLevel(value))!.label
}

type FrameMode = 'off' | 'optional' | 'required'

const FRAME_MODE_OPTIONS: Array<{ value: FrameMode, label: string }> = [
  { value: 'off', label: 'off（单帧，兼容旧终端）' },
  { value: 'optional', label: 'optional（多帧时要求共识，单帧放行）' },
  { value: 'required', label: 'required（必须多帧且共识通过）' },
]

/** 与服务端 normalizeFrameMode 保持一致：未配置/非法值按 off，旧终端单帧兼容 */
function normalizeFrameMode(value: unknown): FrameMode {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return text === 'optional' || text === 'required' ? text : 'off'
}

function frameModeLabel(value: unknown) {
  return FRAME_MODE_OPTIONS.find(option => option.value === normalizeFrameMode(value))!.label
}

type DeviceKindValue = 'terminal' | 'door' | 'lamp' | 'speaker' | 'display' | 'sensor' | 'gateway'
type DeviceTransportValue = 'http' | 'ws' | 'mqtt' | 'local'

const KIND_OPTIONS: Array<{ value: DeviceKindValue, label: string }> = [
  { value: 'terminal', label: '识别终端' },
  { value: 'door', label: '门锁' },
  { value: 'lamp', label: '灯 / 继电器' },
  { value: 'speaker', label: '音响 / 播报器' },
  { value: 'display', label: '屏 / 广告机' },
  { value: 'sensor', label: '传感器' },
  { value: 'gateway', label: '边缘网关' },
]

const TRANSPORT_OPTIONS: Array<{ value: DeviceTransportValue, label: string }> = [
  { value: 'http', label: 'HTTP（心跳/打卡）' },
  { value: 'ws', label: 'WebSocket（下行控制）' },
  { value: 'mqtt', label: 'MQTT（P2）' },
  { value: 'local', label: '本地' },
]

/** 与 server/utils/automation/capabilities.ts 的默认白名单保持一致（仅用于勾选展示） */
const KIND_CAPABILITIES: Record<DeviceKindValue, string[]> = {
  terminal: ['face.verify', 'face.identify', 'relay.pulse'],
  door: ['door.unlock', 'door.hold', 'door.state'],
  lamp: ['lamp.on', 'lamp.off', 'lamp.toggle', 'lamp.set'],
  speaker: ['speaker.tts', 'speaker.play'],
  display: ['display.show'],
  sensor: ['sensor.door', 'sensor.motion'],
  gateway: ['gateway.bridge'],
}

const CAPABILITY_LABELS: Record<string, string> = {
  'face.verify': '人脸核验 1:1',
  'face.identify': '人脸识别 1:N',
  'relay.pulse': '继电器脉冲',
  'door.unlock': '开锁脉冲',
  'door.hold': '常开保持',
  'door.state': '门磁/锁舌状态',
  'lamp.on': '开灯',
  'lamp.off': '关灯',
  'lamp.toggle': '切换灯',
  'lamp.set': '设置亮度',
  'speaker.tts': '语音播报',
  'speaker.play': '播放音效',
  'display.show': '显示模板',
  'sensor.door': '门磁',
  'sensor.motion': '人体感应',
  'gateway.bridge': '协议桥接',
}

function kindLabel(value: unknown) {
  return KIND_OPTIONS.find(option => option.value === value)?.label ?? String(value ?? '识别终端')
}

function transportLabel(value: unknown) {
  return TRANSPORT_OPTIONS.find(option => option.value === value)?.label ?? String(value ?? 'http')
}

function kindBadgeClass(value: unknown) {
  if (value === 'door') return 'badge-warn'
  if (value === 'terminal') return 'badge-muted'
  return 'badge-ok'
}

function capabilityOptions(kind: unknown): string[] {
  return KIND_CAPABILITIES[kind as DeviceKindValue] ?? []
}

function capabilityLabel(capability: string) {
  return CAPABILITY_LABELS[capability] ?? capability
}

const form = reactive({
  name: '',
  publicId: '',
  location: '',
  brandMark: '',
  kind: 'terminal' as DeviceKindValue,
  transport: 'http' as DeviceTransportValue,
  faceGroup: '',
  faceMode: 'both' as FaceMode,
  securityLevel: 'L1' as SecurityLevel,
  frameMode: 'off' as FrameMode,
  heartbeatIntervalSec: 60,
})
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
    const meta: Record<string, unknown> = {
      faceMode: form.faceMode,
      securityLevel: form.securityLevel,
      frameMode: form.frameMode,
    }
    if (form.faceGroup.trim()) meta.faceGroup = form.faceGroup.trim()
    if (form.brandMark.trim()) meta.brandMark = form.brandMark.trim()

    const result = await $fetch<any>('/api/admin/devices', {
      method: 'POST',
      body: {
        name: form.name.trim(),
        publicId: form.publicId.trim() || undefined,
        location: form.location.trim() || undefined,
        kind: form.kind,
        transport: form.transport,
        meta,
        heartbeatIntervalSec: Number(form.heartbeatIntervalSec) || undefined,
      },
    })

    showCredentials('设备已创建，凭据只显示一次', result.token.value, result.secret)
    form.name = ''
    form.publicId = ''
    form.location = ''
    form.brandMark = ''
    form.kind = 'terminal'
    form.transport = 'http'
    form.faceGroup = ''
    form.faceMode = 'both'
    form.securityLevel = 'L1'
    form.frameMode = 'off'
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

async function editFaceGroup(device: any) {
  const current = String(device.meta?.faceGroup ?? '')
  let value: string
  try {
    const result = await ElMessageBox.prompt('人脸分组（1:N 检索用，留空恢复默认）', '修改人脸分组', {
      inputValue: current,
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    })
    value = result.value ?? ''
  } catch {
    return
  }

  const meta = { ...(device.meta ?? {}) }
  if (value.trim()) meta.faceGroup = value.trim()
  else delete meta.faceGroup

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { meta } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改人脸分组失败'))
  }
}

async function editBrandMark(device: any) {
  const current = String(device.meta?.brandMark || DEFAULT_TERMINAL_BRAND)
  let value: string
  try {
    const result = await ElMessageBox.prompt('设备标识（显示在终端休眠页和底部，留空恢复默认）', '修改设备标识', {
      inputValue: current,
      confirmButtonText: '保存',
      cancelButtonText: '取消',
    })
    value = result.value ?? ''
  } catch {
    return
  }

  const mark = value.trim()
  if (mark.length > 120) {
    ElMessage.error('设备标识不能超过 120 个字符')
    return
  }
  const meta = { ...(device.meta ?? {}) }
  if (mark) meta.brandMark = mark
  else delete meta.brandMark

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { meta } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改设备标识失败'))
  }
}

/** 修改人脸模式时必须展开原 meta，避免把 faceGroup 等其它字段覆盖掉 */
async function editFaceMode(device: any, value: string) {
  const mode = normalizeFaceMode(value)
  const meta = { ...(device.meta ?? {}), faceMode: mode }

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { meta } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改人脸模式失败'))
    await refreshDetail(device.id)
  }
}

/** 安全等级同样要保留 faceGroup/faceMode */
async function editSecurityLevel(device: any, value: string) {
  const level = normalizeSecurityLevel(value)
  const meta = { ...(device.meta ?? {}), securityLevel: level }

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { meta } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改安全等级失败'))
    await refreshDetail(device.id)
  }
}

/** 多帧策略：off/optional/required 都写回 meta，保留 faceGroup/faceMode/securityLevel */
async function editFrameMode(device: any, value: string) {
  const mode = normalizeFrameMode(value)
  const meta = { ...(device.meta ?? {}), frameMode: mode }

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { meta } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改多帧策略失败'))
    await refreshDetail(device.id)
  }
}

function hasCapability(device: any, capability: string) {
  const declared = Array.isArray(device.capabilities) ? device.capabilities : []
  // 老设备 capabilities 为 NULL 时按 kind 默认能力（与执行引擎的宽松语义一致）
  if (!declared.length) return capabilityOptions(device.kind).includes(capability)
  return declared.includes(capability)
}

async function editKind(device: any, value: string) {
  const kind = value as DeviceKindValue
  if (kind === device.kind) return
  try {
    await ElMessageBox.confirm(
      `把「${device.name}」改为「${kindLabel(kind)}」？能力会重置为该类型的默认值。`,
      '修改设备类型',
      { type: 'warning', confirmButtonText: '修改', cancelButtonText: '取消' },
    )
  } catch {
    await refreshDetail(device.id)
    return
  }

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { kind } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改设备类型失败'))
    await refreshDetail(device.id)
  }
}

async function editTransport(device: any, value: string) {
  const transport = value as DeviceTransportValue
  if (transport === device.transport) return

  try {
    await $fetch(`/api/admin/devices/${device.id}`, { method: 'PATCH', body: { transport } })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改下行通道失败'))
    await refreshDetail(device.id)
  }
}

async function toggleCapability(device: any, capability: string, checked: boolean) {
  const current = new Set<string>()
  for (const item of capabilityOptions(device.kind)) {
    if (hasCapability(device, item)) current.add(item)
  }
  if (checked) current.add(capability)
  else current.delete(capability)

  if (!current.size) {
    ElMessage.error('至少保留一项能力；清空会恢复该类型的默认能力。')
    await refreshDetail(device.id)
    return
  }

  try {
    await $fetch(`/api/admin/devices/${device.id}`, {
      method: 'PATCH',
      body: { capabilities: [...current] },
    })
    await refresh()
    if (detailId.value === device.id) await refreshDetail(device.id)
  } catch (err) {
    ElMessage.error(apiErrorMessage(err, '修改能力失败'))
    await refreshDetail(device.id)
  }
}

async function resetCredentials(device: any) {
  actionError.value = ''
  try {
    await ElMessageBox.confirm(
      `重置「${device.name}」的凭据？旧令牌立即失效，设备需要用新令牌和新签名密钥重新配置。`,
      '重置凭据',
      { type: 'warning', confirmButtonText: '重置', cancelButtonText: '取消' },
    )
  } catch {
    return
  }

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
  try {
    await ElMessageBox.confirm(`吊销令牌 ${token.tokenPrefix}…？`, '吊销令牌', {
      type: 'warning',
      confirmButtonText: '吊销',
      cancelButtonText: '取消',
    })
  } catch {
    return
  }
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
  manual_action: '手动联动',
  kind_changed: '修改设备类型',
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

// 深链：从场景编排双击节点跳到 /admin/devices?deviceId=… 时自动展开详情并滚到该行
async function openDeviceFromQuery() {
  const raw = route.query.deviceId
  const value = Array.isArray(raw) ? raw[0] : raw
  const deviceId = Number(value)
  if (!Number.isInteger(deviceId) || deviceId <= 0) return
  await openDeviceById(deviceId)
}

async function openDeviceById(deviceId: number) {
  let device = (data.value?.items ?? []).find((item: any) => Number(item.id) === deviceId)

  if (!device) {
    // 目标不在当前页：用 publicId 搜索把它拉到第一页，再展开
    let record: any = null
    try {
      record = await $fetch(`/api/admin/devices/${deviceId}`)
    } catch {
      actionError.value = `未找到设备 #${deviceId}`
      return
    }
    const detailRecord = record?.device ?? record
    const publicId = String(detailRecord?.publicId ?? '').trim()
    if (!publicId) {
      actionError.value = `未找到设备 #${deviceId}`
      return
    }
    qInput.value = publicId
    q.value = publicId
    page.value = 1
    await refresh()
    await nextTick()
    device = (data.value?.items ?? []).find((item: any) => Number(item.id) === deviceId)
  }

  if (!device) {
    actionError.value = `未找到设备 #${deviceId}`
    return
  }

  if (detailId.value !== deviceId) await toggleDetail(device)
  await nextTick()
  const row = document.querySelector(`[data-device-row="${deviceId}"]`)
  row?.scrollIntoView({ block: 'center', behavior: 'smooth' })
}

onMounted(() => {
  void openDeviceFromQuery().catch(() => {})
})

const tableRef = ref<any>(null)

function tagType(badgeClass: string) {
  if (badgeClass === 'badge-ok') return 'success'
  if (badgeClass === 'badge-warn') return 'warning'
  if (badgeClass === 'badge-danger') return 'danger'
  return 'info'
}

/** 单行展开：展开新行时收起其它行，并加载详情。 */
async function onExpandChange(row: any, rows: any[]) {
  const expanded = rows.some((item: any) => item.id === row.id)

  if (!expanded) {
    if (detailId.value === row.id) {
      detailId.value = null
      detail.value = null
      history.value = null
    }
    return
  }

  for (const other of rows) {
    if (other.id !== row.id) tableRef.value?.toggleRowExpansion(other, false)
  }

  if (detailId.value === row.id) return
  detailId.value = row.id
  detail.value = null
  history.value = null
  try {
    await loadDetailAndHistory(row.id)
  } catch (err) {
    actionError.value = apiErrorMessage(err, '加载详情失败')
  }
}

</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>设备</h1>
        <p class="muted">每台设备使用「令牌 + HMAC 签名」两层凭据</p>
      </div>
      <div class="head-actions">
        <span class="muted">{{ total }} 台</span>
        <NuxtLink to="/device/face" target="_blank" rel="noopener" class="btn btn-sm">刷脸终端</NuxtLink>
      </div>
    </header>

    <el-card shadow="never">
      <template #header>
        <h2 class="card-title">新增设备</h2>
      </template>

      <el-form label-position="top" @submit.prevent="createDevice">
        <el-row :gutter="12">
          <el-col :sm="12" :md="8">
            <el-form-item label="名称">
              <el-input v-model="form.name" placeholder="前台打卡机" />
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="publicId">
              <el-input v-model="form.publicId" placeholder="留空自动生成" />
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="位置">
              <el-input v-model="form.location" placeholder="1F 大厅" />
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="设备标识">
              <el-input v-model="form.brandMark" maxlength="120" :placeholder="`留空使用默认：${DEFAULT_TERMINAL_BRAND}`" />
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="设备类型">
              <el-select v-model="form.kind" style="width: 100%;">
                <el-option v-for="option in KIND_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="下行通道">
              <el-select v-model="form.transport" style="width: 100%;">
                <el-option v-for="option in TRANSPORT_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col v-if="form.kind === 'terminal'" :sm="12" :md="8">
            <el-form-item label="人脸模式">
              <el-select v-model="form.faceMode" style="width: 100%;">
                <el-option v-for="option in FACE_MODE_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col v-if="form.kind === 'terminal'" :sm="12" :md="8">
            <el-form-item label="安全等级">
              <el-select v-model="form.securityLevel" style="width: 100%;">
                <el-option v-for="option in SECURITY_LEVEL_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col v-if="form.kind === 'terminal'" :sm="12" :md="8">
            <el-form-item label="多帧策略">
              <el-select v-model="form.frameMode" style="width: 100%;">
                <el-option v-for="option in FRAME_MODE_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
              </el-select>
            </el-form-item>
          </el-col>
          <el-col :sm="12" :md="8">
            <el-form-item label="心跳间隔（秒）">
              <el-input-number v-model="form.heartbeatIntervalSec" :min="5" :max="86400" controls-position="right" style="width: 100%;" />
            </el-form-item>
          </el-col>
        </el-row>

        <el-alert
          v-if="formError"
          type="error"
          :closable="false"
          show-icon
          :title="formError"
          style="margin-bottom: 12px;"
        />
        <p v-if="form.kind !== 'terminal'" class="muted" style="margin-bottom: 12px;">
          被控设备默认能力：{{ capabilityOptions(form.kind).map(capabilityLabel).join('、') || '—' }}；创建后可在设备详情里按需勾选。
        </p>

        <el-button type="primary" :loading="creating" @click="createDevice">创建设备</el-button>
      </el-form>
    </el-card>

    <el-card v-if="secretPanel" shadow="never" class="secret-card">
      <div class="secret-head">
        <strong>{{ secretPanel.title }}</strong>
        <el-button size="small" @click="secretPanel = null">关闭</el-button>
      </div>
      <p class="muted">令牌和签名密钥都只显示这一次，请立刻保存到设备或密钥管理系统。</p>
      <div v-for="entry in secretPanel.entries" :key="entry.label" class="secret-block">
        <div class="muted">{{ entry.label }}</div>
        <div class="secret-row">
          <code class="secret">{{ entry.value }}</code>
          <el-button size="small" @click="copyValue(entry.value)">
            {{ copiedValue === entry.value ? '已复制' : '复制' }}
          </el-button>
        </div>
      </div>
    </el-card>

    <el-alert
      v-if="actionError"
      type="error"
      :closable="false"
      show-icon
      :title="actionError"
      style="margin-top: 12px;"
    />

    <el-card shadow="never" style="margin-top: 12px;">
      <div class="toolbar">
        <el-form inline @submit.prevent="applySearch">
          <el-form-item>
            <el-input v-model="qInput" placeholder="搜索名称或 publicId" clearable class="search-input" @keyup.enter="applySearch" />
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
        ref="tableRef"
        v-loading="pending"
        :data="data?.items ?? []"
        row-key="id"
        stripe
        empty-text="还没有设备，先在上方创建一台"
        @expand-change="onExpandChange"
      >
        <el-table-column type="expand">
          <template #default="{ row: device }">
            <div v-if="detail" class="detail">
                                                                <el-descriptions :column="3" size="small" border class="device-desc">
                                  <el-descriptions-item label="位置">{{ detail.device.location || '—' }}</el-descriptions-item>
                                  <el-descriptions-item label="最后 IP">{{ detail.device.lastIp || '—' }}</el-descriptions-item>
                                  <el-descriptions-item label="创建时间">{{ formatDateTime(detail.device.createdAt) }}</el-descriptions-item>
                                  <el-descriptions-item label="站点">
                                    {{ detail.device.siteId ? `#${detail.device.siteId}` : '—' }}
                                  </el-descriptions-item>
                                  <el-descriptions-item label="父设备">
                                    {{ detail.device.parentId ? `#${detail.device.parentId}` : '—' }}
                                  </el-descriptions-item>
                                  <el-descriptions-item label="签名密钥">
                                    <el-tag size="small" :type="detail.device.signingKeySet ? 'success' : 'danger'" effect="light">
                                      {{ detail.device.signingKeySet ? '已配置' : '缺失' }}
                                    </el-tag>
                                  </el-descriptions-item>
                                </el-descriptions>

                                <el-form label-position="top" class="device-config" @submit.prevent>
                                  <el-row :gutter="10">
                                    <el-col :span="8">
                                      <el-form-item label="设备类型">
                                        <el-select
                                          :model-value="detail.device.kind"
                                          style="width: 100%;"
                                          @change="value => editKind(detail.device, value)"
                                        >
                                          <el-option v-for="option in KIND_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
                                        </el-select>
                                      </el-form-item>
                                    </el-col>
                                    <el-col :span="8">
                                      <el-form-item label="下行通道">
                                        <el-select
                                          :model-value="detail.device.transport"
                                          style="width: 100%;"
                                          @change="value => editTransport(detail.device, value)"
                                        >
                                          <el-option v-for="option in TRANSPORT_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
                                        </el-select>
                                      </el-form-item>
                                    </el-col>
                                    <el-col :span="8">
                                      <el-form-item label="设备标识">
                                        <div class="config-inline">
                                          <el-input
                                            :model-value="detail.device.meta?.brandMark || DEFAULT_TERMINAL_BRAND"
                                            disabled
                                          />
                                          <el-button size="small" @click="editBrandMark(detail.device)">修改</el-button>
                                        </div>
                                      </el-form-item>
                                    </el-col>
                                    <el-col v-if="detail.device.kind === 'terminal'" :span="8">
                                      <el-form-item label="人脸分组">
                                        <div class="config-inline">
                                          <el-input :model-value="detail.device.meta?.faceGroup || 'default'" disabled />
                                          <el-button size="small" @click="editFaceGroup(detail.device)">修改</el-button>
                                        </div>
                                      </el-form-item>
                                    </el-col>
                                    <el-col v-if="detail.device.kind === 'terminal'" :span="8">
                                      <el-form-item label="人脸模式">
                                        <el-select
                                          :model-value="faceModeSelectValue(detail.device.meta?.faceMode)"
                                          style="width: 100%;"
                                          @change="value => editFaceMode(detail.device, value)"
                                        >
                                          <el-option v-if="!detail.device.meta?.faceMode" label="未配置（按全局开关）" value="" disabled />
                                          <el-option v-for="option in FACE_MODE_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
                                        </el-select>
                                      </el-form-item>
                                    </el-col>
                                    <el-col v-if="detail.device.kind === 'terminal'" :span="8">
                                      <el-form-item label="安全等级">
                                        <el-select
                                          :model-value="normalizeSecurityLevel(detail.device.meta?.securityLevel)"
                                          style="width: 100%;"
                                          @change="value => editSecurityLevel(detail.device, value)"
                                        >
                                          <el-option v-for="option in SECURITY_LEVEL_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
                                        </el-select>
                                      </el-form-item>
                                    </el-col>
                                    <el-col v-if="detail.device.kind === 'terminal'" :span="8">
                                      <el-form-item label="多帧策略">
                                        <el-select
                                          :model-value="normalizeFrameMode(detail.device.meta?.frameMode)"
                                          style="width: 100%;"
                                          @change="value => editFrameMode(detail.device, value)"
                                        >
                                          <el-option v-for="option in FRAME_MODE_OPTIONS" :key="option.value" :label="option.label" :value="option.value" />
                                        </el-select>
                                      </el-form-item>
                                    </el-col>
                                  </el-row>
                                </el-form>

                                <div>
                                  <h3 class="detail-title">设备能力</h3>
                                  <div style="display: flex; flex-wrap: wrap; gap: 4px 18px;">
                                    <el-checkbox
                                      v-for="capability in capabilityOptions(detail.device.kind)"
                                      :key="capability"
                                      :model-value="hasCapability(detail.device, capability)"
                                      @change="checked => toggleCapability(detail.device, capability, Boolean(checked))"
                                    >
                                      {{ capabilityLabel(capability) }}
                                    </el-checkbox>
                                  </div>
                                  <div v-if="!capabilityOptions(detail.device.kind).length" class="muted">该类型没有可配置能力。</div>
                                </div>

                                <div v-if="history" class="history-block">
                                  <div class="history-head">
                                    <h3 class="detail-title">在线历史</h3>
                                    <el-select v-model.number="historyDays" size="small" style="width: 110px;" @change="refreshDetail(device.id)">
                                      <el-option label="近 1 天" :value="1" />
                                      <el-option label="近 7 天" :value="7" />
                                      <el-option label="近 30 天" :value="30" />
                                      <el-option label="近 90 天" :value="90" />
                                    </el-select>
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

                                  <el-table :data="history.sessions" size="small" border>
                                    <el-table-column label="开始" min-width="150">
                                      <template #default="{ row }">{{ formatDateTime(row.startedAt) }}</template>
                                    </el-table-column>
                                    <el-table-column label="结束" min-width="140">
                                      <template #default="{ row }">{{ row.endedAt ? formatDateTime(row.endedAt) : '在线中' }}</template>
                                    </el-table-column>
                                    <el-table-column label="时长" width="110">
                                      <template #default="{ row }">{{ formatDuration(row.durationSec) }}</template>
                                    </el-table-column>
                                    <el-table-column label="结束原因" width="120">
                                      <template #default="{ row }">{{ closeReasonLabel(row.closeReason) }}</template>
                                    </el-table-column>
                                    <el-table-column label="来源 IP" min-width="130">
                                      <template #default="{ row }">
                                        <span class="muted">{{ row.sourceIp || '—' }}</span>
                                      </template>
                                    </el-table-column>
                                  </el-table>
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
                                <el-table :data="detail.tokens" size="small" border>
                                  <el-table-column label="令牌前缀" min-width="140">
                                    <template #default="{ row }">
                                      <span class="mono">{{ row.tokenPrefix }}…</span>
                                    </template>
                                  </el-table-column>
                                  <el-table-column label="标签" min-width="110">
                                    <template #default="{ row }">{{ row.label || '—' }}</template>
                                  </el-table-column>
                                  <el-table-column label="状态" width="100">
                                    <template #default="{ row }">
                                      <el-tag size="small" :type="row.active ? 'success' : 'info'" effect="light">
                                        {{ row.active ? '有效' : (row.revokedAt ? '已吊销' : '已过期') }}
                                      </el-tag>
                                    </template>
                                  </el-table-column>
                                  <el-table-column label="最后使用" min-width="150">
                                    <template #default="{ row }">
                                      <span class="muted">{{ formatDateTime(row.lastUsedAt) }}</span>
                                    </template>
                                  </el-table-column>
                                  <el-table-column label="过期" min-width="140">
                                    <template #default="{ row }">
                                      <span class="muted">{{ row.expiresAt ? formatDateTime(row.expiresAt) : '永久' }}</span>
                                    </template>
                                  </el-table-column>
                                  <el-table-column label="" width="80">
                                    <template #default="{ row }">
                                      <el-button size="small" type="danger" plain :disabled="!row.active" @click="revokeToken(device, row)">
                                        吊销
                                      </el-button>
                                    </template>
                                  </el-table-column>
                                </el-table>
                              </div>
            <div v-if="!detail" class="muted">加载中…</div>
          </template>
        </el-table-column>

        <el-table-column label="设备" min-width="180">
          <template #default="{ row: device }">
            <div class="strong">{{ device.name }}</div>
            <div class="muted mono">{{ device.publicId }}</div>
            <div v-if="device.location" class="muted">{{ device.location }}</div>
          </template>
        </el-table-column>

        <el-table-column label="类型" width="120">
          <template #default="{ row: device }">
            <el-tag :type="tagType(kindBadgeClass(device.kind))" effect="light">{{ kindLabel(device.kind) }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="状态" width="90">
          <template #default="{ row: device }">
            <el-tag :type="tagType(statusBadge(device).class)" effect="light">{{ statusBadge(device).label }}</el-tag>
          </template>
        </el-table-column>

        <el-table-column label="凭据" width="120">
          <template #default="{ row: device }">
            <el-tag :type="device.signingKeySet ? 'success' : 'danger'" effect="light">
              {{ device.signingKeySet ? '令牌 + HMAC' : '缺少签名密钥' }}
            </el-tag>
          </template>
        </el-table-column>

        <el-table-column label="最后活跃" width="160">
          <template #default="{ row: device }">
            <span class="muted">{{ formatDateTime(device.lastSeenAt) }}</span>
          </template>
        </el-table-column>

        <el-table-column label="有效令牌" width="80">
          <template #default="{ row: device }">{{ device.activeTokens }}</template>
        </el-table-column>

        <el-table-column label="操作" width="210" align="right">
          <template #default="{ row: device }">
            <div class="row-actions">
              <el-button
                size="small"
                plain
                @click="navigateTo({ path: '/admin/automation/rules', query: { deviceId: device.id } })"
              >
                联动
              </el-button>
              <el-button size="small" @click="resetCredentials(device)">重置凭据</el-button>
              <el-button size="small" :type="device.status === 'active' ? 'danger' : 'primary'" plain @click="toggleStatus(device)">
                {{ device.status === 'active' ? '停用' : '启用' }}
              </el-button>
            </div>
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
  </section>
</template>

<style scoped>
.card-title {
  margin: 0;
  font-size: 14px;
  font-weight: 650;
}

.search-input {
  width: 230px;
}

.toolbar {
  margin-bottom: 8px;
}

.toolbar :deep(.el-form .el-form-item) {
  margin-bottom: 0;
  margin-right: 8px;
}

.pager {
  display: flex;
  justify-content: flex-end;
  margin-top: 10px;
}

.row-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  flex-wrap: wrap;
}

.row-actions :deep(.el-button + .el-button) {
  margin-left: 0;
}

:deep(.el-card__header) {
  padding: 8px 12px;
}

:deep(.el-card__body) {
  padding: 10px 12px;
}

.el-card :deep(.el-form-item) {
  margin-bottom: 8px;
}

.el-card :deep(.el-form-item__label) {
  line-height: 1.4;
  margin-bottom: 2px;
}

:deep(.el-table td.el-table__cell),
:deep(.el-table th.el-table__cell) {
  padding: 5px 0;
}

.detail-title {
  margin: 4px 0 2px;
}

.history-block {
  gap: 8px;
}

.history-summary .stat {
  padding: 8px 10px;
}

.history-summary .stat strong {
  font-size: 15px;
}

.history-grid {
  gap: 10px;
}

.activity-list {
  gap: 4px;
}

.secret-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.secret-row .secret {
  flex: 1;
  min-width: 0;
  margin: 4px 0;
  padding: 6px 10px;
}

.secret-head {
  margin-bottom: 4px;
}

.secret-card {
  margin-top: 10px;
}
</style>
