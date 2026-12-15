<script setup lang="ts">
import type { LayoutNode } from '~~/shared/layout'
import {
  KIND_MARKS,
  deviceKind,
  deviceStatusMeta,
  isActionTarget,
  isTerminal,
  kindLabel,
  type SceneDevice,
} from './scene-types'

const props = defineProps<{
  node: LayoutNode
  device?: SceneDevice | null
  x: number
  y: number
  selected?: boolean
  connectTarget?: boolean
  readonly?: boolean
  edgeCount?: number
  onlyCheckIn?: boolean
  /** SSE 运行流触发的短暂脉冲（600–900ms） */
  pulse?: boolean
  /** 失败运行用红色脉冲，其余用强调色 */
  pulseState?: 'ok' | 'failed' | ''
}>()

const emit = defineEmits<{
  (e: 'select'): void
  (e: 'node-pointerdown', event: PointerEvent): void
  (e: 'port-pointerdown', event: PointerEvent): void
  (e: 'open'): void
}>()

const kind = computed(() => deviceKind(props.device ?? { kind: props.node.kind as SceneDevice['kind'] }))
const displayName = computed(() => props.node.label || props.device?.name || `设备 #${props.node.deviceId ?? '—'}`)
const statusMeta = computed(() => deviceStatusMeta(props.device))
const canOutput = computed(() => isTerminal(props.device ?? { kind: kind.value }))
const canInput = computed(() => isActionTarget(props.device ?? { kind: kind.value }))

function onNodePointerDown(event: PointerEvent) {
  emit('node-pointerdown', event)
}

function onPortPointerDown(event: PointerEvent) {
  if (props.readonly) return
  emit('port-pointerdown', event)
}
</script>

<template>
  <div
    class="cv-node"
    :class="[
      `cv-kind-${kind}`,
      {
        'is-selected': selected,
        'is-connect-target': connectTarget,
        'is-readonly': readonly,
        'is-missing': !device,
        'is-offline': !statusMeta.online && device?.status === 'active',
        'is-pulse': pulse,
        'is-pulse-failed': pulse && pulseState === 'failed',
      },
    ]"
    :style="{ left: `${x}px`, top: `${y}px`, width: `${node.w}px`, height: `${node.h}px` }"
    role="button"
    :tabindex="readonly ? -1 : 0"
    :aria-label="`${displayName}，${kindLabel(kind)}，${statusMeta.label}${edgeCount ? `，${edgeCount} 条联动` : ''}`"
    data-node="1"
    :data-node-device="device?.id ?? node.deviceId ?? undefined"
    @pointerdown.stop="onNodePointerDown"
    @dblclick.stop="emit('open')"
    @keydown.enter.prevent.stop="emit('select')"
    @keydown.space.prevent.stop="emit('select')"
  >
    <div class="cv-node-head">
      <span class="cv-kind-mark">{{ KIND_MARKS[kind] ?? '设' }}</span>
      <span class="cv-name" :title="displayName">{{ displayName }}</span>
      <span v-if="edgeCount" class="cv-edge-count" :title="`关联 ${edgeCount} 条连线`">{{ edgeCount }}</span>
    </div>
    <div class="cv-node-meta">
      <span class="cv-kind-label">{{ kindLabel(kind) }}</span>
      <span class="cv-dot" :class="{ 'is-online': statusMeta.online }" />
      <span class="cv-state" :class="`cv-state-${statusMeta.class.replace('badge-', '')}`">{{ statusMeta.label }}</span>
      <span v-if="onlyCheckIn" class="cv-only-checkin">仅打卡</span>
    </div>

    <button
      v-if="canOutput && device"
      class="cv-port cv-port-out"
      type="button"
      :tabindex="readonly ? -1 : 0"
      :data-output-node="device.id"
      data-label="拖出联动"
      :aria-label="`从「${displayName}」拖出联动`"
      @pointerdown.stop.prevent="onPortPointerDown"
    />
    <button
      v-if="canInput && device"
      class="cv-port cv-port-in"
      type="button"
      :tabindex="readonly ? -1 : 0"
      :data-input-node="device.id"
      data-label="接入联动"
      :aria-label="`「${displayName}」的联动输入端口`"
      @pointerdown.stop.prevent="onPortPointerDown"
    />
  </div>
</template>

<style scoped>
.cv-node {
  position: absolute;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 3px;
  padding: 8px 10px;
  background: #fff;
  border: 1px solid var(--border);
  border-left: 4px solid #98a2b3;
  border-radius: 10px;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.06);
  cursor: grab;
  user-select: none;
  touch-action: none;
  transition: box-shadow 0.15s ease, border-color 0.15s ease;
  outline: none;
  overflow: visible;
}

.cv-node:hover {
  border-color: #98a2b3;
  box-shadow: 0 4px 12px rgba(16, 24, 40, 0.1);
}

.cv-node:focus-visible {
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.25);
}

.cv-node.is-selected {
  border-color: var(--accent);
  border-left-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.2), 0 6px 16px rgba(16, 24, 40, 0.12);
}

.cv-node.is-connect-target {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.25);
}

.cv-node.is-readonly {
  cursor: default;
}

.cv-node.is-missing {
  border-style: dashed;
  border-left-color: var(--danger);
  background: #fffbfa;
}

.cv-node.is-offline .cv-name {
  color: var(--muted);
}

.cv-kind-terminal { border-left-color: #2563eb; }
.cv-kind-door { border-left-color: #b54708; }
.cv-kind-lamp { border-left-color: #ca8a04; }
.cv-kind-speaker { border-left-color: #6941c6; }
.cv-kind-display { border-left-color: #0e9384; }
.cv-kind-sensor { border-left-color: #667085; }
.cv-kind-gateway { border-left-color: #344054; }

.cv-node-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cv-kind-mark {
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

.cv-name {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.cv-edge-count {
  flex: 0 0 auto;
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: #eff4ff;
  color: var(--accent);
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  text-align: center;
}

.cv-node-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--muted);
  min-width: 0;
  white-space: nowrap;
}

.cv-kind-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.cv-dot {
  width: 6px;
  height: 6px;
  flex: 0 0 6px;
  border-radius: 50%;
  background: #d0d5dd;
}

.cv-dot.is-online {
  background: #12b76a;
}

.cv-state-ok { color: var(--ok); }
.cv-state-muted { color: var(--muted); }
.cv-state-danger { color: var(--danger); }

.cv-only-checkin {
  margin-left: auto;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--warn-bg);
  color: var(--warn);
  font-size: 10px;
  line-height: 16px;
}

/* SSE 实时反馈：节点脉冲 750ms（设计 §8.7） */
@keyframes cv-node-pulse {
  0% {
    box-shadow: 0 0 0 0 rgba(37, 99, 235, 0.45), 0 6px 16px rgba(16, 24, 40, 0.12);
  }
  60% {
    box-shadow: 0 0 0 8px rgba(37, 99, 235, 0), 0 6px 16px rgba(16, 24, 40, 0.12);
  }
  100% {
    box-shadow: 0 0 0 0 rgba(37, 99, 235, 0), 0 1px 2px rgba(16, 24, 40, 0.06);
  }
}

@keyframes cv-node-pulse-failed {
  0% {
    box-shadow: 0 0 0 0 rgba(180, 35, 24, 0.5), 0 6px 16px rgba(16, 24, 40, 0.12);
    border-color: var(--danger);
  }
  60% {
    box-shadow: 0 0 0 8px rgba(180, 35, 24, 0), 0 6px 16px rgba(16, 24, 40, 0.12);
    border-color: var(--danger);
  }
  100% {
    box-shadow: 0 0 0 0 rgba(180, 35, 24, 0), 0 1px 2px rgba(16, 24, 40, 0.06);
    border-color: var(--border);
  }
}

.cv-node.is-pulse {
  animation: cv-node-pulse 0.75s ease-out;
}

.cv-node.is-pulse-failed {
  animation-name: cv-node-pulse-failed;
  border-color: var(--danger);
}

@media (prefers-reduced-motion: reduce) {
  .cv-node.is-pulse,
  .cv-node.is-pulse-failed {
    animation: none;
    box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.35);
  }

  .cv-node.is-pulse-failed {
    box-shadow: 0 0 0 3px rgba(180, 35, 24, 0.35);
  }
}

.cv-port {
  position: absolute;
  top: 50%;
  width: 14px;
  height: 14px;
  margin-top: -7px;
  padding: 0;
  border: 2px solid #98a2b3;
  border-radius: 50%;
  background: #fff;
  cursor: crosshair;
  z-index: 2;
}

.cv-node:hover .cv-port {
  width: 16px;
  height: 16px;
  margin-top: -8px;
}

.cv-port::after {
  content: attr(data-label);
  position: absolute;
  top: -22px;
  padding: 2px 6px;
  border-radius: 4px;
  background: #101828;
  color: #fff;
  font-size: 10px;
  line-height: 1.4;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity 120ms ease;
}

.cv-port-out::after {
  left: 50%;
  transform: translateX(-50%);
}

.cv-port-in::after {
  right: 50%;
  transform: translateX(50%);
}

.cv-node:hover .cv-port::after,
.cv-port:focus-visible::after {
  opacity: 1;
}

.cv-port:hover,
.cv-port:focus-visible {
  border-color: var(--accent);
  background: #eff4ff;
  outline: none;
  transform: scale(1.15);
}

.cv-port-out {
  right: -8px;
}

.cv-port-in {
  left: -8px;
}

.cv-node.is-readonly .cv-port {
  cursor: default;
  opacity: 0.5;
}
</style>
