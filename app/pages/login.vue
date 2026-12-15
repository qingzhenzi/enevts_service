<script setup lang="ts">
useHead({ title: '登录 · Enevts' })

const route = useRoute()
const session = useUserSession()
const { loggedIn, user, clear } = session

const errorMessages: Record<string, string> = {
  disabled: '账号已停用，请联系管理员',
  invite_only: '该账号未开通访问权限，请联系管理员',
  domain: '该邮箱域名不在允许登录范围内',
  microsoft: 'Microsoft 登录失败，请重试',
}

const email = ref('')
const password = ref('')
const code = ref('')
const step = ref<'password' | 'totp'>('password')
const pending = ref(false)
const error = ref('')
const setupAvailable = ref(false)
const setupTokenRequired = ref(false)
const captcha = reactive({ required: false, id: '', svg: '', answer: '' })

const errorMessage = computed(() => {
  if (error.value) return error.value
  const codeValue = String(route.query.error || '')
  if (!codeValue) return ''
  return errorMessages[codeValue] || '登录失败，请重试'
})

const isAdmin = computed(() => user.value?.role === 'admin' || user.value?.role === 'superadmin')

onMounted(async () => {
  try {
    const status = await $fetch<{ available: boolean, setupTokenRequired: boolean }>('/api/auth/setup/status')
    setupAvailable.value = status.available
    setupTokenRequired.value = status.setupTokenRequired
  } catch {
    setupAvailable.value = false
  }
})

async function refreshCaptcha() {
  try {
    const result = await $fetch<{ id: string, svg: string }>('/api/auth/captcha')
    captcha.id = result.id
    captcha.svg = result.svg
    captcha.answer = ''
  } catch {
    error.value = '验证码加载失败，请重试'
  }
}

function errorCode(err: unknown): { status: number, code: string } {
  const e = err as any
  return {
    status: Number(e?.statusCode ?? e?.response?.status ?? 0),
    code: String(e?.data?.code ?? ''),
  }
}

async function submitPassword() {
  error.value = ''
  if (!email.value.trim() || !password.value) {
    error.value = '请输入邮箱和密码'
    return
  }
  if (captcha.required && !captcha.answer.trim()) {
    error.value = '请输入图形验证码'
    return
  }

  pending.value = true
  try {
    const result = await $fetch<{ totpRequired?: boolean }>('/api/auth/password/login', {
      method: 'POST',
      body: {
        email: email.value.trim(),
        password: password.value,
        captchaId: captcha.required ? captcha.id : undefined,
        captchaAnswer: captcha.required ? captcha.answer.trim() : undefined,
      },
    })
    password.value = ''
    if (result.totpRequired) {
      step.value = 'totp'
      return
    }
    await session.fetch()
    await navigateTo('/admin')
  } catch (err) {
    const { status, code } = errorCode(err)
    if (status === 428 || code === 'captcha_required') {
      captcha.required = true
      await refreshCaptcha()
      error.value = '失败次数较多，请输入图形验证码后重试'
    } else if (status === 429) {
      error.value = apiErrorMessage(err, '尝试过多，请稍后再试')
    } else if (code === 'captcha_invalid') {
      await refreshCaptcha()
      error.value = '图形验证码不正确，请重试'
    } else {
      error.value = apiErrorMessage(err, '登录失败')
    }
  } finally {
    pending.value = false
  }
}

async function submitTotp() {
  error.value = ''
  if (!code.value.trim()) {
    error.value = '请输入动态码或恢复码'
    return
  }

  pending.value = true
  try {
    await $fetch('/api/auth/password/totp', {
      method: 'POST',
      body: { code: code.value.trim() },
    })
    await session.fetch()
    await navigateTo('/admin')
  } catch (err) {
    error.value = apiErrorMessage(err, '动态码校验失败')
  } finally {
    pending.value = false
  }
}

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
}
</script>

<template>
  <section class="auth-card">
    <h1>登录</h1>

    <template v-if="loggedIn">
      <p>已登录为 {{ user?.email }}</p>
      <div class="auth-actions">
        <NuxtLink v-if="isAdmin" class="btn btn-primary" to="/admin">进入后台</NuxtLink>
        <NuxtLink class="btn" to="/account">账号安全</NuxtLink>
        <button class="btn" type="button" @click="logout">退出</button>
      </div>
    </template>

    <template v-else>
      <p v-if="step === 'password'" class="muted">使用邮箱和密码登录。</p>
      <p v-else class="muted">请输入身份验证器上的 6 位动态码，或一枚恢复码。</p>

      <p v-if="errorMessage" class="error">{{ errorMessage }}</p>

      <form v-if="step === 'password'" class="auth-form" @submit.prevent="submitPassword">
        <label>
          <span>邮箱或用户名</span>
          <input v-model="email" type="text" autocomplete="username" required>
        </label>
        <label>
          <span>密码</span>
          <input v-model="password" type="password" autocomplete="current-password" required>
        </label>
        <div v-if="captcha.required" class="captcha">
          <img :src="captcha.svg" alt="图形验证码" @click="refreshCaptcha">
          <input
            v-model="captcha.answer"
            type="text"
            class="captcha-input"
            placeholder="输入图中字符"
            autocomplete="off"
            required
          >
          <button class="btn btn-sm" type="button" @click="refreshCaptcha">换一张</button>
        </div>
        <button class="btn btn-primary" type="submit" :disabled="pending">
          {{ pending ? '登录中…' : '登录' }}
        </button>
      </form>

      <form v-else class="auth-form" @submit.prevent="submitTotp">
        <label>
          <span>动态码 / 恢复码</span>
          <input
            v-model="code"
            type="text"
            inputmode="numeric"
            autocomplete="one-time-code"
            placeholder="6 位动态码或恢复码"
            required
          >
        </label>
        <button class="btn btn-primary" type="submit" :disabled="pending">
          {{ pending ? '校验中…' : '继续' }}
        </button>
        <button class="btn btn-sm" type="button" style="margin-left: 8px;" @click="step = 'password'">
          返回
        </button>
      </form>

      <p v-if="setupAvailable" class="muted auth-hint">
        首次使用？<NuxtLink to="/setup">初始化管理员账号</NuxtLink>
      </p>

      <p class="muted auth-divider">或者</p>
      <div class="auth-actions auth-actions-alt">
        <a class="btn" href="/auth/microsoft">使用 Microsoft 登录</a>
        <NuxtLink class="btn" to="/">返回首页</NuxtLink>
      </div>
    </template>
  </section>
</template>

<style scoped>
.auth-card {
  padding: 24px;
}

.auth-card h1 {
  margin-bottom: 6px;
}

.auth-card p {
  margin-bottom: 10px;
}

.auth-card p.error {
  margin-top: 0;
  margin-bottom: 10px;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
  max-width: 360px;
}

.auth-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 14px;
}

.auth-form input {
  padding: 8px 10px;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 8px;
  font-size: 15px;
}

.auth-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 8px;
}

.auth-actions-alt {
  margin-top: 6px;
}

.auth-hint {
  margin-top: 10px;
}

.auth-card p.auth-divider {
  margin-top: 10px;
  margin-bottom: 4px;
}

.captcha {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.captcha img {
  height: 40px;
  border: 1px solid var(--border, #d0d5dd);
  border-radius: 8px;
  cursor: pointer;
  background: #f2f4f7;
}

.captcha-input {
  flex: 1 1 120px;
  min-width: 100px;
}

@media (max-width: 480px) {
  .auth-card {
    padding: 20px;
  }
}
</style>
