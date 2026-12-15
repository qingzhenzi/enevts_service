<script setup lang="ts">
import { formatDateTime } from '~/utils/format'
import type { SceneLayout, SceneSettingsPayload, SceneVersion } from './scene-types'

const props = defineProps<{
  open: boolean
  layout: SceneLayout | null
  backgroundOpacity?: number
  versions: SceneVersion[]
  versionsLoading?: boolean
  versionsError?: string
  rollingBack?: boolean
  readonly?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'apply', payload: SceneSettingsPayload): void
  (e: 'rollback', version: number): void
  (e: 'refresh-versions'): void
}>()

const formError = ref('')
const name = ref('')
const width = ref(1920)
const height = ref(1080)
const backgroundUrl = ref('')
const opacity = ref(0.4)

watch(
  () => [props.open, props.layout?.id],
  ([open]) => {
    if (!open || !props.layout) return
    name.value = props.layout.name
    width.value = Number(props.layout.width || 1920)
    height.value = Number(props.layout.height || 1080)
    backgroundUrl.value = props.layout.backgroundUrl ?? ''
    opacity.value = Number(props.backgroundOpacity ?? 0.4)
    formError.value = ''
  },
)

function isValidBackgroundUrl(value: string) {
  if (!value) return true
  if (/["'\n\r]/.test(value)) return false
  // 浏览器 <img> 不会执行 javascript:，这里只是多加一道防线
  return !/^javascript:/i.test(value)
}

function apply() {
  formError.value = ''
  const trimmedName = name.value.trim()
  if (!trimmedName) {
    formError.value = '请填写场景名称'
    return
  }
  if (trimmedName.length > 64) {
    formError.value = '场景名称不能超过 64 个字符'
    return
  }
  const nextWidth = Math.round(Number(width.value))
  const nextHeight = Math.round(Number(height.value))
  if (!Number.isFinite(nextWidth) || nextWidth < 320 || nextWidth > 8000) {
    formError.value = '画布宽度需在 320–8000 之间'
    return
  }
  if (!Number.isFinite(nextHeight) || nextHeight < 320 || nextHeight > 8000) {
    formError.value = '画布高度需在 320–8000 之间'
    return
  }
  const url = backgroundUrl.value.trim()
  if (!isValidBackgroundUrl(url)) {
    formError.value = '背景图地址不能包含引号或换行'
    return
  }
  const nextOpacity = Number(opacity.value)
  if (!Number.isFinite(nextOpacity) || nextOpacity < 0 || nextOpacity > 1) {
    formError.value = '背景图透明度需在 0–1 之间'
    return
  }

  emit('apply', {
    name: trimmedName,
    width: nextWidth,
    height: nextHeight,
    backgroundUrl: url || null,
    backgroundOpacity: nextOpacity,
  })
}

function rollback(version: number) {
  if (props.readonly || props.rollingBack) return
  emit('rollback', version)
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
      <div class="modal settings-dialog" role="dialog" aria-modal="true" aria-labelledby="scene-settings-title">
        <header class="modal-head">
          <div>
            <h2 id="scene-settings-title">画布设置</h2>
            <p class="muted settings-subtitle">
              场景：{{ layout?.name || '—' }} · v{{ layout?.version ?? '—' }}
            </p>
          </div>
          <button class="btn btn-sm" type="button" @click="emit('close')">关闭</button>
        </header>

        <form class="settings-form" @submit.prevent="apply">
          <label class="field">
            <span>场景名称 *（≤64 字）</span>
            <input v-model="name" class="input" maxlength="64" :disabled="readonly" />
          </label>
          <div class="settings-grid">
            <label class="field">
              <span>画布宽度（320–8000）</span>
              <input v-model.number="width" class="input" type="number" min="320" max="8000" :disabled="readonly" />
            </label>
            <label class="field">
              <span>画布高度（320–8000）</span>
              <input v-model.number="height" class="input" type="number" min="320" max="8000" :disabled="readonly" />
            </label>
          </div>
          <label class="field">
            <span>背景图 URL（可选：平面图/示意图，站内路径或完整地址）</span>
            <input
              v-model="backgroundUrl"
              class="input"
              maxlength="2048"
              placeholder="/floor-plan-3f.png"
              :disabled="readonly"
            />
          </label>
          <label class="field">
            <span>背景图透明度（{{Number(opacity).toFixed(2) }}）</span>
            <input
              v-model.number="opacity"
              class="input"
              type="range"
              min="0"
              max="1"
              step="0.05"
              :disabled="readonly"
            />
          </label>

          <p class="muted settings-note">
            网格固定 8px 吸附（按住 Alt 临时关闭）。节点位置与视口在移动后 800ms 自动保存，
            点击「发布」才会生成可回滚的版本快照。
          </p>
          <p v-if="formError" class="error">{{ formError }}</p>

          <div class="settings-actions">
            <button class="btn" type="button" @click="emit('close')">取消</button>
            <button class="btn btn-primary" type="submit" :disabled="readonly">
              应用设置
            </button>
          </div>
        </form>

        <section class="versions">
          <div class="versions-head">
            <h3>历史版本</h3>
            <button class="btn btn-sm" type="button" :disabled="versionsLoading" @click="emit('refresh-versions')">
              {{ versionsLoading ? '加载中…' : '刷新' }}
            </button>
          </div>
          <p v-if="versionsError" class="error">{{ versionsError }}</p>
          <p v-else-if="!versionsLoading && !versions.length" class="muted versions-empty">
            还没有发布快照。发布成功后，这里可以回滚到任意历史版本。
          </p>
          <ul v-else class="versions-list">
            <li v-for="item in versions" :key="item.version" class="versions-item">
              <div>
                <strong>v{{ item.version }}</strong>
                <span class="muted versions-time">{{ formatDateTime(item.publishedAt) }}</span>
              </div>
              <button
                class="btn btn-sm"
                type="button"
                :disabled="readonly || rollingBack"
                @click="rollback(item.version)"
              >
                回滚到此版本
              </button>
            </li>
          </ul>
        </section>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.settings-dialog {
  width: min(680px, 100%);
  padding: 16px;
}

.settings-dialog .modal-head {
  margin-bottom: 10px;
  gap: 10px;
}

.settings-subtitle {
  font-size: 12px;
  margin-top: 2px;
}

.settings-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.settings-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
  gap: 10px;
}

.settings-note {
  font-size: 11.5px;
  line-height: 1.5;
}

.settings-dialog .error {
  margin-top: 0;
}

.settings-actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
}

.versions {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}

.versions-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.versions-head h3 {
  font-size: 13px;
  margin: 0;
}

.versions-empty {
  font-size: 12px;
}

.versions-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.versions-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 8px;
  font-size: 12px;
}

.versions-time {
  margin-left: 6px;
  font-size: 11px;
}

@media (max-width: 640px) {
  .modal-backdrop {
    padding: 12px;
  }

  .settings-dialog {
    padding: 14px;
    max-height: calc(100vh - 24px);
  }
}
</style>
