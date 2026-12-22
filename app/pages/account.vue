<script setup lang="ts">
definePageMeta({ layout: 'account' })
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
const loading = ref(true)
const error = ref('')
const notice = ref('')

const displayName = ref(user.value?.name ?? '')
const savingProfile = ref(false)

const currentPassword = ref('')
const newPassword = ref('')
const confirmPassword = ref('')
const changingPassword = ref(false)

const totpSecret = ref('')
const totpUrl = ref('')
const totpQr = ref('')
const totpCode = ref('')
const recoveryCodes = ref<string[]>([])
const busy = ref(false)

const disableCode = ref('')
const disablePassword = ref('')

const roleLabel = computed(() => {
  if (user.value?.role === 'superadmin') return '超级管理员'
  if (user.value?.role === 'admin') return '管理员'
  return '普通用户'
})

onMounted(async () => {
  // 先拉一次会话，避免刚登录跳转过来时 useState 还是空的。
  await session.fetch()
  if (!loggedIn.value) {
    await navigateTo('/login')
    return
  }
  displayName.value = user.value?.name ?? ''
  await loadStatus()
})

watch(() => user.value?.name, (name) => {
  if (!savingProfile.value) displayName.value = name ?? ''
})

async function saveProfile() {
  error.value = ''
  notice.value = ''
  const name = displayName.value.trim()
  if (!name) {
    error.value = '显示名字不能为空'
    return
  }
  if (name.length > 64) {
    error.value = '显示名字需为 1-64 个字符'
    return
  }

  savingProfile.value = true
  try {
    await $fetch('/api/me', {
      method: 'PATCH',
      body: { name },
    })
    await session.fetch()
    displayName.value = user.value?.name ?? name
    notice.value = '显示名字已更新'
  } catch (err) {
    error.value = apiErrorMessage(err, '修改显示名字失败')
  } finally {
    savingProfile.value = false
  }
}

async function loadStatus() {
  try {
    status.value = await $fetch<SecurityStatus>('/api/auth/password/status')
  } catch (err) {
    error.value = apiErrorMessage(err, '加载账号状态失败')
  } finally {
    loading.value = false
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
    const result = await $fetch<{ secret: string, otpauthUrl: string, qrDataUrl: string }>('/api/auth/password/totp/init', { method: 'POST' })
    totpSecret.value = result.secret
    totpUrl.value = result.otpauthUrl
    totpQr.value = result.qrDataUrl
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
    totpQr.value = ''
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

function formatDate(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleString('zh-CN')
}
</script>

<template>
  <section>
    <header class="page-head">
      <div>
        <h1>账号安全</h1>
        <p class="muted">{{ user?.name || user?.username }} · {{ user?.email }}</p>
      </div>
      <span class="badge" :class="user?.role === 'user' ? '' : 'badge-ok'">{{ roleLabel }}</span>
    </header>

    <p v-if="error" class="error">{{ error }}</p>
    <p v-if="notice" class="ok-banner">{{ notice }}</p>

    <p v-if="loading" class="muted">加载中…</p>

    <div v-else-if="status" class="account-grid">
      <article class="card span-2 profile-card">
        <div class="card-title">
          <h2>个人资料</h2>
        </div>
        <p class="card-desc">
          登录名是唯一的账号标识，不能修改；显示名字可以随时修改，会显示在后台和操作记录中。
        </p>
        <dl class="profile-meta">
          <div>
            <dt>账号 ID</dt>
            <dd class="mono">{{ user?.id }}</dd>
          </div>
          <div>
            <dt>登录名</dt>
            <dd class="mono">{{ user?.username }}</dd>
          </div>
          <div>
            <dt>邮箱</dt>
            <dd>{{ user?.email || '—' }}</dd>
          </div>
        </dl>
        <form class="stack profile-form" @submit.prevent="saveProfile">
          <label class="field">
            <span>显示名字</span>
            <input
              v-model="displayName"
              class="input"
              type="text"
              maxlength="64"
              autocomplete="name"
              placeholder="请输入显示名字"
              required
            >
            <small>1-64 个字符，可随时修改</small>
          </label>
          <div class="actions">
            <button class="btn btn-primary" type="submit" :disabled="savingProfile || !displayName.trim()">
              {{ savingProfile ? '保存中…' : '保存显示名字' }}
            </button>
          </div>
        </form>
      </article>

      <article class="card">
        <div class="card-title">
          <h2>密码</h2>
          <span class="badge" :class="status.hasPassword ? 'badge-ok' : 'badge-warn'">
            {{ status.hasPassword ? '已设置' : '未设置' }}
          </span>
        </div>
        <p class="card-desc">
          {{ status.hasPassword
            ? `使用邮箱 + 密码登录，上次修改：${formatDate(status.passwordChangedAt)}`
            : '当前账号还没有密码（例如只用 Microsoft 登录），设置后即可用邮箱 + 密码登录。' }}
        </p>

        <form class="stack" @submit.prevent="changePassword">
          <label v-if="status.hasPassword" class="field">
            <span>当前密码</span>
            <input v-model="currentPassword" class="input" type="password" autocomplete="current-password">
          </label>
          <label class="field">
            <span>新密码</span>
            <input v-model="newPassword" class="input" type="password" autocomplete="new-password" required>
            <small>至少 10 位，同时包含字母和数字</small>
          </label>
          <label class="field">
            <span>确认新密码</span>
            <input v-model="confirmPassword" class="input" type="password" autocomplete="new-password" required>
          </label>
          <div class="actions">
            <button class="btn btn-primary" type="submit" :disabled="changingPassword">
              {{ changingPassword ? '保存中…' : '保存密码' }}
            </button>
          </div>
        </form>
      </article>

      <article class="card">
        <div class="card-title">
          <h2>动态码（TOTP）</h2>
          <span class="badge" :class="status.totpEnabled ? 'badge-ok' : ''">
            {{ status.totpEnabled ? '已开启' : '未开启' }}
          </span>
        </div>

        <template v-if="status.totpEnabled">
          <p class="card-desc">
            登录时需要密码 + 6 位动态码。剩余恢复码 {{ status.recoveryCodesLeft }} 枚。
          </p>
          <form class="stack" @submit.prevent="disableTotp">
            <label class="field">
              <span>动态码或恢复码</span>
              <input v-model="disableCode" class="input" type="text" autocomplete="one-time-code" placeholder="6 位动态码或恢复码">
            </label>
            <label class="field">
              <span>或者输入当前密码</span>
              <input v-model="disablePassword" class="input" type="password" autocomplete="current-password">
            </label>
            <div class="actions">
              <button class="btn" type="submit" :disabled="busy">关闭动态码</button>
            </div>
          </form>
        </template>

        <template v-else>
          <p class="card-desc">
            支持任意 TOTP 应用（Google Authenticator、1Password、Aegis 等）。
            开启后，登录需要密码 + 6 位动态码。
          </p>

          <div v-if="!totpSecret" class="actions">
            <button class="btn btn-primary" type="button" :disabled="busy" @click="startTotp">
              {{ busy ? '生成中…' : '开始配置' }}
            </button>
          </div>

          <div v-else class="totp-setup">
            <ol class="steps">
              <li>
                <span>用验证器 App 扫描二维码：</span>
                <div class="qr-wrap">
                  <img v-if="totpQr" class="totp-qr" :src="totpQr" alt="TOTP 二维码" width="200" height="200">
                </div>
                <details class="manual">
                  <summary>扫不了？手动输入密钥</summary>
                  <div class="secret-row">
                    <code class="mono secret">{{ totpSecret }}</code>
                    <button class="btn btn-sm" type="button" @click="copy(totpSecret)">复制</button>
                  </div>
                  <a class="otpauth" :href="totpUrl">或直接打开 otpauth 链接</a>
                </details>
              </li>
              <li>
                <span>输入 App 上显示的 6 位动态码：</span>
                <div class="secret-row">
                  <input
                    v-model="totpCode"
                    class="input"
                    type="text"
                    inputmode="numeric"
                    autocomplete="one-time-code"
                    placeholder="6 位动态码"
                  >
                  <button class="btn btn-primary" type="button" :disabled="busy" @click="enableTotp">
                    开启
                  </button>
                </div>
              </li>
            </ol>
          </div>
        </template>
      </article>

      <article v-if="recoveryCodes.length" class="card span-2 recovery-card">
        <div class="card-title">
          <h2>恢复码</h2>
          <span class="badge badge-warn">只显示这一次</span>
        </div>
        <p class="card-desc">
          每枚只能使用一次。请离线保存，不要放在手机相册或聊天记录里。
        </p>
        <div class="recovery-grid">
          <code v-for="item in recoveryCodes" :key="item" class="mono recovery-code">{{ item }}</code>
        </div>
        <div class="actions">
          <button class="btn btn-sm" type="button" @click="copy(recoveryCodes.join('\n'))">全部复制</button>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.page-head {
  margin-bottom: 10px;
}

.page-head p {
  font-size: 13px;
}

.error,
.ok-banner {
  margin: 8px 0 10px;
}

.account-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(320px, 100%), 1fr));
  gap: 14px;
  align-items: start;
}

.account-grid > .card {
  margin-bottom: 0;
  padding: 12px 14px;
}

.span-2 {
  grid-column: 1 / -1;
}

.card-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
}

.card-title h2 {
  margin-bottom: 0;
}

.card-desc {
  color: var(--muted);
  font-size: 13px;
  line-height: 1.55;
  margin-bottom: 10px;
}

.profile-meta {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 8px 16px;
  margin: 0 0 12px;
  padding: 10px 12px;
  background: var(--bg, #f2f4f7);
  border-radius: 8px;
}

.profile-meta div {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.profile-meta dt {
  color: var(--muted);
  font-size: 12px;
}

.profile-meta dd {
  margin: 0;
  font-size: 13px;
  word-break: break-all;
}

.profile-form {
  max-width: 420px;
}

.stack {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.field small {
  color: var(--muted);
  font-size: 12px;
}

.actions {
  display: flex;
  gap: 8px;
  margin-top: 2px;
}

.ok-banner {
  color: #067647;
  background: #ecfdf3;
  border: 1px solid #abefc6;
  border-radius: var(--radius);
  padding: 8px 12px;
}

.totp-setup {
  border-top: 1px dashed var(--border);
  padding-top: 10px;
}

.steps {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 13px;
  color: var(--muted);
}

.steps li > span {
  display: block;
  margin-bottom: 6px;
}

.qr-wrap {
  padding: 8px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 12px;
  width: fit-content;
}

.totp-qr {
  display: block;
  width: 200px;
  height: 200px;
  image-rendering: pixelated;
}

.manual {
  margin-top: 8px;
}

.manual summary {
  cursor: pointer;
  font-size: 12px;
  color: var(--muted);
  margin-bottom: 6px;
}

.secret-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.secret {
  flex: 1 1 220px;
  padding: 7px 9px;
  background: var(--bg, #f2f4f7);
  /* 全局 .secret 是深底亮字，这里覆盖成浅底后必须同时覆盖文字颜色，否则亮字在浅底上看不见。 */
  color: var(--text, #101828);
  font-weight: 600;
  border-radius: 8px;
  word-break: break-all;
  font-size: 13px;
}

.secret-row .input {
  flex: 1 1 160px;
}

.otpauth {
  display: inline-block;
  margin-top: 6px;
  font-size: 12px;
}

.recovery-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(160px, 1fr));
  gap: 6px;
}

.recovery-code {
  padding: 8px 10px;
  background: var(--bg, #f2f4f7);
  border-radius: 8px;
  text-align: center;
  letter-spacing: 0.5px;
}

.recovery-card .actions {
  margin-top: 10px;
}

@media (max-width: 640px) {
  .account-grid {
    gap: 12px;
  }

  .account-grid > .card {
    padding: 12px;
  }
}
</style>
