<script setup lang="ts">
import type { AutomationActionType } from '~~/shared/automation'
import {
  ACTION_LABELS,
  actionShortLabel,
  actionTypesForDevice,
  deviceKind,
  kindLabel,
  type SceneConnectionPayload,
  type SceneDevice,
} from './scene-types'

const props = defineProps<{
  open: boolean
  source: SceneDevice | null
  target: SceneDevice | null
  busy?: boolean
  error?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'submit', payload: SceneConnectionPayload): void
}>()

const formError = ref('')
const name = ref('')
const type = ref<AutomationActionType>('door.unlock')
const cooldownSec = ref(3)
const durationMs = ref(3000)
const text = ref('欢迎')
const volume = ref(50)
const lampOn = ref(true)
const brightness = ref(80)
const soundId = ref('welcome')
const templateId = ref('welcome')
const displayText = ref('')

const allowedActions = computed(() => actionTypesForDevice(props.target))
const targetKind = computed(() => deviceKind(props.target))
const targetName = computed(() => props.target?.name ?? '目标设备')
const sourceName = computed(() => props.source?.name ?? '触发终端')

function defaultName() {
  const action = actionShortLabel(type.value)
  const raw = `${sourceName.value} → ${targetName.value} ${action}`
  return raw.length > 64 ? raw.slice(0, 64) : raw
}

function resetForm() {
  const first = allowedActions.value[0] ?? 'door.unlock'
  type.value = first
  name.value = `${sourceName.value} → ${targetName.value} ${actionShortLabel(first)}`.slice(0, 64)
  cooldownSec.value = 3
  durationMs.value = 3000
  text.value = '欢迎'
  volume.value = 50
  lampOn.value = true
  brightness.value = 80
  soundId.value = 'welcome'
  templateId.value = 'welcome'
  displayText.value = ''
  formError.value = ''
}

watch(
  () => [props.open, props.target?.id, props.source?.id],
  ([open]) => {
    if (open) resetForm()
  },
)

function onTypeChange() {
  name.value = defaultName()
}

function submit() {
  formError.value = ''
  const trimmedName = name.value.trim()
  if (!trimmedName) {
    formError.value = '请填写规则名称'
    return
  }
  if (trimmedName.length > 64) {
    formError.value = '规则名称不能超过 64 个字符'
    return
  }
  if (!allowedActions.value.includes(type.value)) {
    formError.value = '该设备不支持选中的动作'
    return
  }

  const params: Record<string, unknown> = {}
  if (type.value === 'door.unlock') {
    const duration = Math.round(Number(durationMs.value))
    if (!Number.isFinite(duration) || duration < 300 || duration > 10000) {
      formError.value = '开锁脉冲时长需在 300–10000ms 之间'
      return
    }
    params.durationMs = duration
  }
  if (type.value === 'lamp.set') {
    const level = Math.round(Number(brightness.value))
    if (!Number.isFinite(level) || level < 0 || level > 100) {
      formError.value = '亮度需在 0–100 之间'
      return
    }
    params.on = Boolean(lampOn.value)
    params.brightness = level
  }
  if (type.value === 'speaker.tts') {
    const content = text.value.trim()
    if (!content) {
      formError.value = '播报文本不能为空'
      return
    }
    if (content.length > 200) {
      formError.value = '播报文本不能超过 200 字'
      return
    }
    const level = Math.round(Number(volume.value))
    if (!Number.isFinite(level) || level < 0 || level > 100) {
      formError.value = '音量需在 0–100 之间'
      return
    }
    params.text = content
    params.volume = level
  }
  if (type.value === 'speaker.play') {
    const id = soundId.value.trim()
    if (!id) {
      formError.value = '请填写音效 ID'
      return
    }
    params.soundId = id
  }
  if (type.value === 'display.show') {
    const id = templateId.value.trim()
    if (!id) {
      formError.value = '请填写模板 ID'
      return
    }
    params.templateId = id
    if (displayText.value.trim()) params.text = displayText.value.trim()
  }

  const cooldown = Math.round(Number(cooldownSec.value) * 1000)
  if (!Number.isFinite(cooldown) || cooldown < 0 || cooldown > 3_600_000) {
    formError.value = '冷却时间需在 0–3600 秒之间'
    return
  }

  emit('submit', {
    name: trimmedName,
    type: type.value,
    params,
    cooldownMs: cooldown,
  })
}

function onKeydown(event: KeyboardEvent) {
  if (!props.open) return
  if (event.key === 'Escape') emit('close')
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" @click.self="emit('close')">
      <div class="modal action-dialog" role="dialog" aria-modal="true" aria-labelledby="scene-action-title">
        <header class="modal-head">
          <div>
            <h2 id="scene-action-title">新建联动</h2>
            <p class="muted dialog-subtitle">
              从 <strong>{{ sourceName }}</strong> 到 <strong>{{ targetName }}</strong>
              （{{ kindLabel(targetKind) }}）
            </p>
          </div>
          <button class="btn btn-sm" type="button" @click="emit('close')">关闭</button>
        </header>

        <p class="dialog-note">
          将创建一条单动作规则：触发为「人脸核验通过」（触发终端：{{ sourceName }}），
          冷却后可独立启停、独立审计。画布不单独保存连线。
        </p>

        <p v-if="!allowedActions.length" class="error" style="margin-top: 0;">
          该设备不支持画布联动动作。只有门锁、灯、音响、屏可以作为联动目标。
        </p>

        <form v-else class="dialog-form" @submit.prevent="submit">
          <label class="field">
            <span>规则名称 *（≤64 字）</span>
            <input v-model="name" class="input" maxlength="64" placeholder="例如：3F 门禁 → 门锁开锁" />
          </label>

          <label class="field">
            <span>动作</span>
            <select v-model="type" class="select" @change="onTypeChange">
              <option v-for="option in allowedActions" :key="option" :value="option">
                {{ ACTION_LABELS[option] ?? option }}
              </option>
            </select>
          </label>

          <label v-if="type === 'door.unlock'" class="field">
            <span>开锁脉冲（毫秒，300–10000；服务端必须等门锁 ack）</span>
            <input v-model.number="durationMs" class="input" type="number" min="300" max="10000" step="100" />
          </label>

          <template v-if="type === 'lamp.set'">
            <label class="field">
              <span>亮度（0–100）</span>
              <input v-model.number="brightness" class="input" type="number" min="0" max="100" />
            </label>
            <label class="checkbox">
              <input v-model="lampOn" type="checkbox" />
              <span>点亮</span>
            </label>
          </template>

          <template v-if="type === 'speaker.tts'">
            <label class="field">
              <span>播报文本（≤200 字，默认不播姓名）</span>
              <input v-model="text" class="input" maxlength="200" placeholder="欢迎光临" />
            </label>
            <label class="field">
              <span>音量（0–100）</span>
              <input v-model.number="volume" class="input" type="number" min="0" max="100" />
            </label>
          </template>

          <label v-if="type === 'speaker.play'" class="field">
            <span>音效 ID</span>
            <input v-model="soundId" class="input" placeholder="welcome" />
          </label>

          <template v-if="type === 'display.show'">
            <label class="field">
              <span>模板 ID</span>
              <input v-model="templateId" class="input" placeholder="welcome" />
            </label>
            <label class="field">
              <span>附加文本（可选）</span>
              <input v-model="displayText" class="input" maxlength="200" placeholder="欢迎光临" />
            </label>
          </template>

          <label class="field">
            <span>冷却（秒，0–3600；只影响这条规则）</span>
            <input v-model.number="cooldownSec" class="input" type="number" min="0" max="3600" />
          </label>

          <p v-if="formError" class="error">{{ formError }}</p>
          <p v-if="error" class="error">{{ error }}</p>

          <div class="dialog-actions">
            <button class="btn" type="button" :disabled="busy" @click="emit('close')">取消</button>
            <button class="btn btn-primary" type="submit" :disabled="busy">
              {{ busy ? '创建中…' : '创建联动' }}
            </button>
          </div>
        </form>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.action-dialog {
  width: min(640px, 100%);
  padding: 16px;
}

.action-dialog .modal-head {
  margin-bottom: 10px;
  gap: 10px;
}

.dialog-subtitle {
  font-size: 12px;
  margin-top: 2px;
}

.dialog-note {
  padding: 6px 8px;
  border-radius: 8px;
  background: #f9fafb;
  color: var(--muted);
  font-size: 12px;
  line-height: 1.5;
  margin-bottom: 10px;
}

.dialog-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dialog-form .checkbox {
  grid-column: auto;
}

.dialog-form .error {
  margin-top: 0;
}

.dialog-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  padding-top: 2px;
}

@media (max-width: 640px) {
  .modal-backdrop {
    padding: 12px;
  }

  .action-dialog {
    padding: 14px;
    max-height: calc(100vh - 24px);
  }
}
</style>
