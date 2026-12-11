<script setup lang="ts">
useHead({ title: '账号安全 · Enevts' })

const session = useUserSession()
const { loggedIn, user } = session

interface SecurityStatus {
  hasPassword: boolean
  passwordChangedAt: string | null
  totpEnabled: boolean
  recoveryCodesLeft: number
}

const status = ref<SecurityStatus | null>(null)
const error = ref('')
const notice = ref('')

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const changingPassword = ref(false)

const totpSecret = ref('')
const totpUrl = ref('')
const totpCode = ref('')
const recoveryCodes = ref<string[]>([])
const busy = ref(false)

const disableCode = ref('')
const disablePassword = ref('')

onMounted(async () => {
  // 先拉一次会话，避免刚登录跳转过来时 useState 还是空的。
  await session.fetch()
  if (!loggedIn.value) {
    await navigateTo('/login')
    return
  }
  await loadStatus()
})

async function loadStatus() {
  try {
    status.value = await $fetch<SecurityStatus>('/api/auth/password/status')
  } catch (err) {
    error.value = apiErrorMessage(err, '加载账号状态失败')
  }
}

async function changePassword() {
  error.value = ''
  notice.value = ''
  if (newPassword.value !== confirmPassword.value) {
    error.value = '两次输入的新密码不一致'
    return
  }

  changingPassword.value = true
  try {
    await $fetch('/api/auth/password/change', {
      method: 'POST',
      body: { currentPassword: currentPassword.value, newPassword: newPassword.value },
    })
    currentPassword.value = ''
    newPassword.value = ''
    confirmPassword.value = ''
    notice.value = '密码已更新'
    await loadStatus()
  } catch (err) {
    error.value = apiErrorMessage(err, '修改密码失败')
  } finally {
    changingPassword.value = false
  }
}

async function startTotp() {
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    const result = await $fetch<{ secret: string, otpauthUrl: string }>('/api/auth/password/totp/init', { method: 'POST' })
    totpSecret.value = result.secret
    totpUrl.value = result.otpauthUrl
  } catch (err) {
    error.value = apiErrorMessage(err, '生成动态码密钥失败')
  } finally {
    busy.value = false
  }
}

async function enableTotp() {
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    const result = await $fetch<{ recoveryCodes: string[] }>('/api/auth/password/totp/enable', {
      method: 'POST',
      body: { code: totpCode.value.trim() },
    })
    recoveryCodes.value = result.recoveryCodes
    totpCode.value = ''
    totpSecret.value = ''
    totpUrl.value = ''
    notice.value = '动态码已开启，请把恢复码保存到安全的地方'
    await loadStatus()
  } catch (err) {
    error.value = apiErrorMessage(err, '开启动态码失败')
  } finally {
    busy.value = false
  }
}

async function disableTotp() {
  error.value = ''
  notice.value = ''
  busy.value = true
  try {
    await $fetch('/api/auth/password/totp/disable', {
      method: 'POST',
      body: { code: disableCode.value.trim(), password: disablePassword.value },
    })
    disableCode.value = ''
    disablePassword.value = ''
    notice.value = '动态码已关闭'
    await loadStatus()
  } catch (err) {
    error.value = apiErrorMessage(err, '关闭动态码失败')
  } finally {
    busy.value = false
  }
}

async function copy(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    notice.value = '已复制'
  } catch {
    error.value = '复制失败，请手动选择文本'
  }
}
</script>

<template>
  <section class="auth-card" style="max-width: 720px;">
    <h1>账号安全</h1>
    <p v-if="loggedIn" class="muted">
      {{ user?.name || user?.username }} · {{ user?.email }}
    </p>

    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="notice" class="notice">{{ notice }}</p>

    <template v-if="status">
      <div class="card" style="margin-top: 16px;">
        <h2>密码</h2>
        <p class="muted">
          {{ status.hasPassword ? '已设置密码，可用邮箱 + 密码登录。' : '当前账号还没有设置密码（例如只用 Microsoft 登录）。' }}
        </p>
        <form class="form-grid" @submit.prevent="changePassword">
          <label v-if="status.hasPassword">
            <span>当前密码</span>
            <input v-model="currentPassword" type="password" autocomplete="current-password">
          </label>
          <label>
            <span>新密码（至少 10 位，含字母和数字）</span>
            <input v-model="newPassword" type="password" autocomplete="new-password" required>
          </label>
          <label>
            <span>确认新密码</span>
            <input v-model="confirmPassword" type="password" autocomplete="new-password" required>
          </label>
          <button class="btn btn-primary" type="submit" :disabled="changingPassword">
            {{ changingPassword ? '保存中…' : '保存密码' }}
          </button>
        </form>
      </div>

      <div class="card" style="margin-top: 16px;">
        <h2>动态码（TOTP）</h2>

        <template v-if="status.totpEnabled">
          <p class="muted">
            已开启。剩余恢复码 {{ status.recoveryCodesLeft }} 枚。
          </p>
          <form class="form-grid" @submit.prevent="disableTotp">
            <label>
              <span>动态码或恢复码</span>
              <input v-model="disableCode" type="text" autocomplete="one-time-code" placeholder="6 位动态码或恢复码">
            </label>
            <label>
              <span>或者输入当前密码</span>
              <input v-model="disablePassword" type="password" autocomplete="current-password">
            </label>
            <button class="btn" type="submit" :disabled="busy">关闭动态码</button>
          </form>
        </template>

        <template v-else>
          <p class="muted">
            推荐开启。支持任意 TOTP 应用（Google Authenticator、1Password、Aegis 等），
            开启后登录需要密码 + 6 位动态码。
          </p>

          <button v-if="!totpSecret" class="btn btn-primary" type="button" :disabled="busy" @click="startTotp">
            {{ busy ? '生成中…' : '开始配置' }}
          </button>

          <div v-if="totpSecret" style="margin-top: 14px;">
            <p>1. 在验证器 App 里手动添加账号，密钥：</p>
            <p>
              <code class="mono" style="word-break: break-all;">{{ totpSecret }}</code>
              <button class="btn btn-sm" type="button" style="margin-left: 8px;" @click="copy(totpSecret)">复制</button>
            </p>
            <p class="muted">
              也可以直接打开：
              <a :href="totpUrl">otpauth 链接</a>
            </p>
            <p>2. 输入 App 上显示的 6 位动态码完成开启：</p>
            <form class="form-inline" @submit.prevent="enableTotp">
              <input v-model="totpCode" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="6 位动态码" required>
              <button class="btn btn-primary" type="submit" :disabled="busy">开启</button>
            </form>
          </div>
        </template>
      </div>

      <div v-if="recoveryCodes.length" class="card" style="margin-top: 16px;">
        <h2>恢复码（只显示这一次）</h2>
        <p class="muted">每枚只能使用一次。请离线保存，不要放在手机相册或聊天记录里。</p>
        <ul class="recovery-list">
          <li v-for="item in recoveryCodes" :key="item"><code class="mono">{{ item }}</code></li>
        </ul>
        <button class="btn btn-sm" type="button" @click="copy(recoveryCodes.join('\n'))">全部复制</button>
      </div>
    </template>

    <p style="margin-top: 18px;">
      <NuxtLink to="/">返回首页</NuxtLink>
    </p>
  </section>
</template>

<style scoped>
.form-grid {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-top: 12px;
  max-width: 420px;
}

.form-grid label {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 14px;
}

.form-grid input,
.form-inline input {
  padding: 9px 11px;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 8px;
  font-size: 15px;
}

.form-inline {
  display: flex;
  gap: 8px;
  align-items: center;
  max-width: 420px;
}

.recovery-list {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 6px;
  padding-left: 18px;
}
</style>
