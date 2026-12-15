<script setup lang="ts">
import {
  KIND_MARKS,
  KIND_ORDER,
  KIND_SHORT_LABELS,
  deviceKind,
  deviceStatusMeta,
  kindLabel,
  type SceneDevice,
} from './scene-types'

const props = defineProps<{
  devices: SceneDevice[]
  placedIds: number[]
  linkedIds: number[]
  showAll: boolean
  readonly?: boolean
  loading?: boolean
}>()

const emit = defineEmits<{
  (e: 'update:showAll', value: boolean): void
  (e: 'add', deviceId: number): void
}>()

const search = ref('')
let draggedRecently = false

const placedSet = computed(() => new Set(props.placedIds.map(Number)))
const linkedSet = computed(() => new Set(props.linkedIds.map(Number)))

const visibleDevices = computed(() => {
  const keyword = search.value.trim().toLowerCase()
  return props.devices.filter((device) => {
    if (!props.showAll && !linkedSet.value.has(device.id)) return false
    if (!keyword) return true
    return device.name.toLowerCase().includes(keyword)
      || String(device.publicId ?? '').toLowerCase().includes(keyword)
  })
})

const groups = computed(() => {
  return KIND_ORDER.map((kind) => {
    const items = visibleDevices.value.filter(device => deviceKind(device) === kind)
    return { kind, items, label: KIND_SHORT_LABELS[kind] ?? kindLabel(kind) }
  }).filter(group => group.items.length > 0)
})

const linkedCount = computed(() => props.devices.filter(device => linkedSet.value.has(device.id)).length)

function isPlaced(deviceId: number) {
  return placedSet.value.has(deviceId)
}

function isOnlyCheckIn(device: SceneDevice) {
  return deviceKind(device) === 'terminal' && !linkedSet.value.has(device.id)
}

function onToggleShowAll(event: Event) {
  emit('update:showAll', (event.target as HTMLInputElement).checked)
}

function onDragStart(event: DragEvent, device: SceneDevice) {
  if (props.readonly || isPlaced(device.id)) {
    event.preventDefault()
    return
  }
  draggedRecently = true
  window.setTimeout(() => { draggedRecently = false }, 350)
  event.dataTransfer?.setData('text/plain', String(device.id))
  event.dataTransfer?.setData('application/x-envets-device', String(device.id))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copy'
}

function addDevice(device: SceneDevice) {
  if (props.readonly || isPlaced(device.id) || draggedRecently) return
  emit('add', device.id)
}
</script>

<template>
  <aside class="card scene-palette">
    <div class="palette-head">
      <h2>设备库</h2>
      <span class="muted">{{ visibleDevices.length }} 台</span>
    </div>

    <label class="checkbox palette-toggle">
      <input type="checkbox" :checked="showAll" @change="onToggleShowAll" />
      <span>显示全部设备</span>
    </label>
    <p class="palette-hint muted">
      {{ showAll
        ? `含未参与联动的设备；当前有 ${linkedCount} 台参与联动`
        : '仅显示参与联动的设备（有规则引用的终端 + 被控设备）' }}
    </p>

    <input v-model="search" class="input palette-search" placeholder="搜索设备名 / publicId" />

    <p v-if="loading" class="muted palette-loading">加载设备中…</p>

    <div v-else-if="!devices.length" class="palette-empty muted">
      还没有设备。请先在「设备」页创建设备，并为终端配置 kind / capabilities。
    </div>

    <div v-else-if="!visibleDevices.length" class="palette-empty muted">
      <template v-if="search.trim()">
        没有匹配的设备。
      </template>
      <template v-else-if="!showAll">
        当前没有参与联动的设备。勾选「显示全部设备」，把终端和被控设备拖入画布并连线，即可创建第一条联动。
      </template>
      <template v-else>
        没有可显示的设备。
      </template>
    </div>

    <div v-else class="palette-groups">
      <section v-for="group in groups" :key="group.kind" class="palette-group">
        <header class="palette-group-head">
          <span class="palette-group-mark" :class="`mark-${group.kind}`">{{ KIND_MARKS[group.kind] }}</span>
          <strong>{{ group.label }}</strong>
          <span class="muted">{{ group.items.length }}</span>
        </header>

        <div
          v-for="device in group.items"
          :key="device.id"
          class="palette-item"
          :class="{ 'is-placed': isPlaced(device.id), 'is-readonly': readonly }"
          :draggable="!readonly && !isPlaced(device.id)"
          role="button"
          :tabindex="readonly ? -1 : 0"
          :aria-label="`${device.name}，${kindLabel(deviceKind(device))}${isPlaced(device.id) ? '，已放置' : '，拖入画布'}`"
          @dragstart="onDragStart($event, device)"
          @click="addDevice(device)"
          @keydown.enter.prevent="addDevice(device)"
        >
          <span class="palette-mark" :class="`mark-${deviceKind(device)}`">{{ KIND_MARKS[deviceKind(device)] }}</span>
          <span class="palette-info">
            <span class="palette-name" :title="device.name">{{ device.name }}</span>
            <span class="palette-meta">
              <span class="palette-dot" :class="{ 'is-online': deviceStatusMeta(device).online }" />
              {{ deviceStatusMeta(device).label }}
              <template v-if="isOnlyCheckIn(device)"> · 仅打卡</template>
            </span>
          </span>
          <span v-if="isPlaced(device.id)" class="badge badge-muted">已放置</span>
          <span v-else class="palette-drag-hint">{{ readonly ? '只读' : '拖入' }}</span>
        </div>
      </section>
    </div>

    <p class="palette-foot muted">拖入画布或点击添加；同一设备最多一个节点。</p>
  </aside>
</template>

<style scoped>
.scene-palette {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  margin-bottom: 0;
  max-height: clamp(520px, calc(100vh - 260px), 880px);
  overflow-y: auto;
}

.palette-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
}

.palette-head h2 {
  margin: 0;
  font-size: 13px;
}

.palette-toggle {
  grid-column: auto;
  gap: 6px;
  font-size: 12px;
}

.palette-hint {
  font-size: 11px;
  line-height: 1.5;
}

.palette-search {
  padding: 6px 9px;
  font-size: 12px;
}

.palette-groups {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.palette-group {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.palette-group-head {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 1px 2px 3px;
  font-size: 12px;
  color: var(--muted);
  border-bottom: 1px solid #f0f2f5;
}

.palette-group-head strong {
  color: var(--text);
  font-size: 12px;
}

.palette-group-mark,
.palette-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex: 0 0 20px;
  border-radius: 6px;
  background: #f2f4f7;
  color: #475467;
  font-size: 11px;
  font-weight: 600;
}

.mark-terminal { background: #eff4ff; color: #2563eb; }
.mark-door { background: #fff4ed; color: #b54708; }
.mark-lamp { background: #fefbe8; color: #a15c07; }
.mark-speaker { background: #f4f3ff; color: #6941c6; }
.mark-display { background: #f0fdf9; color: #0e9384; }
.mark-sensor { background: #f2f4f7; color: #475467; }
.mark-gateway { background: #f2f4f7; color: #344054; }

.palette-item {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border: 1px solid transparent;
  border-radius: 8px;
  cursor: grab;
  background: #fff;
  outline: none;
  user-select: none;
}

.palette-item:hover,
.palette-item:focus-visible {
  border-color: var(--border);
  background: #f9fafb;
}

.palette-item.is-placed {
  cursor: default;
  opacity: 0.72;
}

.palette-item.is-readonly {
  cursor: default;
}

.palette-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.palette-name {
  font-size: 12px;
  font-weight: 550;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  color: var(--muted);
}

.palette-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: #d0d5dd;
}

.palette-dot.is-online {
  background: #12b76a;
}

.palette-drag-hint {
  flex: 0 0 auto;
  font-size: 10.5px;
  color: var(--muted);
}

.palette-empty {
  padding: 10px 4px;
  font-size: 12px;
  line-height: 1.7;
}

.palette-loading {
  padding: 8px;
  font-size: 12px;
}

.palette-foot {
  margin-top: auto;
  padding-top: 4px;
  border-top: 1px solid #f0f2f5;
  font-size: 11px;
}
</style>
