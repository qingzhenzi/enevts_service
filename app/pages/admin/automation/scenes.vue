<script setup lang="ts">
import type { LayoutDoc, LayoutNode, LayoutViewport } from '~~/shared/layout'
import CanvasBoard from '~/component/automation/CanvasBoard.vue'
import ScenePalette from '~/component/automation/ScenePalette.vue'
import SceneInspector from '~/component/automation/SceneInspector.vue'
import SceneActionDialog from '~/component/automation/SceneActionDialog.vue'
import SceneSettingsDialog from '~/component/automation/SceneSettingsDialog.vue'
import { apiErrorMessage, formatDateTime } from '~/utils/format'
import {
  MAX_ZOOM,
  MIN_ZOOM,
  NODE_HEIGHT,
  NODE_WIDTH,
  actionTypesForDevice,
  clamp,
  cloneDoc,
  deviceKind,
  emptyDoc,
  hasNodeForDevice,
  isActionTarget,
  isTerminal,
  normalizeDoc,
  ruleActionDeviceIds,
  ruleRefsDevice,
  ruleTriggerDeviceId,
  triggerTypeForCanvas,
  type CanvasEdge,
  type SceneConnectionPayload,
  type SceneDevice,
  type SceneEdgeDetail,
  type SceneLayout,
  type SceneLayoutSummary,
  type SceneNodeDetail,
  type SceneRule,
  type SceneSelection,
  type SceneSettingsPayload,
  type SceneVersion,
} from '~/component/automation/scene-types'

definePageMeta({ layout: 'admin' })
useHead({ title: '场景编排 · Enevts Admin' })

const { user } = useUserSession()

// ---------- 状态 ----------

const loading = ref(true)
const bootError = ref('')
const errorMessage = ref('')
const notice = ref('')
const layouts = ref<SceneLayoutSummary[]>([])
const currentId = ref<number | null>(null)
const layout = ref<SceneLayout | null>(null)
const doc = reactive<LayoutDoc>(emptyDoc())
const devices = ref<SceneDevice[]>([])
const rules = ref<SceneRule[]>([])
const devicesLoading = ref(false)
const selection = ref<SceneSelection>(null)
const showAll = ref(false)

const narrow = ref(false)
const canEdit = computed(() => user.value?.role === 'admin' || user.value?.role === 'superadmin')
const readonly = computed(() => !canEdit.value || narrow.value)

const dirty = ref(false)
const saving = ref(false)
const savingPromise = shallowRef<Promise<boolean> | null>(null)
const lastSavedAt = ref<number | null>(null)
const saveError = ref('')
const conflict = ref(false)
const changeSeq = ref(0)
let saveTimer: ReturnType<typeof setTimeout> | null = null
let flashTimer: ReturnType<typeof setTimeout> | null = null

interface SceneSnapshot {
  doc: LayoutDoc
  name: string
  width: number
  height: number
  backgroundUrl: string | null
}

// 用 ref 而不是 shallowRef：push/pop 数组本身也要触发 canUndo/canRedo
const past = ref<SceneSnapshot[]>([])
const future = ref<SceneSnapshot[]>([])
const canUndo = computed(() => past.value.length > 0)
const canRedo = computed(() => future.value.length > 0)
const HISTORY_LIMIT = 50

const publishing = ref(false)
const publishErrors = ref<string[]>([])
const versions = ref<SceneVersion[]>([])
const versionsLoading = ref(false)
const versionsError = ref('')
const rollingBack = ref(false)
const settingsOpen = ref(false)

const actionDialogOpen = ref(false)
const pendingConnection = ref<{ sourceId: number, targetId: number } | null>(null)
const connectionError = ref('')
const connectionBusy = ref(false)

const ruleBusyId = ref<number | null>(null)
const pairBusy = ref(false)

// SSE 运行流（设计 §8.7）：只做短暂脉冲，不参与文档状态，断线不影响编辑
const pulseDeviceIds = ref<number[]>([])
const pulseFailureDeviceIds = ref<number[]>([])
const pulseRuleIds = ref<number[]>([])
let runStream: EventSource | null = null
const pulseTimers = new Map<string, ReturnType<typeof setTimeout>>()
const PULSE_DURATION_MS = 900

// defineExpose 的方法不在组件实例的公开类型里，画布控制按钮只做可选调用
const boardRef = ref<any>(null)

let mediaQuery: MediaQueryList | null = null
const showGuide = ref(false)
const GUIDE_KEY = 'enevts.scene.guide.dismissed'
let nodeSequence = 0
let layoutLoadToken = 0

// ---------- 派生数据 ----------

const deviceById = computed(() => {
  const map = new Map<number, SceneDevice>()
  for (const device of devices.value) map.set(device.id, device)
  return map
})

const placedIds = computed(() => {
  return doc.nodes
    .map(node => Number(node.deviceId))
    .filter(id => Number.isInteger(id) && id > 0)
})

const placedSet = computed(() => new Set(placedIds.value))

const linkedDeviceIds = computed(() => {
  const ids = new Set<number>()
  for (const rule of rules.value) {
    if (!rule.enabled) continue
    const terminalId = ruleTriggerDeviceId(rule)
    if (terminalId) ids.add(terminalId)
    for (const deviceId of ruleActionDeviceIds(rule)) ids.add(deviceId)
  }
  return [...ids]
})

const edges = computed<CanvasEdge[]>(() => {
  const map = new Map<string, CanvasEdge>()
  for (const rule of rules.value) {
    if (!rule.enabled) continue
    const sourceId = ruleTriggerDeviceId(rule)
    if (!sourceId || !placedSet.value.has(sourceId)) continue
    for (const action of rule.actions ?? []) {
      const targetId = Number(action.deviceId)
      if (!Number.isInteger(targetId) || targetId <= 0) continue
      if (!placedSet.value.has(targetId)) continue
      const targetDevice = deviceById.value.get(targetId)
      if (!targetDevice || !isActionTarget(targetDevice)) continue

      const key = `${sourceId}:${targetId}`
      let edge = map.get(key)
      if (!edge) {
        edge = {
          id: `edge-${sourceId}-${targetId}`,
          sourceId,
          targetId,
          rules: [],
          actionTypes: [],
          enabled: true,
        }
        map.set(key, edge)
      }
      if (!edge.rules.some(item => item.id === rule.id)) edge.rules.push(rule)
      if (!edge.actionTypes.includes(action.type)) edge.actionTypes.push(action.type)
    }
  }
  return [...map.values()]
})

const selectedNodeDetail = computed<SceneNodeDetail | null>(() => {
  const current = selection.value
  // 多选时检查器显示最后点击的节点（design §8.2）
  let deviceId: number | null = null
  if (current?.type === 'node') deviceId = current.deviceId
  else if (current?.type === 'nodes') {
    deviceId = current.deviceIds.includes(current.primaryDeviceId)
      ? current.primaryDeviceId
      : current.deviceIds[current.deviceIds.length - 1] ?? null
  }
  if (!deviceId) return null
  const node = doc.nodes.find(item => Number(item.deviceId) === deviceId)
  if (!node) return null
  const related = rules.value
    .filter(rule => ruleRefsDevice(rule, deviceId))
    .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.id - b.id)
  return {
    device: deviceById.value.get(deviceId) ?? null,
    node,
    rules: related,
    edgeCount: edges.value.filter(edge => edge.sourceId === deviceId || edge.targetId === deviceId).length,
  }
})

const inspectorMode = computed<'node' | 'edge' | 'none'>(() => {
  const current = selection.value
  if (!current) return 'none'
  return current.type === 'edge' ? 'edge' : 'node'
})

const selectedEdgeDetail = computed<SceneEdgeDetail | null>(() => {
  const current = selection.value
  if (!current || current.type !== 'edge') return null
  const edge = edges.value.find(item => item.sourceId === current.sourceId && item.targetId === current.targetId)
  if (!edge) return null
  return {
    source: deviceById.value.get(edge.sourceId) ?? null,
    target: deviceById.value.get(edge.targetId) ?? null,
    rules: edge.rules,
    actionTypes: edge.actionTypes,
  }
})

const connectionSource = computed(() => {
  const pending = pendingConnection.value
  return pending ? deviceById.value.get(pending.sourceId) ?? null : null
})

const connectionTarget = computed(() => {
  const pending = pendingConnection.value
  return pending ? deviceById.value.get(pending.targetId) ?? null : null
})

const unplacedRuleCount = computed(() => {
  return rules.value.filter((rule) => {
    if (!rule.enabled) return false
    const ids = [ruleTriggerDeviceId(rule), ...ruleActionDeviceIds(rule)]
      .filter((id): id is number => Number.isInteger(id) && id > 0)
    if (!ids.length) return false
    return ids.some(id => !placedSet.value.has(id) && deviceById.value.has(id))
  }).length
})

const zoomPercent = computed(() => Math.round(clamp(Number(doc.viewport?.zoom ?? 1), MIN_ZOOM, MAX_ZOOM) * 100))

// 选中对象被删除/规则被停用后自动收起检查器
watch(selectedNodeDetail, (value) => {
  const current = selection.value
  if ((current?.type === 'node' || current?.type === 'nodes') && !value) selection.value = null
})
watch(selectedEdgeDetail, (value) => {
  if (selection.value?.type === 'edge' && !value) selection.value = null
})

// ---------- 数据加载 ----------

function flash(message: string) {
  notice.value = message
  if (flashTimer) clearTimeout(flashTimer)
  flashTimer = setTimeout(() => {
    notice.value = ''
    flashTimer = null
  }, 6000)
}

async function fetchAllDevices(): Promise<SceneDevice[]> {
  const items: SceneDevice[] = []
  let offset = 0
  for (let page = 0; page < 5; page += 1) {
    const data = await $fetch<any>('/api/admin/devices', { query: { limit: 200, offset } })
    const chunk: SceneDevice[] = Array.isArray(data?.items) ? data.items : []
    items.push(...chunk)
    const total = Number(data?.total ?? items.length)
    offset = items.length
    if (!chunk.length || items.length >= total) break
  }
  return items
}

async function fetchAllRules(): Promise<SceneRule[]> {
  const items: SceneRule[] = []
  let offset = 0
  for (let page = 0; page < 5; page += 1) {
    const data = await $fetch<any>('/api/admin/automation/rules', { query: { limit: 200, offset } })
    const chunk: SceneRule[] = Array.isArray(data?.items) ? data.items : []
    items.push(...chunk)
    const total = Number(data?.total ?? items.length)
    offset = items.length
    if (!chunk.length || items.length >= total) break
  }
  return items
}

async function fetchLayoutList(): Promise<SceneLayoutSummary[]> {
  const data = await $fetch<any>('/api/admin/layouts')
  const list = Array.isArray(data?.items)
    ? data.items
    : Array.isArray(data?.layouts)
      ? data.layouts
      : Array.isArray(data)
        ? data
        : []
  return list as SceneLayoutSummary[]
}

async function bootstrap() {
  loading.value = true
  bootError.value = ''
  layoutLoadToken += 1
  try {
    const [deviceList, ruleList, layoutList] = await Promise.all([
      fetchAllDevices(),
      fetchAllRules(),
      fetchLayoutList(),
    ])
    devices.value = deviceList
    rules.value = ruleList
    layouts.value = layoutList

    if (!layoutList.length) {
      currentId.value = null
      layout.value = null
      delete doc.background
      Object.assign(doc, emptyDoc())
      resetHistory()
      dirty.value = false
      lastSavedAt.value = null
      saveError.value = ''
      conflict.value = false
      bootError.value = ''
      return
    }

    const preferred = currentId.value && layoutList.some(item => item.id === currentId.value)
      ? currentId.value
      : layoutList[0].id
    await loadLayout(preferred)
  } catch (err) {
    bootError.value = apiErrorMessage(err, '加载场景失败')
  } finally {
    loading.value = false
  }
}

async function loadLayout(id: number) {
  const token = ++layoutLoadToken
  const data = await $fetch<any>(`/api/admin/layouts/${id}`)
  // 连续切换场景时只认最后一次请求
  if (token !== layoutLoadToken) return
  const record = data?.layout ?? data
  if (!record || !record.id) throw new Error('场景数据为空')

  const normalized = normalizeDoc(record.doc)
  const nextLayout: SceneLayout = {
    id: Number(record.id),
    siteId: record.siteId ?? null,
    name: String(record.name ?? `场景 ${record.id}`),
    width: Number(record.width ?? 1920) || 1920,
    height: Number(record.height ?? 1080) || 1080,
    backgroundUrl: record.backgroundUrl ?? null,
    version: Number(record.version ?? 1) || 1,
    status: record.status ?? 'draft',
    publishedAt: record.publishedAt ?? null,
    updatedAt: record.updatedAt ?? undefined,
    doc: normalized,
  }

  boardRef.value?.cancelInteraction?.()
  currentId.value = nextLayout.id
  // doc.background 是可选项：先删掉上一场景的背景，避免 Object.assign 留下旧值
  delete doc.background
  Object.assign(doc, normalized)
  if (!nextLayout.backgroundUrl && normalized.background?.url) {
    nextLayout.backgroundUrl = normalized.background.url
  }
  if (nextLayout.backgroundUrl && !doc.background?.url) {
    doc.background = { url: nextLayout.backgroundUrl, opacity: 0.4 }
  }
  layout.value = nextLayout

  selection.value = null
  pendingConnection.value = null
  actionDialogOpen.value = false
  settingsOpen.value = false
  dirty.value = false
  lastSavedAt.value = null
  saveError.value = ''
  conflict.value = false
  changeSeq.value = 0
  publishing.value = false
  publishErrors.value = []
  versions.value = []
  versionsError.value = ''
  resetHistory()
  cancelScheduledSave()
  bootError.value = ''
}

async function refreshLayoutList() {
  layouts.value = await fetchLayoutList()
}

async function refreshRules() {
  try {
    rules.value = await fetchAllRules()
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '刷新联动规则失败')
  }
}

async function refreshDeviceList() {
  devicesLoading.value = true
  try {
    devices.value = await fetchAllDevices()
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '刷新设备失败')
  } finally {
    devicesLoading.value = false
  }
}

// ---------- 历史 / 自动保存 ----------

function resetHistory() {
  past.value = []
  future.value = []
}

function captureSnapshot(): SceneSnapshot {
  const current = layout.value
  return {
    doc: cloneDoc(doc),
    name: current?.name ?? '',
    width: Number(current?.width ?? 1920),
    height: Number(current?.height ?? 1080),
    backgroundUrl: current?.backgroundUrl ?? null,
  }
}

function pushHistory() {
  past.value.push(captureSnapshot())
  if (past.value.length > HISTORY_LIMIT) past.value.shift()
  future.value = []
}

function applyDocSnapshot(snapshot: LayoutDoc) {
  const next = normalizeDoc(snapshot)
  doc.nodes = next.nodes
  doc.viewport = next.viewport
  doc.grid = next.grid
  if (next.background) doc.background = next.background
  else delete doc.background
}

function applySnapshot(snapshot: SceneSnapshot) {
  applyDocSnapshot(snapshot.doc)
  if (!layout.value) return
  layout.value = {
    ...layout.value,
    name: snapshot.name,
    width: snapshot.width,
    height: snapshot.height,
    backgroundUrl: snapshot.backgroundUrl,
  }
  const entry = layouts.value.find(item => item.id === layout.value!.id)
  if (entry) entry.name = snapshot.name
}

function undo() {
  if (readonly.value || !past.value.length) return
  const previous = past.value.pop()!
  future.value.push(captureSnapshot())
  if (future.value.length > HISTORY_LIMIT) future.value.shift()
  applySnapshot(previous)
  markDirty()
  flash('已撤销')
}

function redo() {
  if (readonly.value || !future.value.length) return
  const next = future.value.pop()!
  past.value.push(captureSnapshot())
  if (past.value.length > HISTORY_LIMIT) past.value.shift()
  applySnapshot(next)
  markDirty()
  flash('已重做')
}

function markDirty() {
  dirty.value = true
  changeSeq.value += 1
  if (!readonly.value && layout.value) scheduleSave()
}

function cancelScheduledSave() {
  if (saveTimer) {
    clearTimeout(saveTimer)
    saveTimer = null
  }
}

function scheduleSave() {
  if (readonly.value || !layout.value) return
  cancelScheduledSave()
  saveTimer = setTimeout(() => {
    saveTimer = null
    void saveDoc()
  }, 800)
}

function isConflictError(err: unknown) {
  const status = Number((err as any)?.statusCode ?? (err as any)?.status ?? (err as any)?.response?.status)
  return status === 409
}

async function saveDoc(): Promise<boolean> {
  if (!layout.value) return false
  if (!dirty.value) return true
  if (savingPromise.value) return savingPromise.value
  const promise = performSave().finally(() => {
    savingPromise.value = null
  })
  savingPromise.value = promise
  return promise
}

async function performSave(): Promise<boolean> {
  const current = layout.value
  if (!current) return false
  const seq = changeSeq.value
  cancelScheduledSave()
  saving.value = true
  saveError.value = ''

  try {
    const data = await $fetch<any>(`/api/admin/layouts/${current.id}`, {
      method: 'PUT',
      body: {
        version: current.version,
        doc: cloneDoc(doc),
        width: current.width,
        height: current.height,
        backgroundUrl: current.backgroundUrl,
        name: current.name,
      },
    })
    // 请求期间切换了场景：不要用旧场景的响应覆盖新场景
    if (currentId.value !== current.id) return true
    const record = data?.layout ?? data
    if (record) {
      if (changeSeq.value === seq) {
        updateLayoutFields(record)
      } else {
        // 保存期间又有本地改动：只同步服务端 version/status，别覆盖仍在编辑的元数据
        updateLayoutFields({
          id: record.id,
          version: record.version,
          status: record.status,
          publishedAt: record.publishedAt,
          updatedAt: record.updatedAt,
        })
      }
    } else if (layout.value) {
      layout.value = { ...layout.value, version: layout.value.version + 1 }
    }
    lastSavedAt.value = Date.now()
    conflict.value = false
    if (changeSeq.value === seq) {
      dirty.value = false
    } else {
      dirty.value = true
      scheduleSave()
    }
    return true
  } catch (err) {
    if (currentId.value !== current.id) return false
    if (isConflictError(err)) {
      saving.value = false
      await handleConflict(err)
      return false
    }
    saveError.value = apiErrorMessage(err, '自动保存失败')
    return false
  } finally {
    saving.value = false
  }
}

async function saveNow() {
  if (!layout.value || readonly.value) return
  cancelScheduledSave()
  if (!dirty.value) {
    flash('已是最新版本')
    return
  }
  const ok = await saveDoc()
  if (ok) flash('已保存')
}

async function ensureSaved(): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!dirty.value) return true
    const ok = await saveDoc()
    if (!ok) return false
  }
  return !dirty.value
}

function updateLayoutFields(source: any) {
  if (!layout.value || !source) return
  const next: SceneLayout = { ...layout.value }
  if (Number.isFinite(Number(source.id))) next.id = Number(source.id)
  if (typeof source.name === 'string' && source.name) next.name = source.name
  if (Number.isFinite(Number(source.width))) next.width = Number(source.width)
  if (Number.isFinite(Number(source.height))) next.height = Number(source.height)
  if ('backgroundUrl' in source) next.backgroundUrl = source.backgroundUrl ?? null
  if (Number.isFinite(Number(source.version))) next.version = Number(source.version)
  if (typeof source.status === 'string') next.status = source.status
  if ('publishedAt' in source) next.publishedAt = source.publishedAt ?? null
  if (typeof source.updatedAt === 'string') next.updatedAt = source.updatedAt
  if (source.doc) next.doc = normalizeDoc(source.doc)
  layout.value = next

  const entry = layouts.value.find(item => item.id === next.id)
  if (entry) {
    entry.name = next.name
    entry.version = next.version
    entry.status = next.status
    entry.updatedAt = next.updatedAt
  }
  if (next.backgroundUrl) {
    if (!doc.background?.url) doc.background = { url: next.backgroundUrl, opacity: 0.4 }
  } else if (doc.background?.url) {
    delete doc.background
  }
}

async function handleConflict(err: unknown) {
  conflict.value = true
  const data = (err as any)?.data
  const serverVersion = data?.version ?? data?.data?.version ?? null
  const ok = window.confirm(
    `画布已被他人修改${serverVersion ? `（服务器版本 v${serverVersion}）` : ''}。\n`
    + '重新加载最新版本会丢弃当前未保存的改动，是否继续？',
  )
  if (ok && currentId.value) {
    try {
      await loadLayout(currentId.value)
      flash('已重新加载最新版本')
    } catch (reloadError) {
      saveError.value = apiErrorMessage(reloadError, '重新加载最新版本失败')
    }
  } else {
    saveError.value = '保存冲突：画布已被他人修改。请点击「重新加载」获取服务器最新版本。'
  }
}

async function reloadLayout() {
  if (!currentId.value) return
  if (dirty.value && !window.confirm('重新加载会丢弃当前未保存的改动，继续？')) return
  cancelScheduledSave()
  try {
    await loadLayout(currentId.value)
    flash('已重新加载最新版本')
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '重新加载失败')
  }
}

// ---------- 发布 / 版本 ----------

function extractErrors(err: unknown): string[] {
  const body = (err as any)?.data
  const candidates = [
    body?.errors,
    body?.data?.errors,
    (err as any)?.response?._data?.errors,
    body?.data,
  ]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    return candidate.map((item: any) => {
      if (typeof item === 'string') return item
      if (item && typeof item === 'object') return item.message ?? item.msg ?? JSON.stringify(item)
      return String(item)
    })
  }
  return []
}

async function publishScene() {
  if (!layout.value || readonly.value || publishing.value) return
  cancelScheduledSave()
  publishErrors.value = []
  errorMessage.value = ''

  const saved = await ensureSaved()
  if (!saved) {
    errorMessage.value = '发布前保存失败，请先处理保存错误'
    return
  }

  publishing.value = true
  const targetLayout = layout.value
  if (!targetLayout) {
    publishing.value = false
    return
  }
  const publishLayoutId = targetLayout.id
  const publishVersion = targetLayout.version
  try {
    const data = await $fetch<any>(`/api/admin/layouts/${publishLayoutId}/publish`, {
      method: 'POST',
      body: { version: publishVersion },
    })
    if (currentId.value !== publishLayoutId) return
    if (data?.layout) updateLayoutFields(data.layout)
    else await refreshLayoutMeta()
    const versionLabel = data?.snapshotVersion ?? data?.layout?.version ?? publishVersion
    flash(`已发布 v${versionLabel}`)
    await loadVersions()
  } catch (err) {
    if (currentId.value !== publishLayoutId) return
    const errors = extractErrors(err)
    if (errors.length) {
      publishErrors.value = errors
      errorMessage.value = '发布校验未通过，请按提示修正后再发布'
    } else {
      errorMessage.value = apiErrorMessage(err, '发布失败')
    }
  } finally {
    publishing.value = false
  }
}

async function refreshLayoutMeta() {
  if (!currentId.value) return
  const data = await $fetch<any>(`/api/admin/layouts/${currentId.value}`)
  updateLayoutFields(data?.layout ?? data)
}

async function loadVersions() {
  if (!currentId.value) return
  versionsLoading.value = true
  versionsError.value = ''
  try {
    const data = await $fetch<any>(`/api/admin/layouts/${currentId.value}/versions`)
    const list = Array.isArray(data?.items)
      ? data.items
      : Array.isArray(data?.versions)
        ? data.versions
        : Array.isArray(data)
          ? data
          : []
    versions.value = list
      .map((item: any) => ({
        version: Number(item.version),
        publishedAt: item.publishedAt ?? null,
        publishedBy: item.publishedBy ?? null,
      }))
      .filter((item: SceneVersion) => Number.isFinite(item.version))
      .sort((a: SceneVersion, b: SceneVersion) => b.version - a.version)
  } catch (err) {
    versionsError.value = apiErrorMessage(err, '加载历史版本失败')
  } finally {
    versionsLoading.value = false
  }
}

async function rollbackVersion(version: number) {
  const layoutId = currentId.value
  if (!layoutId || readonly.value || rollingBack.value) return
  if (!window.confirm(`回滚到 v${version}？当前草稿会被该版本覆盖，并生成新的版本号。`)) return
  rollingBack.value = true
  try {
    await $fetch(`/api/admin/layouts/${layoutId}/rollback`, {
      method: 'POST',
      body: { version },
    })
    await loadLayout(layoutId)
    await loadVersions()
    flash(`已回滚到 v${version}`)
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '回滚失败')
  } finally {
    rollingBack.value = false
  }
}

function openSettings() {
  if (!layout.value) return
  settingsOpen.value = true
  void loadVersions()
}

function applySettings(payload: SceneSettingsPayload) {
  if (!layout.value || readonly.value) return
  pushHistory()
  layout.value = {
    ...layout.value,
    name: payload.name,
    width: payload.width,
    height: payload.height,
    backgroundUrl: payload.backgroundUrl,
  }
  if (payload.backgroundUrl) {
    doc.background = { url: payload.backgroundUrl, opacity: payload.backgroundOpacity }
  } else {
    delete doc.background
  }
  for (const node of doc.nodes) {
    node.x = clamp(node.x, 0, Math.max(0, payload.width - node.w))
    node.y = clamp(node.y, 0, Math.max(0, payload.height - node.h))
  }
  const entry = layouts.value.find(item => item.id === layout.value!.id)
  if (entry) entry.name = payload.name
  settingsOpen.value = false
  markDirty()
  flash('画布设置已更新，正在自动保存')
}

// ---------- 场景切换 / 新建 ----------

async function createScene() {
  if (readonly.value) return
  if (dirty.value && !window.confirm('当前画布有未保存的改动，新建场景会丢失这些改动，继续？')) return
  const input = window.prompt('新建场景名称（≤64 字）', `场景 ${layouts.value.length + 1}`)
  if (input === null) return
  const name = input.trim()
  if (!name) {
    errorMessage.value = '场景名称不能为空'
    return
  }
  if (name.length > 64) {
    errorMessage.value = '场景名称不能超过 64 个字符'
    return
  }
  try {
    const data = await $fetch<any>('/api/admin/layouts', {
      method: 'POST',
      body: { name, doc: emptyDoc() },
    })
    const record = data?.layout ?? data
    try {
      await refreshLayoutList()
    } catch {
      // 列表刷新失败不影响进入新场景
    }
    const nextId = Number(record?.id)
    if (Number.isInteger(nextId) && nextId > 0) await loadLayout(nextId)
    else if (layouts.value.length) await loadLayout(layouts.value[0].id)
    flash(`已创建场景「${name}」`)
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '新建场景失败')
  }
}

async function onSwitchScene(event: Event) {
  const select = event.target as HTMLSelectElement
  const id = Number(select.value)
  if (!Number.isInteger(id) || id === currentId.value) return
  if (dirty.value && !window.confirm('当前画布有未保存的改动，切换场景会丢失这些改动，继续？')) {
    select.value = String(currentId.value ?? '')
    return
  }
  cancelScheduledSave()
  try {
    await loadLayout(id)
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '加载场景失败')
    select.value = String(currentId.value ?? '')
  }
}

// ---------- 画布操作 ----------

function makeNode(device: SceneDevice, x: number, y: number): LayoutNode {
  const width = layout.value?.width ?? 1920
  const height = layout.value?.height ?? 1080
  nodeSequence += 1
  return {
    id: `node-${device.id}-${Date.now().toString(36)}-${nodeSequence}`,
    deviceId: device.id,
    kind: deviceKind(device),
    x: clamp(Math.round(x), 0, Math.max(0, width - NODE_WIDTH)),
    y: clamp(Math.round(y), 0, Math.max(0, height - NODE_HEIGHT)),
    w: NODE_WIDTH,
    h: NODE_HEIGHT,
  }
}

function findFreeSpot() {
  const canvasWidth = layout.value?.width ?? 1920
  const canvasHeight = layout.value?.height ?? 1080
  const gapX = 32
  const gapY = 28
  const margin = 40
  for (let row = 0; row < 60; row += 1) {
    for (let col = 0; col < 20; col += 1) {
      const x = margin + col * (NODE_WIDTH + gapX)
      const y = margin + row * (NODE_HEIGHT + gapY)
      if (x + NODE_WIDTH > canvasWidth - 8 || y + NODE_HEIGHT > canvasHeight - 8) continue
      const overlaps = doc.nodes.some((node) => {
        return x < node.x + node.w + gapX / 2
          && x + NODE_WIDTH + gapX / 2 > node.x
          && y < node.y + node.h + gapY / 2
          && y + NODE_HEIGHT + gapY / 2 > node.y
      })
      if (!overlaps) return { x, y }
    }
  }
  return { x: margin, y: margin }
}

function selectNode(deviceId: number) {
  selection.value = { type: 'node', deviceId }
}

function addDevice(deviceId: number) {
  if (readonly.value) return
  if (hasNodeForDevice(doc.nodes, deviceId)) {
    selectNode(deviceId)
    return
  }
  const device = deviceById.value.get(deviceId)
  if (!device) return
  const spot = findFreeSpot()
  pushHistory()
  doc.nodes.push(makeNode(device, spot.x, spot.y))
  markDirty()
  selectNode(deviceId)
  flash(`已放置「${device.name}」`)
}

function onDropDevice(payload: { deviceId: number, x: number, y: number }) {
  if (readonly.value) return
  const device = deviceById.value.get(payload.deviceId)
  if (!device) return
  if (hasNodeForDevice(doc.nodes, payload.deviceId)) {
    selectNode(payload.deviceId)
    flash('该设备已经在画布上了')
    return
  }
  pushHistory()
  doc.nodes.push(makeNode(device, payload.x, payload.y))
  markDirty()
  selectNode(payload.deviceId)
}

function onMoveNodes(payload: { nodes: Array<{ nodeId: string, x: number, y: number }> }) {
  if (readonly.value) return
  const canvasWidth = layout.value?.width ?? 1920
  const canvasHeight = layout.value?.height ?? 1080
  const updates: Array<{ node: LayoutNode, x: number, y: number }> = []
  for (const item of payload?.nodes ?? []) {
    const node = doc.nodes.find(candidate => candidate.id === item.nodeId)
    if (!node) continue
    if (!Number.isFinite(Number(item.x)) || !Number.isFinite(Number(item.y))) continue
    const x = clamp(Math.round(Number(item.x)), 0, Math.max(0, canvasWidth - node.w))
    const y = clamp(Math.round(Number(item.y)), 0, Math.max(0, canvasHeight - node.h))
    if (x === node.x && y === node.y) continue
    updates.push({ node, x, y })
  }
  if (!updates.length) return
  pushHistory()
  for (const update of updates) {
    update.node.x = update.x
    update.node.y = update.y
  }
  markDirty()
}

/** 只删除“放置”，不删除设备/规则；多选删除一次历史快照（design §8.2、§8.4） */
function onDeleteNodes(payload: { deviceIds: number[] }) {
  if (readonly.value) return
  const ids = new Set<number>()
  for (const raw of payload?.deviceIds ?? []) {
    const id = Number(raw)
    if (Number.isInteger(id) && id > 0) ids.add(id)
  }
  if (!ids.size) return
  const remaining = doc.nodes.filter(node => !ids.has(Number(node.deviceId)))
  const removed = doc.nodes.length - remaining.length
  if (!removed) return
  pushHistory()
  doc.nodes = remaining
  selection.value = null
  markDirty()
  flash(`已从画布移除 ${removed} 个节点（规则保留，Ctrl+Z 可撤销）`)
}

function onOpenDevice(payload: { deviceId: number }) {
  const deviceId = Number(payload?.deviceId)
  if (!Number.isInteger(deviceId) || deviceId <= 0) return
  void navigateTo(`/admin/devices?deviceId=${deviceId}`)
}

function onViewport(viewport: LayoutViewport) {
  doc.viewport = {
    x: Number(viewport.x ?? 0),
    y: Number(viewport.y ?? 0),
    zoom: clamp(Number(viewport.zoom ?? 1), MIN_ZOOM, MAX_ZOOM),
  }
  // 纯平移/缩放不标记 dirty：服务端任何 PUT 都会把已发布场景退回 draft，
  // 不能因为看了一眼就把“已发布”变成“未发布”。视口会随下一次节点编辑一起保存。
}

function removeNode(deviceId: number) {
  if (readonly.value) return
  const index = doc.nodes.findIndex(item => Number(item.deviceId) === deviceId)
  if (index < 0) return
  pushHistory()
  doc.nodes.splice(index, 1)
  selection.value = null
  markDirty()
  flash('已从画布移除（规则保留，Ctrl+Z 可撤销）')
}

function autoPlaceMissing() {
  if (readonly.value) return
  const missing = new Set<number>()
  for (const rule of rules.value) {
    if (!rule.enabled) continue
    const ids = [ruleTriggerDeviceId(rule), ...ruleActionDeviceIds(rule)]
      .filter((id): id is number => Number.isInteger(id) && id > 0)
    if (!ids.some(id => !placedSet.value.has(id))) continue
    for (const id of ids) {
      if (!placedSet.value.has(id) && deviceById.value.has(id) && !missing.has(id)) missing.add(id)
    }
  }
  if (!missing.size) {
    flash('没有需要放置的设备')
    return
  }
  pushHistory()
  for (const deviceId of missing) {
    const device = deviceById.value.get(deviceId)
    if (!device) continue
    const spot = findFreeSpot()
    doc.nodes.push(makeNode(device, spot.x, spot.y))
  }
  markDirty()
  flash(`已自动放置 ${missing.size} 台设备`)
}

function onSelect(next: SceneSelection) {
  selection.value = next
}

function onConnect(payload: { sourceId: number, targetId: number }) {
  if (readonly.value) return
  const source = deviceById.value.get(payload.sourceId)
  const target = deviceById.value.get(payload.targetId)
  if (!source || !target) {
    errorMessage.value = '设备不存在，无法创建联动'
    return
  }
  if (!isTerminal(source)) {
    errorMessage.value = '联动必须从识别终端拖出'
    return
  }
  if (!isActionTarget(target) || !actionTypesForDevice(target).length) {
    errorMessage.value = `「${target.name}」不支持联动动作，只有门锁、灯、音响、屏可以作为目标`
    return
  }
  pendingConnection.value = { sourceId: payload.sourceId, targetId: payload.targetId }
  connectionError.value = ''
  actionDialogOpen.value = true
}

function closeConnectionDialog() {
  if (connectionBusy.value) return
  actionDialogOpen.value = false
  pendingConnection.value = null
  connectionError.value = ''
}

async function submitConnection(payload: SceneConnectionPayload) {
  const pending = pendingConnection.value
  if (!pending || readonly.value) return
  connectionBusy.value = true
  connectionError.value = ''
  try {
    await $fetch('/api/admin/automation/rules', {
      method: 'POST',
      body: {
        name: payload.name,
        siteId: layout.value?.siteId ?? null,
        enabled: true,
        priority: 100,
        trigger: { type: triggerTypeForCanvas(), params: { terminalDeviceId: pending.sourceId } },
        conditions: [],
        actions: [{
          type: payload.type,
          deviceId: pending.targetId,
          params: payload.params,
          delayMs: 0,
          timeoutMs: String(payload.type).startsWith('door.') ? 5000 : 2000,
          retries: 1,
        }],
        cooldownMs: payload.cooldownMs,
        stopOnError: false,
      },
    })
    const sourceId = pending.sourceId
    const targetId = pending.targetId
    await refreshRules()
    actionDialogOpen.value = false
    pendingConnection.value = null
    selection.value = { type: 'edge', sourceId, targetId }
    flash(`已创建联动规则「${payload.name}」`)
  } catch (err) {
    connectionError.value = apiErrorMessage(err, '创建联动失败')
  } finally {
    connectionBusy.value = false
  }
}

// ---------- 规则操作 ----------

function notifyRulesChanged(message: string) {
  flash(message)
}

async function toggleRule(rule: SceneRule) {
  if (readonly.value || ruleBusyId.value !== null) return
  ruleBusyId.value = rule.id
  try {
    await $fetch(`/api/admin/automation/rules/${rule.id}/toggle`, {
      method: 'POST',
      body: { enabled: !rule.enabled },
    })
    await refreshRules()
    notifyRulesChanged(rule.enabled ? '规则已停用，相关连线已隐藏' : '规则已启用，相关连线已恢复')
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '切换规则失败')
  } finally {
    ruleBusyId.value = null
  }
}

async function deleteRule(rule: SceneRule) {
  if (readonly.value || ruleBusyId.value !== null) return
  if (!window.confirm(`删除规则「${rule.name}」？这是软删（enabled=false），历史运行记录保留。`)) return
  ruleBusyId.value = rule.id
  try {
    await $fetch(`/api/admin/automation/rules/${rule.id}`, { method: 'DELETE' })
    await refreshRules()
    notifyRulesChanged('规则已删除（软删），相关连线已移除')
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '删除规则失败')
  } finally {
    ruleBusyId.value = null
  }
}

async function toggleEdge() {
  const edge = selectedEdgeDetail.value
  if (!edge || readonly.value || pairBusy.value) return
  const enabledRules = edge.rules.filter(rule => rule.enabled)
  if (!enabledRules.length) return
  if (!window.confirm(`停用这条连线上的 ${enabledRules.length} 条规则？停用后连线会从画布消失，可随时重新启用。`)) return

  pairBusy.value = true
  try {
    await Promise.all(enabledRules.map(rule => $fetch(`/api/admin/automation/rules/${rule.id}/toggle`, {
      method: 'POST',
      body: { enabled: false },
    })))
    await refreshRules()
    selection.value = null
    notifyRulesChanged('连线已停用（对应规则已停用）')
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '停用连线失败')
  } finally {
    pairBusy.value = false
  }
}

async function deleteEdge() {
  const edge = selectedEdgeDetail.value
  if (!edge || readonly.value || pairBusy.value) return
  if (!window.confirm(
    `删除这条连线？将软删 ${edge.rules.length} 条规则（enabled=false），历史运行记录保留；`
    + '之后可在联动规则页重新启用。',
  )) return

  pairBusy.value = true
  try {
    await Promise.all(edge.rules.map(rule => $fetch(`/api/admin/automation/rules/${rule.id}`, { method: 'DELETE' })))
    await refreshRules()
    selection.value = null
    notifyRulesChanged('连线已删除（对应规则已软删）')
  } catch (err) {
    errorMessage.value = apiErrorMessage(err, '删除连线失败')
  } finally {
    pairBusy.value = false
  }
}

function openRulesPage(deviceId?: number) {
  const query = Number.isInteger(deviceId) && Number(deviceId) > 0 ? { deviceId: Number(deviceId) } : undefined
  void navigateTo({ path: '/admin/automation/rules', ...(query ? { query } : {}) })
}

// ---------- SSE 运行流（§8.7） ----------

/** 900ms 后移除脉冲；同一目标重复命中时重新计时，保证最后一次事件看得到 */
function schedulePulseClear(key: string, clear: () => void) {
  const existing = pulseTimers.get(key)
  if (existing) clearTimeout(existing)
  const timer = setTimeout(() => {
    pulseTimers.delete(key)
    clear()
  }, PULSE_DURATION_MS)
  pulseTimers.set(key, timer)
}

function pulseDevice(deviceId: number, failed: boolean) {
  if (!pulseDeviceIds.value.includes(deviceId)) {
    pulseDeviceIds.value = [...pulseDeviceIds.value, deviceId]
  }
  if (failed) {
    if (!pulseFailureDeviceIds.value.includes(deviceId)) {
      pulseFailureDeviceIds.value = [...pulseFailureDeviceIds.value, deviceId]
    }
  } else {
    pulseFailureDeviceIds.value = pulseFailureDeviceIds.value.filter(id => id !== deviceId)
  }
  schedulePulseClear(`device:${deviceId}`, () => {
    pulseDeviceIds.value = pulseDeviceIds.value.filter(id => id !== deviceId)
    pulseFailureDeviceIds.value = pulseFailureDeviceIds.value.filter(id => id !== deviceId)
  })
}

function pulseRule(ruleId: number) {
  if (!pulseRuleIds.value.includes(ruleId)) {
    pulseRuleIds.value = [...pulseRuleIds.value, ruleId]
  }
  schedulePulseClear(`rule:${ruleId}`, () => {
    pulseRuleIds.value = pulseRuleIds.value.filter(id => id !== ruleId)
  })
}

interface RunUpdatedEvent {
  type: 'run.updated'
  runId?: number
  ruleId?: number
  status?: string
  reason?: string | null
  sourceDeviceId?: number
  deviceIds?: number[]
}

function handleRunStreamMessage(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const event = raw as RunUpdatedEvent
  if (event.type !== 'run.updated') return

  const failed = event.status === 'failed'
  const deviceIds = new Set<number>()
  const sourceDeviceId = Number(event.sourceDeviceId)
  if (Number.isInteger(sourceDeviceId) && sourceDeviceId > 0) deviceIds.add(sourceDeviceId)
  if (Array.isArray(event.deviceIds)) {
    for (const rawId of event.deviceIds) {
      const id = Number(rawId)
      if (Number.isInteger(id) && id > 0) deviceIds.add(id)
    }
  }
  for (const deviceId of deviceIds) pulseDevice(deviceId, failed)

  const ruleId = Number(event.ruleId)
  if (Number.isInteger(ruleId) && ruleId > 0) pulseRule(ruleId)
}

function startRunStream() {
  if (runStream || typeof window === 'undefined' || typeof EventSource === 'undefined') return
  try {
    runStream = new EventSource('/api/admin/automation/stream')
  } catch {
    runStream = null
    return
  }
  runStream.onmessage = (event) => {
    try {
      handleRunStreamMessage(JSON.parse(event.data))
    } catch {
      // 忽略无法解析的帧；SSE 只做装饰，不能影响编辑
    }
  }
  // 断线由 EventSource 自动重连；不弹错误、不阻塞画布
  runStream.onerror = () => {}
}

function stopRunStream() {
  runStream?.close()
  runStream = null
  for (const timer of pulseTimers.values()) clearTimeout(timer)
  pulseTimers.clear()
  pulseDeviceIds.value = []
  pulseFailureDeviceIds.value = []
  pulseRuleIds.value = []
}

// ---------- 键盘 / 响应式 ----------

function isTypingTarget(target: EventTarget | null) {
  const element = target as HTMLElement | null
  if (!element) return false
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || Boolean(element.isContentEditable)
}

function onPageKeydown(event: KeyboardEvent) {
  if (isTypingTarget(event.target)) return
  if (actionDialogOpen.value || settingsOpen.value) return
  const meta = event.ctrlKey || event.metaKey

  if (meta && event.key.toLowerCase() === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if (meta && event.key.toLowerCase() === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (meta && event.key.toLowerCase() === 's') {
    event.preventDefault()
    void saveNow()
    return
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    // 节点删除由 CanvasBoard 统一处理（单选/多选都 emit delete-nodes），这里只保留连线删除
    if (selection.value?.type === 'edge') {
      event.preventDefault()
      void deleteEdge()
    }
  }
}

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value) return
  event.preventDefault()
  event.returnValue = ''
}

function syncNarrow() {
  narrow.value = mediaQuery ? mediaQuery.matches : (typeof window !== 'undefined' && window.innerWidth < 1024)
}

function dismissGuide() {
  showGuide.value = false
  try {
    window.localStorage.setItem(GUIDE_KEY, '1')
  } catch {
    // 隐私模式/禁用 localStorage 时只在本次会话隐藏
  }
}

onMounted(() => {
  try {
    showGuide.value = window.localStorage.getItem(GUIDE_KEY) !== '1'
  } catch {
    showGuide.value = true
  }
  mediaQuery = window.matchMedia('(max-width: 1023px)')
  syncNarrow()
  mediaQuery.addEventListener('change', syncNarrow)
  window.addEventListener('keydown', onPageKeydown)
  window.addEventListener('beforeunload', onBeforeUnload)
  startRunStream()
  void bootstrap()
})

onBeforeUnmount(() => {
  stopRunStream()
  // 离开页面时把还没到 800ms 的改动直接发出去（SPA 导航下请求会继续完成）
  if (dirty.value) {
    cancelScheduledSave()
    void saveDoc()
  } else {
    cancelScheduledSave()
  }
  if (flashTimer) clearTimeout(flashTimer)
  mediaQuery?.removeEventListener('change', syncNarrow)
  window.removeEventListener('keydown', onPageKeydown)
  window.removeEventListener('beforeunload', onBeforeUnload)
})
</script>

<template>
  <section class="scenes-page">
    <header class="page-head">
      <div>
        <h1>场景编排</h1>
        <p class="muted">拖设备、拖线生成联动；画布只保存节点位置，连线由联动规则推导。</p>
      </div>
      <div class="page-head-actions">
        <select
          class="select scene-select"
          :value="currentId ?? ''"
          :disabled="loading || !layouts.length"
          aria-label="选择场景"
          @change="onSwitchScene"
        >
          <option v-if="!layouts.length" value="">暂无场景</option>
          <option v-for="item in layouts" :key="item.id" :value="item.id">{{ item.name }}</option>
        </select>
        <button class="btn" type="button" :disabled="readonly || loading" @click="createScene">新建场景</button>
        <button
          class="btn"
          type="button"
          :disabled="!layout || readonly || !dirty || saving"
          @click="saveNow"
        >
          {{ saving ? '保存中…' : '保存' }}
        </button>
        <button
          class="btn btn-primary"
          type="button"
          :disabled="!layout || readonly || publishing"
          @click="publishScene"
        >
          {{ publishing ? '发布中…' : '发布' }}
        </button>
        <button class="btn" type="button" :disabled="!layout" @click="openSettings">画布设置</button>
      </div>
    </header>

    <div v-if="layout" class="scene-statusbar">
      <span class="badge badge-muted">v{{ layout.version }}</span>
      <span class="badge" :class="layout.status === 'published' ? 'badge-ok' : 'badge-warn'">
        {{ layout.status === 'published' ? '已发布' : '未发布' }}
      </span>
      <span v-if="layout.publishedAt" class="muted">发布于 {{ formatDateTime(layout.publishedAt) }}</span>
      <span v-if="dirty" class="badge badge-warn">未保存</span>
      <span v-else-if="lastSavedAt" class="badge badge-ok">已保存</span>
      <span v-if="saving" class="muted">保存中…</span>
      <span v-if="layout.updatedAt" class="muted">更新 {{ formatDateTime(layout.updatedAt) }}</span>
    </div>

    <div v-if="showGuide && !readonly && layout" class="scene-guide">
      <div>
        <strong>怎么编辑</strong>
        <span>① 从左侧拖入设备（或点设备卡片）</span>
        <span>② 从终端右侧圆点拖到目标左侧圆点</span>
        <span>③ 在右侧检查器改参数</span>
        <span>④ 点「发布」生效</span>
      </div>
      <button class="btn btn-sm" type="button" @click="dismissGuide">知道了</button>
    </div>

    <div v-if="readonly" class="notice scene-banner readonly-banner">
      只读模式：{{ narrow ? '窗口宽度小于 1024px，仅可查看布局（可平移 / 缩放）。' : '当前账号没有编辑权限。' }}
    </div>

    <div v-if="errorMessage" class="error scene-banner scene-error">
      <span>{{ errorMessage }}</span>
      <button class="btn btn-sm" type="button" @click="errorMessage = ''">关闭</button>
    </div>

    <div v-if="bootError" class="error scene-banner scene-error">
      <span>加载失败：{{ bootError }}</span>
      <button class="btn btn-sm" type="button" @click="bootstrap">重试</button>
    </div>

    <div v-if="saveError" class="error scene-banner scene-error">
      <span>{{ saveError }}</span>
      <span class="scene-error-actions">
        <button class="btn btn-sm" type="button" @click="saveNow">重试保存</button>
        <button class="btn btn-sm" type="button" @click="reloadLayout">重新加载</button>
      </span>
    </div>

    <div v-if="conflict && !saveError" class="notice scene-banner">
      检测到版本冲突。
      <button class="btn btn-sm" type="button" @click="reloadLayout">重新加载服务器最新版本</button>
    </div>

    <div v-if="notice" class="notice scene-banner">{{ notice }}</div>

    <div v-if="publishErrors.length" class="error scene-banner publish-errors">
      <strong>发布校验未通过：</strong>
      <ul>
        <li v-for="(item, index) in publishErrors" :key="index">{{ item }}</li>
      </ul>
      <button class="btn btn-sm" type="button" @click="publishErrors = []">关闭</button>
    </div>

    <div v-if="loading" class="card empty">加载场景中…</div>

    <div v-else-if="!layouts.length || !layout" class="card empty scene-empty">
      <h2>还没有场景</h2>
      <p class="muted">
        场景保存设备在画布上的摆放位置；连线来自联动规则，不会额外保存一份。
      </p>
      <p class="muted">
        新建场景后，勾选设备库的「显示全部设备」，把识别终端和被控设备拖入画布，
        再从终端右侧端口拖线到目标设备左侧端口即可创建第一条联动。
      </p>
      <button class="btn btn-primary" type="button" :disabled="readonly" @click="createScene">新建场景</button>
    </div>

    <div v-else class="scene-shell">
      <ScenePalette
        :devices="devices"
        :placed-ids="placedIds"
        :linked-ids="linkedDeviceIds"
        :show-all="showAll"
        :readonly="readonly"
        :loading="devicesLoading"
        @update:showAll="showAll = $event"
        @add="addDevice"
      />

      <div class="scene-center">
        <div class="scene-toolbar">
          <div class="scene-toolbar-group">
            <button class="btn btn-sm" type="button" :disabled="!canUndo || readonly" title="Ctrl+Z" @click="undo">
              撤销
            </button>
            <button class="btn btn-sm" type="button" :disabled="!canRedo || readonly" title="Ctrl+Shift+Z" @click="redo">
              重做
            </button>
            <button class="btn btn-sm" type="button" title="刷新设备与规则" @click="refreshRules(); refreshDeviceList()">
              刷新
            </button>
          </div>
          <div class="scene-toolbar-group">
            <button class="btn btn-sm" type="button" title="缩小" @click="boardRef?.zoomBy(1 / 1.2)">−</button>
            <span class="muted zoom-label">{{ zoomPercent }}%</span>
            <button class="btn btn-sm" type="button" title="放大" @click="boardRef?.zoomBy(1.2)">＋</button>
            <button class="btn btn-sm" type="button" @click="boardRef?.fitView()">适应</button>
            <button class="btn btn-sm" type="button" title="Ctrl+0" @click="boardRef?.resetView()">100%</button>
          </div>
          <div class="scene-toolbar-group toolbar-hint muted">
            空格 / 中键平移 · 滚轮缩放 · Shift+点击 / 空白拖拽多选 · Delete 移除 · 方向键微移
          </div>
        </div>

        <div v-if="unplacedRuleCount" class="scene-unplaced">
          <span class="muted">{{ unplacedRuleCount }} 条启用中的规则涉及未放置设备，画布上看不到这些连线。</span>
          <button class="btn btn-sm" type="button" :disabled="readonly" @click="autoPlaceMissing">自动放置</button>
        </div>

        <CanvasBoard
          ref="boardRef"
          :doc="doc"
          :width="layout.width"
          :height="layout.height"
          :background-url="layout.backgroundUrl"
          :devices="devices"
          :edges="edges"
          :selection="selection"
          :linked-device-ids="linkedDeviceIds"
          :pulse-device-ids="pulseDeviceIds"
          :pulse-failure-device-ids="pulseFailureDeviceIds"
          :pulse-rule-ids="pulseRuleIds"
          :readonly="readonly"
          @select="onSelect"
          @move-nodes="onMoveNodes"
          @delete-nodes="onDeleteNodes"
          @open-device="onOpenDevice"
          @drop-device="onDropDevice"
          @connect="onConnect"
          @viewport="onViewport"
          @notice="flash"
        />

        <div class="scene-foot muted">
          <span>网格 {{ doc.grid || 8 }}px 吸附</span>
          <span>节点 {{ doc.nodes.length }}</span>
          <span>连线 {{ edges.length }}</span>
          <span>规则 {{ rules.length }}</span>
          <span>场景宽度 {{ layout.width }} · 高度 {{ layout.height }}</span>
        </div>
      </div>

      <div class="scene-inspector-col">
        <SceneInspector
          :mode="inspectorMode"
          :node-view="selectedNodeDetail"
          :edge-view="selectedEdgeDetail"
          :readonly="readonly"
          :busy-rule-id="ruleBusyId"
          :pair-busy="pairBusy"
          @close="selection = null"
          @remove-node="removeNode"
          @toggle-rule="toggleRule"
          @delete-rule="deleteRule"
          @toggle-edge="toggleEdge"
          @delete-edge="deleteEdge"
          @open-rules="openRulesPage"
        />
      </div>
    </div>

    <SceneActionDialog
      :open="actionDialogOpen"
      :source="connectionSource"
      :target="connectionTarget"
      :busy="connectionBusy"
      :error="connectionError"
      @close="closeConnectionDialog"
      @submit="submitConnection"
    />

    <SceneSettingsDialog
      :open="settingsOpen"
      :layout="layout"
      :background-opacity="doc.background?.opacity ?? 0.4"
      :versions="versions"
      :versions-loading="versionsLoading"
      :versions-error="versionsError"
      :rolling-back="rollingBack"
      :readonly="readonly"
      @close="settingsOpen = false"
      @apply="applySettings"
      @rollback="rollbackVersion"
      @refresh-versions="loadVersions"
    />
  </section>
</template>

<style scoped>
.scenes-page {
  display: flex;
  flex-direction: column;
}

.page-head {
  align-items: flex-start;
}

.page-head-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
}

.scene-select {
  width: auto;
  min-width: 150px;
  max-width: 230px;
}

.scene-statusbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  margin-bottom: 12px;
  padding: 8px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
  font-size: 12px;
}

.scene-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-radius: 8px;
  margin-bottom: 12px;
  border: 1px solid #fedf89;
  background: #fffcf5;
  font-size: 12px;
}

.readonly-banner {
  border-color: var(--border);
  background: #f9fafb;
  color: var(--muted);
}

.scene-error {
  border-color: #fecdca;
}

.scene-error-actions {
  display: flex;
  gap: 6px;
}

.publish-errors {
  display: block;
}

.publish-errors ul {
  margin: 4px 0 6px;
  padding-left: 18px;
}

.publish-errors li {
  margin: 2px 0;
}

.scene-empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  align-items: flex-start;
}

.scene-empty h2 {
  margin-bottom: 0;
}

.scene-shell {
  display: grid;
  grid-template-columns: 210px minmax(0, 1fr) 280px;
  gap: 14px;
  align-items: start;
}

.scene-center {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.scene-toolbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
}

.scene-toolbar-group {
  display: flex;
  align-items: center;
  gap: 6px;
}

.zoom-label {
  min-width: 42px;
  text-align: center;
  font-size: 12px;
}

.toolbar-hint {
  font-size: 11px;
  margin-left: auto;
}

.scene-unplaced {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 7px 10px;
  border: 1px dashed #fedf89;
  border-radius: 8px;
  background: #fffcf5;
  font-size: 12px;
}

.scene-foot {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 11px;
  padding: 0 2px;
}

.scene-guide {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid #b2ddff;
  border-radius: 8px;
  background: #eff8ff;
  font-size: 12px;
  color: #175cd3;
}

.scene-guide > div {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: baseline;
}

.scene-guide strong {
  font-size: 13px;
}

.scene-inspector-col {
  min-width: 0;
  position: sticky;
  top: 12px;
  max-height: calc(100vh - 24px);
  overflow: auto;
}

@media (max-width: 1120px) {
  .scene-shell {
    grid-template-columns: 200px minmax(0, 1fr);
  }

  .scene-guide {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid #b2ddff;
  border-radius: 8px;
  background: #eff8ff;
  font-size: 12px;
  color: #175cd3;
}

.scene-guide > div {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: baseline;
}

.scene-guide strong {
  font-size: 13px;
}

.scene-inspector-col {
    grid-column: 1 / -1;
  }
}

@media (max-width: 760px) {
  .scene-shell {
    grid-template-columns: minmax(0, 1fr);
  }

  .scene-guide {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid #b2ddff;
  border-radius: 8px;
  background: #eff8ff;
  font-size: 12px;
  color: #175cd3;
}

.scene-guide > div {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
  align-items: baseline;
}

.scene-guide strong {
  font-size: 13px;
}

.scene-inspector-col {
    grid-column: auto;
  }
}
</style>
