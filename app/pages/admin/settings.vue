<script setup lang="ts">
definePageMeta({ layout: 'admin' })
useHead({ title: '设置 · Enevts Admin' })

const requestFetch = useRequestFetch()

const { data, pending, error, refresh } = await useAsyncData(
  'admin-settings',
  () => requestFetch<any>('/api/admin/settings'),
)

const form = reactive({
  domains: '',
  autoProvision: true,
  heartbeat: 60,
  maxFuture: 300,
  maxAge: 30,
})

const initialized = ref(false)

watch(data, (value) => {
  if (initialized.value || !value?.settings) return
  form.domains = (value.settings.allowedEmailDomains || []).join(', ')
  form.autoProvision = value.settings.autoProvision
  form.heartbeat = value.settings.heartbeatIntervalSecDefault
  form.maxFuture = value.settings.eventMaxFutureSec
  form.maxAge = value.settings.eventMaxAgeDays
  initialized.value = true
}, { immediate: true })

const saving = ref(false)
const saved = ref(false)
const saveError = ref('')

async function save() {
  saving.value = true
  saved.value = false
  saveError.value = ''

  try {
    const domains = form.domains
      .split(',')
      .map(item => item.trim())
      .filter(Boolean)

    await $fetch('/api/admin/settings', {
      method: 'PATCH',
      body: {
        allowedEmailDomains: domains,
        autoProvision: form.autoProvision,
        heartbeatIntervalSecDefault: Number(form.heartbeat),
        eventMaxFutureSec: Number(form.maxFuture),
        eventMaxAgeDays: Number(form.maxAge),
      },
    })

    saved.value = true
    await refresh()
  } catch (err) {
    saveError.value = apiErrorMessage(err, '保存失败')
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>设置</h1>
        <p class="muted">软件层配置，保存后立即生效（多实例最多 10 秒缓存）</p>
      </div>
      <span class="muted">仅管理员可见</span>
    </header>

    <p v-if="error" class="error">加载失败：{{ apiErrorMessage(error) }}</p>
    <p v-else-if="pending" class="muted">加载中…</p>

    <template v-else-if="data">
      <div class="card">
        <h2>登录与注册</h2>
        <p class="muted" style="margin-bottom: 14px;">
          当前 Microsoft tenant：<code class="mono">{{ data.tenant }}</code>；
          超级管理员 {{ data.superAdminCount }} 个{{ data.superAdminFromEnv ? '（SUPER_ADMIN_EMAILS 已配置）' : '' }}
        </p>

        <form @submit.prevent="save">
          <div class="form-grid">
            <label class="field" style="grid-column: 1 / -1;">
              <span>允许登录的邮箱域名（逗号分隔，留空表示不限制）</span>
              <input v-model="form.domains" class="input" placeholder="example.com, subsidiary.example.com" />
            </label>

            <label class="checkbox">
              <input v-model="form.autoProvision" type="checkbox" />
              <span>首次登录时自动创建用户（关闭后仅已存在的用户能登录）</span>
            </label>
          </div>

          <h2 style="margin-top: 24px;">设备与打卡</h2>
          <div class="form-grid">
            <label class="field">
              <span>新设备默认心跳间隔（秒）</span>
              <input v-model.number="form.heartbeat" class="input" type="number" min="5" max="86400" />
            </label>
            <label class="field">
              <span>occurredAt 允许超前（秒）</span>
              <input v-model.number="form.maxFuture" class="input" type="number" min="0" max="86400" />
            </label>
            <label class="field">
              <span>允许补录天数</span>
              <input v-model.number="form.maxAge" class="input" type="number" min="1" max="3650" />
            </label>
          </div>

          <p v-if="saveError" class="error">{{ saveError }}</p>
          <p v-if="saved" class="muted" style="margin-top: 12px;">已保存。</p>

          <div style="margin-top: 16px;">
            <button class="btn btn-primary" type="submit" :disabled="saving">
              {{ saving ? '保存中…' : '保存设置' }}
            </button>
          </div>
        </form>
      </div>

      <div class="card">
        <h2>环境变量级设置</h2>
        <p class="muted">
          Microsoft tenant 与超级管理员由环境变量控制，改动需要重启服务：
          <code class="mono">NUXT_OAUTH_MICROSOFT_TENANT</code>、
          <code class="mono">SUPER_ADMIN_EMAILS</code>。
        </p>
      </div>
    </template>
  </section>
</template>
