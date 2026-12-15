<script setup lang="ts">
import type { AutomationActionType, AutomationCondition } from '~~/shared/automation'

definePageMeta({ layout: 'admin' })
useHead({ title: '联动规则 · Enevts Admin' })

const requestFetch = useRequestFetch()
const route = useRoute()
const { user } = useUserSession()

const TRIGGER_OPTIONS = [
  { value: 'face.verified', label: '人脸核验通过' },
  { value: 'access.verified', label: '刷卡/密码验证通过' },
  { value: 'face.rejected', label: '人脸核验拒绝' },
  { value: 'manual', label: '后台手动' },
]

const ACTION_OPTIONS: Array<{ value: AutomationActionType, label: string }> = [
  { value: 'door.unlock', label: '门锁：开锁（脉冲）' },
  { value: 'door.hold', label: '门锁：常开（仅超管）' },
  { value: 'lamp.on', label: '灯：开' },
  { value: 'lamp.off', label: '灯：关' },
  { value: 'lamp.toggle', label: '灯：切换' },
  { value: 'lamp.set', label: '灯：设亮度' },
  { value: 'speaker.tts', label: '音响：语音播报' },
  { value: 'speaker.play', label: '音响：播放音效' },
  { value: 'display.show', label: '屏：显示模板' },
]

// door.hold 仅 superadmin 可选；最终仍由服务端校验
const actionOptions = computed(() => ACTION_OPTIONS.filter(option =>
  option.value !== 'door.hold' || user.value?.role === 'superadmin',
))

const KIND_LABELS: Record<string, string> = {
  terminal: '识别终端',
  door: '门锁',
  lamp: '灯',
  speaker: '音响',
  display: '屏',
  sensor: '传感器',
  gateway: '网关',
}

const DEFAULT_CAPABILITIES: Record<string, string[]> = {
  terminal: ['face.verify', 'face.identify', 'relay.pulse'],
  door: ['door.unlock', 'door.hold', 'door.state'],
  lamp: ['lamp.on', 'lamp.off', 'lamp.toggle', 'lamp.set'],
  speaker: ['speaker.tts', 'speaker.play'],
  display: ['display.show'],
  sensor: ['sensor.door', 'sensor.motion'],
  gateway: ['gateway.bridge'],
}

const filters = reactive({
  q: '',
  enabled: '',
  deviceId: String(firstQuery(route.query.deviceId) ?? ''),
})
const submitted = ref(0)
const page = ref(1)
const limit = 20

function firstQuery(value: unknown): string | undefined {
  if (Array.isArray(value)) return value[0] ? String(value[0]) : undefined
  return value === undefined || value === null || value === '' ? undefined : String(value)
}

const { data, pending, error, refresh } = await useAsyncData(
  'admin-automation-rules',
  () => {
    const query: Record<string, string | number> = { limit, offset: (page.value - 1) * limit }
    if (filters.q.trim()) query.q = filters.q.trim()
    if (filters.enabled) query.enabled = filters.enabled
    if (filters.deviceId) query.deviceId = Number(filters.deviceId)
    return requestFetch<any>('/api/admin/automation/rules', { query })
  },
  { watch: [submitted, page] },
)

const { data: deviceData } = await useAsyncData(
  'admin-automation-rule-devices',
  () => requestFetch<any>('/api/admin/devices', { query: { limit: 200 } }),
)

const devices = computed<any[]>(() => deviceData.value?.items ?? [])
const total = computed(() => Number(data.value?.total ?? 0))
const pages = computed(() => Math.max(1, Math.ceil(total.value / limit)))

const filteredDevice = computed(() => {
  if (!filters.deviceId) return null
  return devices.value.find(device => device.id === Number(filters.deviceId)) ?? null
})

function applyFilters() {
  page.value = 1
  submitted.value += 1
}

function resetFilters() {
  filters.q = ''
  filters.enabled = ''
  filters.deviceId = ''
  applyFilters()
}

function clearDeviceFilter() {
  filters.deviceId = ''
  applyFilters()
}

// 从设备页点“联动”进来时同步 deviceId（同一路由只变 query 时组件会复用）
watch(() => route.query.deviceId, (value) => {
  const next = String(firstQuery(value) ?? '')
  if (next !== filters.deviceId) {
    filters.deviceId = next
    applyFilters()
  }
})

function goPage(next: number) {
  page.value = Math.min(Math.max(1, next), pages.value)
}

// ---------- 设备能力 ----------

function deviceKind(device: any): string {
  if (device?.kind) return device.kind
  const caps: string[] = Array.isArray(device?.capabilities) ? device.capabilities : []
  if (caps.some(cap => cap.startsWith('door.'))) return 'door'
  if (caps.some(cap => cap.startsWith('lamp.'))) return 'lamp'
  if (caps.some(cap => cap.startsWith('speaker.'))) return 'speaker'
  if (caps.some(cap => cap.startsWith('display.'))) return 'display'
  return 'terminal'
}

function deviceCapabilities(device: any): string[] {
  const declared: string[] = Array.isArray(device?.capabilities)
    ? device.capabilities.filter((cap: unknown) => typeof cap === 'string')
    : []
  return declared.length ? declared : (DEFAULT_CAPABILITIES[deviceKind(device)] ?? [])
}

function supportsAction(device: any, type: AutomationActionType) {
  return deviceCapabilities(device).includes(type)
}

const terminalDevices = computed(() => devices.value.filter(device => deviceKind(device) === 'terminal'))

function targetOptions(type: AutomationActionType) {
  return devices.value.filter(device => supportsAction(device, type))
}

function deviceLabel(device: any) {
  return `${device.name}（${KIND_LABELS[deviceKind(device)] ?? deviceKind(device)}）`
}

// ---------- 表单 ----------

interface ActionDraft {
  type: AutomationActionType
  deviceId: string
  durationMs: number
  text: string
  volume: number
  on: boolean
  brightness: number
  soundId: string
  templateId: string
}

function newAction(): ActionDraft {
  return {
    type: 'door.unlock',
    deviceId: '',
    durationMs: 3000,
    text: '欢迎',
    volume: 50,
    on: true,
    brightness: 80,
    soundId: '',
    templateId: '',
  }
}

const form = reactive({
  id: null as number | null,
  siteId: null as number | null,
  name: '',
  triggerType: 'face.verified',
  triggerDeviceId: '',
  conditions: [] as AutomationCondition[],
  actions: [newAction()] as ActionDraft[],
  cooldownSec: 3,
  maxRunsPerDay: '' as string | number,
  enabled: true,
  priority: 100,
})

const saving = ref(false)
const formError = ref('')
const formNotice = ref('')

function resetForm() {
  form.id = null
  form.siteId = null
  form.name = ''
  form.triggerType = 'face.verified'
  form.triggerDeviceId = ''
  form.conditions = []
  form.actions = [newAction()]
  form.cooldownSec = 3
  form.maxRunsPerDay = ''
  form.enabled = true
  form.priority = 100
  formError.value = ''
  formNotice.value = ''
}

function startCreate() {
  resetForm()
  formNotice.value = '新建规则：保存后立即生效（enabled 勾选时）'
  if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
}

function startEdit(rule: any) {
  form.id = rule.id
  form.siteId = rule.siteId ?? null
  form.name = rule.name
  form.triggerType = rule.trigger?.type ?? 'face.verified'
  form.triggerDeviceId = rule.trigger?.params?.terminalDeviceId
    ? String(rule.trigger.params.terminalDeviceId)
    : ''
  form.conditions = Array.isArray(rule.conditions) ? rule.conditions : []
  form.cooldownSec = Math.round(Number(rule.cooldownMs ?? 0) / 1000)
  form.maxRunsPerDay = rule.maxRunsPerDay ?? ''
  form.enabled = Boolean(rule.enabled)
  form.priority = Number(rule.priority ?? 100)
  form.actions = (rule.actions ?? []).map((action: any) => ({
    type: action.type,
    deviceId: action.deviceId ? String(action.deviceId) : '',
    durationMs: Number(action.params?.durationMs ?? 3000),
    text: String(action.params?.text ?? '欢迎'),
    volume: Number(action.params?.volume ?? 50),
    on: action.params?.on !== false,
    brightness: Number(action.params?.brightness ?? 80),
    soundId: String(action.params?.soundId ?? ''),
    templateId: String(action.params?.templateId ?? ''),
  }))
  if (!form.actions.length) form.actions = [newAction()]
  formError.value = ''
  formNotice.value = `正在编辑规则 #${rule.id}`
  if (typeof window !== 'undefined') window.scrollTo({ top: 0, behavior: 'smooth' })
}

function addAction() {
  if (form.actions.length >= 8) {
    formError.value = '一条规则最多 8 个动作'
    return
  }
  form.actions.push(newAction())
}

function removeAction(index: number) {
  if (form.actions.length <= 1) {
    formError.value = '至少保留一个动作'
    return
  }
  form.actions.splice(index, 1)
}

function onActionTypeChange(action: ActionDraft) {
  action.deviceId = ''
  if (action.type === 'door.unlock') action.durationMs = 3000
  if (action.type === 'door.hold') action.durationMs = 60000
}

function buildActions() {
  return form.actions.map((action, index) => {
    const params: Record<string, unknown> = {}
    if (action.type === 'door.unlock' || action.type === 'door.hold') {
      params.durationMs = Number(action.durationMs)
    }
    if (action.type === 'lamp.set') {
      params.on = Boolean(action.on)
      params.brightness = Number(action.brightness)
    }
    if (action.type === 'speaker.tts') {
      params.text = action.text.trim()
      params.volume = Number(action.volume)
    }
    if (action.type === 'speaker.play') params.soundId = action.soundId.trim()
    if (action.type === 'display.show') params.templateId = action.templateId.trim()

    const payload: Record<string, unknown> = {
      type: action.type,
      params,
      delayMs: 0,
      timeoutMs: String(action.type).startsWith('door.') ? 5000 : 2000,
      retries: 1,
    }
    if (!action.deviceId) throw new Error(`第 ${index + 1} 个动作还没选目标设备`)
    payload.deviceId = Number(action.deviceId)
    return payload
  })
}

async function submitForm() {
  formError.value = ''
  formNotice.value = ''

  if (!form.name.trim()) {
    formError.value = '请填写规则名称'
    return
  }
  if (form.triggerType !== 'manual' && !form.triggerDeviceId) {
    formError.value = '请选择触发终端'
    return
  }

  saving.value = true
  try {
    const body: Record<string, unknown> = {
      name: form.name.trim(),
      siteId: form.siteId,
      enabled: form.enabled,
      priority: Number(form.priority),
      trigger: {
        type: form.triggerType,
        params: form.triggerType === 'manual' || !form.triggerDeviceId
          ? {}
          : { terminalDeviceId: Number(form.triggerDeviceId) },
      },
      conditions: form.conditions,
      actions: buildActions(),
      cooldownMs: Math.round(Number(form.cooldownSec) * 1000),
      maxRunsPerDay: form.maxRunsPerDay === '' ? null : Number(form.maxRunsPerDay),
      stopOnError: false,
    }

    if (form.id) {
      await $fetch(`/api/admin/automation/rules/${form.id}`, { method: 'PATCH', body })
      formNotice.value = '规则已保存（版本 +1）'
    } else {
      const result = await $fetch<any>('/api/admin/automation/rules', { method: 'POST', body })
      form.id = result?.rule?.id ?? null
      formNotice.value = '规则已创建'
    }

    await refresh()
  } catch (err) {
    formError.value = apiErrorMessage(err, '保存失败')
  } finally {
    saving.value = false
  }
}

// ---------- 列表操作 ----------

const actionError = ref('')
const testingId = ref<number | null>(null)

async function toggleRule(rule: any) {
  actionError.value = ''
  try {
    await $fetch(`/api/admin/automation/rules/${rule.id}/toggle`, { method: 'POST', body: {} })
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '切换状态失败')
  }
}

async function deleteRule(rule: any) {
  actionError.value = ''
  if (!confirm(`停用并删除「${rule.name}」？规则会软删（enabled=false），历史运行记录保留。`)) return
  try {
    await $fetch(`/api/admin/automation/rules/${rule.id}`, { method: 'DELETE' })
    if (form.id === rule.id) resetForm()
    await refresh()
  } catch (err) {
    actionError.value = apiErrorMessage(err, '删除失败')
  }
}

async function testRule(rule: any) {
  actionError.value = ''
  formNotice.value = ''
  const input = window.prompt('试运行人员 ID（可留空；留空时人员条件按不命中处理）', '')
  if (input === null) return

  testingId.value = rule.id
  try {
    const body: Record<string, unknown> = { type: rule.trigger?.type ?? 'face.verified' }
    if (rule.trigger?.params?.terminalDeviceId) body.deviceId = rule.trigger.params.terminalDeviceId
    if (String(input).trim()) body.personId = Number(input)

    const result = await $fetch<any>(`/api/admin/automation/rules/${rule.id}/test`, { method: 'POST', body })
    const plan = Array.isArray(result.plan) && result.plan.length
      ? result.plan.map((item: any) => `${item.type}${item.deviceName ? ` → ${item.deviceName}` : ''}`).join('；')
      : '无'
    formNotice.value = result.matched
      ? `试运行「${rule.name}」：命中，计划动作 ${plan}（未投递）`
      : `试运行「${rule.name}」：不命中，原因 ${result.reason}`
  } catch (err) {
    actionError.value = apiErrorMessage(err, '试运行失败')
  } finally {
    testingId.value = null
  }
}

// ---------- 展示 ----------

function triggerLabel(type: string) {
  return TRIGGER_OPTIONS.find(option => option.value === type)?.label ?? type
}

function actionLabel(type: string) {
  return ACTION_OPTIONS.find(option => option.value === type)?.label ?? type
}

function triggerSummary(rule: any) {
  const terminal = rule.triggerDevice?.name
    ?? (rule.trigger?.params?.terminalDeviceId ? `#${rule.trigger.params.terminalDeviceId}` : '任意终端')
  return `${triggerLabel(rule.trigger?.type ?? '')} · ${terminal}`
}

function actionSummary(action: any) {
  const type = actionLabel(action.type)
  const target = action.deviceName ?? (action.deviceId ? `#${action.deviceId}` : '—')
  const duration = action.params?.durationMs ? `（${action.params.durationMs}ms）` : ''
  return `${type} → ${target}${duration}`
}

function cooldownLabel(rule: any) {
  const seconds = Math.round(Number(rule.cooldownMs ?? 0) / 1000)
  return seconds > 0 ? `${seconds} 秒` : '无'
}
</script>

<template>
  <section class="rules-page">
    <header class="page-head">
      <div>
        <h1>联动规则</h1>
        <p class="muted">触发 + 条件 + 动作；开锁必须等门锁 ack，灯/音响异步执行</p>
      </div>
      <span class="muted">{{ total }} 条</span>
    </header>

    <p v-if="formNotice" class="notice page-notice">
      {{ formNotice }}
    </p>
    <p v-if="actionError" class="error">{{ actionError }}</p>

    <div class="card">
      <div class="toolbar">
        <h2 style="margin: 0;">{{ form.id ? `编辑规则 #${form.id}` : '新建规则' }}</h2>
        <button v-if="form.id" class="btn btn-sm" type="button" @click="resetForm">取消编辑</button>
      </div>

      <form @submit.prevent="submitForm">
        <div class="form-grid">
          <label class="field">
            <span>规则名称 *（≤64 字）</span>
            <input v-model="form.name" class="input" maxlength="64" placeholder="3F 门禁通过 → 开锁 + 走廊灯" />
          </label>
          <label class="field">
            <span>触发类型</span>
            <select v-model="form.triggerType" class="select">
              <option v-for="option in TRIGGER_OPTIONS" :key="option.value" :value="option.value">
                {{ option.label }}
              </option>
            </select>
          </label>
          <label v-if="form.triggerType !== 'manual'" class="field">
            <span>触发终端 *</span>
            <select v-model="form.triggerDeviceId" class="select">
              <option value="">请选择识别终端</option>
              <option v-for="device in terminalDevices" :key="device.id" :value="String(device.id)">
                {{ device.name }}（{{ device.publicId }}）
              </option>
            </select>
          </label>
          <label class="field">
            <span>冷却（秒，0-3600）</span>
            <input v-model.number="form.cooldownSec" class="input" type="number" min="0" max="3600" />
          </label>
          <label class="field">
            <span>每日上限（留空 = 不限）</span>
            <input v-model="form.maxRunsPerDay" class="input" type="number" min="1" placeholder="500" />
          </label>
          <label class="field">
            <span>优先级（数字越大越先执行）</span>
            <input v-model.number="form.priority" class="input" type="number" min="-10000" max="10000" />
          </label>
          <label class="checkbox">
            <input v-model="form.enabled" type="checkbox" />
            <span>启用规则（保存后立即生效）</span>
          </label>
        </div>

        <h3 class="detail-title action-title">动作链（1-8 个）</h3>
        <div v-for="(action, index) in form.actions" :key="index" class="action-row">
          <div class="form-grid">
            <label class="field">
              <span>动作 {{ index + 1 }}</span>
              <select v-model="action.type" class="select" @change="onActionTypeChange(action)">
                <option v-for="option in actionOptions" :key="option.value" :value="option.value">
                  {{ option.label }}
                </option>
              </select>
            </label>

            <label class="field">
              <span>目标设备</span>
              <select v-model="action.deviceId" class="select">
                <option value="">请选择目标设备</option>
                <option v-for="device in targetOptions(action.type)" :key="device.id" :value="String(device.id)">
                  {{ deviceLabel(device) }}
                </option>
              </select>
            </label>

            <label v-if="action.type === 'door.unlock' || action.type === 'door.hold'" class="field">
              <span>
                {{ action.type === 'door.hold' ? '保持时长（毫秒，300-3600000，自动到期）' : '脉冲时长（毫秒，300-10000）' }}
              </span>
              <input
                v-model.number="action.durationMs"
                class="input"
                type="number"
                min="300"
                :max="action.type === 'door.hold' ? 3600000 : 10000"
              />
            </label>

            <label v-if="action.type === 'lamp.set'" class="field">
              <span>亮度（0-100）</span>
              <input v-model.number="action.brightness" class="input" type="number" min="0" max="100" />
            </label>

            <label v-if="action.type === 'lamp.set'" class="checkbox">
              <input v-model="action.on" type="checkbox" />
              <span>点亮</span>
            </label>

            <label v-if="action.type === 'speaker.tts'" class="field">
              <span>播报文本（≤200 字，默认不播姓名）</span>
              <input v-model="action.text" class="input" maxlength="200" />
            </label>

            <label v-if="action.type === 'speaker.tts'" class="field">
              <span>音量（0-100）</span>
              <input v-model.number="action.volume" class="input" type="number" min="0" max="100" />
            </label>

            <label v-if="action.type === 'speaker.play'" class="field">
              <span>音效 ID</span>
              <input v-model="action.soundId" class="input" placeholder="welcome" />
            </label>

            <label v-if="action.type === 'display.show'" class="field">
              <span>模板 ID</span>
              <input v-model="action.templateId" class="input" placeholder="welcome" />
            </label>

            <div class="form-actions">
              <button class="btn btn-sm btn-danger" type="button" @click="removeAction(index)">删除动作</button>
            </div>
          </div>
          <p v-if="!targetOptions(action.type).length" class="muted">
            没有支持该动作的设备。请先在设备页确认设备的 kind / capabilities。
          </p>
        </div>

        <div class="action-add">
          <button class="btn btn-sm" type="button" @click="addAction">添加动作</button>
        </div>

        <p v-if="form.conditions.length" class="muted condition-note">
          这条规则还带有 {{ form.conditions.length }} 个条件（当前表单不编辑条件，保存时会原样保留）。
        </p>

        <p v-if="formError" class="error">{{ formError }}</p>

        <div class="actions form-submit">
          <button class="btn btn-primary" type="submit" :disabled="saving">
            {{ saving ? '保存中…' : (form.id ? '保存修改' : '创建规则') }}
          </button>
        </div>
      </form>
    </div>

    <div class="card">
      <div class="toolbar">
        <form class="search filter-search" @submit.prevent="applyFilters">
          <input v-model="filters.q" class="input" placeholder="搜索规则名称" />
          <select v-model="filters.enabled" class="select" style="width: auto;">
            <option value="">全部状态</option>
            <option value="true">已启用</option>
            <option value="false">已停用</option>
          </select>
          <select v-model="filters.deviceId" class="select" style="width: auto;">
            <option value="">全部设备</option>
            <option v-for="device in devices" :key="device.id" :value="String(device.id)">
              {{ device.name }}
            </option>
          </select>
          <button class="btn" type="submit">查询</button>
          <button class="btn" type="button" @click="resetFilters">重置</button>
        </form>
        <button class="btn btn-primary" type="button" @click="startCreate">新建规则</button>
      </div>

      <p v-if="filteredDevice" class="muted device-filter-note">
        正在查看设备「{{ filteredDevice.name }}」相关的规则（触发终端或动作目标）。
        <button class="btn btn-sm" type="button" @click="clearDeviceFilter">清除设备筛选</button>
      </p>

      <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>

      <div v-else class="table-wrap">
        <table class="table table-sm rules-table">
          <thead>
            <tr>
              <th>名称</th>
              <th>触发</th>
              <th>动作</th>
              <th>冷却</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="rule in data?.items ?? []" :key="rule.id">
              <td>
                <div class="strong">{{ rule.name }}</div>
                <div class="muted">#{{ rule.id }} · v{{ rule.version }}</div>
              </td>
              <td>
                <div>{{ triggerSummary(rule) }}</div>
                <div v-if="rule.conditions?.length" class="muted">{{ rule.conditions.length }} 个条件</div>
              </td>
              <td>
                <div v-for="(action, index) in rule.actions" :key="index" class="muted">
                  {{ actionSummary(action) }}
                </div>
              </td>
              <td class="muted">{{ cooldownLabel(rule) }}</td>
              <td>
                <span class="badge" :class="rule.enabled ? 'badge-ok' : 'badge-muted'">
                  {{ rule.enabled ? '已启用' : '已停用' }}
                </span>
              </td>
              <td>
                <div class="actions">
                  <button class="btn btn-sm" type="button" @click="startEdit(rule)">编辑</button>
                  <button class="btn btn-sm" type="button" :disabled="testingId === rule.id" @click="testRule(rule)">
                    {{ testingId === rule.id ? '试运行中…' : '试运行' }}
                  </button>
                  <button class="btn btn-sm" type="button" @click="toggleRule(rule)">
                    {{ rule.enabled ? '停用' : '启用' }}
                  </button>
                  <button class="btn btn-sm btn-danger" type="button" @click="deleteRule(rule)">删除</button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-if="!pending && !(data?.items?.length)" class="empty">
        还没有联动规则。没有规则的终端就是“仅打卡”设备，行为不变。
      </div>

      <div class="pagination">
        <button class="btn btn-sm" type="button" :disabled="page <= 1" @click="goPage(page - 1)">上一页</button>
        <span class="muted">{{ page }} / {{ pages }}</span>
        <button class="btn btn-sm" type="button" :disabled="page >= pages" @click="goPage(page + 1)">下一页</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.rules-page .page-head {
  margin-bottom: 10px;
}

.rules-page .card {
  padding: 12px 14px;
  margin-bottom: 12px;
}

.rules-page .toolbar {
  gap: 8px;
  margin-bottom: 8px;
}

.rules-page .empty {
  padding: 20px;
}

.rules-page .pagination {
  gap: 8px;
}

.page-notice {
  padding: 8px 10px;
  border-radius: 8px;
  margin-bottom: 8px;
}

.filter-search {
  gap: 6px;
}

.filter-search .btn {
  padding: 5px 10px;
}

.device-filter-note {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.rules-table {
  line-height: 1.45;
}

.rules-table th,
.rules-table td {
  padding-top: 6px;
  padding-bottom: 6px;
}

.rules-table .actions {
  gap: 4px;
}

.rules-table .actions .btn {
  padding: 4px 8px;
}

.action-row {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 9px 10px;
  margin-top: 8px;
  background: #fcfcfd;
}

.action-title {
  margin-top: 10px;
}

.action-add {
  margin-top: 8px;
}

.condition-note {
  margin-top: 8px;
}

.form-submit {
  margin-top: 10px;
}
</style>
