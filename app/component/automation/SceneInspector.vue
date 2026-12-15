<script setup lang="ts">
import {
  KIND_LABELS,
  KIND_MARKS,
  actionParamsSummary,
  actionShortLabel,
  actionsForDevice,
  capabilitiesOf,
  deviceKind,
  deviceStatusMeta,
  kindLabel,
  ruleActionDeviceIds,
  ruleTriggerDeviceId,
  triggerLabel,
  type SceneEdgeDetail,
  type SceneNodeDetail,
  type SceneRule,
} from './scene-types'

const props = defineProps<{
  mode: 'none' | 'node' | 'edge'
  nodeView?: SceneNodeDetail | null
  edgeView?: SceneEdgeDetail | null
  readonly?: boolean
  busyRuleId?: number | null
  pairBusy?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'remove-node', deviceId: number): void
  (e: 'toggle-rule', rule: SceneRule): void
  (e: 'delete-rule', rule: SceneRule): void
  (e: 'toggle-edge'): void
  (e: 'delete-edge'): void
  (e: 'open-rules', deviceId: number): void
}>()

function deviceName(device: { name?: string | null } | null | undefined, fallback: string) {
  return device?.name || fallback
}

function ruleTriggerSummary(rule: SceneRule) {
  const terminal = rule.triggerDevice?.name
    || (ruleTriggerDeviceId(rule) ? `#${ruleTriggerDeviceId(rule)}` : '任意终端')
  return `${triggerLabel(rule.trigger?.type)} · ${terminal}`
}

function ruleCooldown(rule: SceneRule) {
  const seconds = Math.round(Number(rule.cooldownMs ?? 0) / 1000)
  return seconds > 0 ? `${seconds} 秒` : '无'
}

function ruleActionsSummary(rule: SceneRule) {
  return (rule.actions ?? [])
    .map(action => `${actionShortLabel(action.type)}${action.deviceName ? ` → ${action.deviceName}` : ''}`)
    .join('；') || '—'
}

function edgeActions(rule: SceneRule) {
  const deviceId = props.edgeView?.target?.id
  if (!deviceId) return []
  return actionsForDevice(rule, deviceId)
}

function otherActionCount(rule: SceneRule) {
  const relevant = new Set(edgeActions(rule).map(action => action.deviceId))
  return ruleActionDeviceIds(rule).filter(id => !relevant.has(id)).length
}

function capabilityLabel(capability: string) {
  const labels: Record<string, string> = {
    'face.verify': '1:1 核验',
    'face.identify': '1:N 识别',
    'relay.pulse': '继电器',
    'door.unlock': '开锁',
    'door.hold': '常开',
    'door.state': '门磁/门态',
    'lamp.on': '开灯',
    'lamp.off': '关灯',
    'lamp.toggle': '切换',
    'lamp.set': '调光',
    'speaker.tts': 'TTS 播报',
    'speaker.play': '播放音效',
    'display.show': '显示模板',
    'sensor.door': '门磁',
    'sensor.motion': '人体感应',
    'gateway.bridge': '协议桥',
  }
  return labels[capability] ?? capability
}
</script>

<template>
  <aside class="card scene-inspector">
    <header class="inspector-head">
      <h2>检查器</h2>
      <button v-if="mode !== 'none'" class="btn btn-sm" type="button" @click="emit('close')">关闭</button>
    </header>

    <div v-if="mode === 'none'" class="inspector-empty">
      <p class="muted">在画布上点击设备节点或连线，查看设备信息、关联规则与动作参数。</p>
      <ul class="inspector-tips muted">
        <li>拖动节点调整位置，8px 吸附（按住 Alt 临时关闭）</li>
        <li>从终端右侧端口拖到被控设备左侧端口，松手选择动作</li>
        <li>删除连线 = 停用/软删对应规则，需要确认</li>
      </ul>
    </div>

    <div v-else-if="mode === 'node' && nodeView" class="inspector-body">
      <div class="inspector-title">
        <span class="inspector-mark" :class="`mark-${deviceKind(nodeView.device)}`">
          {{ KIND_MARKS[deviceKind(nodeView.device)] }}
        </span>
        <div class="inspector-title-text">
          <strong>{{ deviceName(nodeView.device, nodeView.node.label || `#${nodeView.node.deviceId}`) }}</strong>
          <span class="muted">{{ kindLabel(deviceKind(nodeView.device)) }}</span>
        </div>
      </div>

      <div v-if="!nodeView.device" class="error" style="margin-top: 0;">
        设备已删除；节点只是残留的放置记录，可以移除。
      </div>

      <div v-if="nodeView.device" class="inspector-badges">
        <span class="badge" :class="deviceStatusMeta(nodeView.device).class">
          {{ deviceStatusMeta(nodeView.device).label }}
        </span>
        <span class="badge badge-muted">{{ KIND_LABELS[deviceKind(nodeView.device)] ?? kindLabel(deviceKind(nodeView.device)) }}</span>
        <span class="badge badge-muted">联动 {{ nodeView.edgeCount }} 条</span>
      </div>

      <div v-if="nodeView.device" class="inspector-meta">
        <div class="inspector-meta-row">
          <span>publicId</span>
          <span class="mono">{{ nodeView.device.publicId }}</span>
        </div>
        <div class="inspector-meta-row">
          <span>位置</span>
          <span>{{ nodeView.device.location || '—' }}</span>
        </div>
        <div v-if="nodeView.device.transport" class="inspector-meta-row">
          <span>通道</span>
          <span>{{ nodeView.device.transport }}</span>
        </div>
        <div class="inspector-meta-row">
          <span>画布坐标</span>
          <span class="mono">{{ Math.round(nodeView.node.x) }}, {{ Math.round(nodeView.node.y) }}</span>
        </div>
        <div v-if="capabilitiesOf(nodeView.device).length" class="inspector-caps">
          <span
            v-for="capability in capabilitiesOf(nodeView.device)"
            :key="capability"
            class="badge badge-muted"
          >
            {{ capabilityLabel(capability) }}
          </span>
        </div>
      </div>

      <h3 class="inspector-subtitle">相关规则（{{ nodeView.rules.length }}）</h3>
      <p v-if="!nodeView.rules.length" class="muted inspector-note">
        {{ deviceKind(nodeView.device) === 'terminal'
          ? '该终端还没有联动规则，默认按“仅打卡”处理：核验通过只回结果，不驱动任何设备。'
          : '该设备还没有被任何规则引用。' }}
      </p>
      <ul v-else class="rule-list">
        <li v-for="rule in nodeView.rules" :key="rule.id" class="rule-item">
          <div class="rule-item-head">
            <strong :title="rule.name">{{ rule.name }}</strong>
            <span class="badge" :class="rule.enabled ? 'badge-ok' : 'badge-muted'">
              {{ rule.enabled ? '已启用' : '已停用' }}
            </span>
          </div>
          <div class="rule-item-meta muted">
            {{ ruleTriggerSummary(rule) }} · 冷却 {{ ruleCooldown(rule) }}
          </div>
          <div class="rule-item-actions muted">{{ ruleActionsSummary(rule) }}</div>
          <div class="rule-item-buttons">
            <button
              class="btn btn-sm"
              type="button"
              :disabled="readonly || busyRuleId === rule.id"
              @click="emit('toggle-rule', rule)"
            >
              {{ busyRuleId === rule.id ? '处理中…' : (rule.enabled ? '停用' : '启用') }}
            </button>
            <button class="btn btn-sm" type="button" @click="emit('open-rules', nodeView.device?.id ?? Number(nodeView.node.deviceId))">
              编辑规则
            </button>
          </div>
        </li>
      </ul>

      <div class="inspector-footer">
        <button
          class="btn btn-sm"
          type="button"
          @click="emit('open-rules', nodeView.device?.id ?? Number(nodeView.node.deviceId))"
        >
          查看全部相关规则
        </button>
        <button
          class="btn btn-sm btn-danger"
          type="button"
          :disabled="readonly"
          @click="emit('remove-node', nodeView.device?.id ?? Number(nodeView.node.deviceId))"
        >
          移除放置
        </button>
      </div>
      <p class="muted inspector-note">移除放置只影响画布布局，不会删除设备和规则；双击节点可打开设备详情。</p>
    </div>

    <div v-else-if="mode === 'edge' && edgeView" class="inspector-body">
      <div class="inspector-title">
        <span class="inspector-mark mark-terminal">{{ KIND_MARKS.terminal }}</span>
        <div class="inspector-title-text">
          <strong>{{ deviceName(edgeView.source, `#${edgeView.rules[0]?.trigger?.params?.terminalDeviceId ?? '—'}`) }}</strong>
          <span class="muted">→ {{ deviceName(edgeView.target, '被控设备') }}</span>
        </div>
      </div>

      <div class="inspector-badges">
        <span class="badge badge-ok">启用中</span>
        <span class="badge badge-muted">合并 {{ edgeView.rules.length }} 条规则</span>
        <span v-if="edgeView.target" class="badge" :class="deviceStatusMeta(edgeView.target).class">
          目标{{ deviceStatusMeta(edgeView.target).label }}
        </span>
      </div>

      <p class="muted inspector-note">
        连线由规则推导，不单独保存；同一对设备的多条规则合并显示为一条线并带角标。
      </p>

      <div v-for="rule in edgeView.rules" :key="rule.id" class="edge-rule">
        <div class="rule-item-head">
          <strong :title="rule.name">{{ rule.name }}</strong>
          <span class="badge" :class="rule.enabled ? 'badge-ok' : 'badge-muted'">
            {{ rule.enabled ? '已启用' : '已停用' }}
          </span>
        </div>
        <div class="rule-item-meta muted">
          #{{ rule.id }} · v{{ rule.version }} · {{ triggerLabel(rule.trigger?.type) }} · 冷却 {{ ruleCooldown(rule) }}
          <template v-if="rule.conditions?.length"> · {{ rule.conditions.length }} 个条件</template>
        </div>

        <div class="action-params">
          <div v-for="(action, index) in edgeActions(rule)" :key="index" class="action-param">
            <span class="badge badge-muted">{{ actionShortLabel(action.type) }}</span>
            <span>{{ actionParamsSummary(action.type, action.params) }}</span>
          </div>
          <div v-if="otherActionCount(rule)" class="muted action-param-note">
            该规则另有 {{ otherActionCount(rule) }} 个目标设备上的动作（本连线只展示当前目标）。
          </div>
        </div>

        <div class="rule-item-buttons">
          <button
            class="btn btn-sm"
            type="button"
            :disabled="readonly || busyRuleId === rule.id || pairBusy"
            @click="emit('toggle-rule', rule)"
          >
            {{ busyRuleId === rule.id ? '处理中…' : (rule.enabled ? '停用' : '启用') }}
          </button>
          <button
            class="btn btn-sm btn-danger"
            type="button"
            :disabled="readonly || busyRuleId === rule.id || pairBusy"
            @click="emit('delete-rule', rule)"
          >
            删除规则
          </button>
          <button class="btn btn-sm" type="button" @click="emit('open-rules', edgeView.source?.id ?? 0)">
            编辑规则
          </button>
        </div>
      </div>

      <div class="inspector-footer">
        <button
          class="btn btn-sm"
          type="button"
          :disabled="readonly || pairBusy"
          @click="emit('toggle-edge')"
        >
          停用整条连线
        </button>
        <button
          class="btn btn-sm btn-danger"
          type="button"
          :disabled="readonly || pairBusy"
          @click="emit('delete-edge')"
        >
          删除连线
        </button>
      </div>
      <p class="muted inspector-note">
        停用/删除会写入底层联动规则（删除为软删，历史运行记录保留），画布不另存连线。
      </p>
    </div>
  </aside>
</template>

<style scoped>
.scene-inspector {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  margin-bottom: 0;
  max-height: clamp(520px, calc(100vh - 260px), 880px);
  overflow-y: auto;
}

.inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.inspector-head h2 {
  margin: 0;
  font-size: 13px;
}

.inspector-empty {
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
}

.inspector-tips {
  margin: 0;
  padding-left: 16px;
  display: flex;
  flex-direction: column;
  gap: 3px;
  line-height: 1.5;
}

.inspector-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.inspector-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.inspector-mark {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  flex: 0 0 24px;
  border-radius: 6px;
  background: #f2f4f7;
  color: #475467;
  font-size: 12px;
  font-weight: 600;
}

.mark-terminal { background: #eff4ff; color: #2563eb; }
.mark-door { background: #fff4ed; color: #b54708; }
.mark-lamp { background: #fefbe8; color: #a15c07; }
.mark-speaker { background: #f4f3ff; color: #6941c6; }
.mark-display { background: #f0fdf9; color: #0e9384; }
.mark-sensor { background: #f2f4f7; color: #475467; }
.mark-gateway { background: #f2f4f7; color: #344054; }

.inspector-title-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.inspector-title-text strong {
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.inspector-title-text span {
  font-size: 11px;
}

.inspector-badges {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.inspector-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #f9fafb;
  font-size: 11.5px;
}

.inspector-meta-row {
  display: flex;
  justify-content: space-between;
  gap: 10px;
  color: var(--muted);
}

.inspector-meta-row span:last-child {
  color: var(--text);
  text-align: right;
  word-break: break-all;
}

.inspector-caps {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  padding-top: 1px;
}

.inspector-subtitle {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  margin: 2px 0 0;
}

.inspector-note {
  font-size: 11px;
  line-height: 1.5;
}

.rule-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.rule-item,
.edge-rule {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 7px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: #fff;
}

.rule-item-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.rule-item-head strong {
  font-size: 12px;
  line-height: 1.4;
  word-break: break-all;
}

.rule-item-meta {
  font-size: 10.5px;
  line-height: 1.5;
}

.rule-item-actions {
  font-size: 11px;
  line-height: 1.5;
}

.rule-item-buttons {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.action-params {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 5px 7px;
  border-radius: 7px;
  background: #f9fafb;
  font-size: 11px;
}

.action-param {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.action-param-note {
  font-size: 10.5px;
}

.inspector-footer {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  padding-top: 2px;
  border-top: 1px solid #f0f2f5;
}
</style>
