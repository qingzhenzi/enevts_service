<script setup lang="ts">
useHead({ title: '初始化管理员 · Enevts' })

const email = ref('')
const name = ref('')
const password = ref('')
const confirm = ref('')
const setupToken = ref('')
const pending = ref(false)
const session = useUserSession()
const error = ref('')
const available = ref<boolean | null>(null)
const tokenRequired = ref(false)

onMounted(async () => {
  try {
    const status = await $fetch<{ available: boolean, setupTokenRequired: boolean }>('/api/auth/setup/status')
    available.value = status.available
    tokenRequired.value = status.setupTokenRequired
  } catch {
    available.value = false
  }
})

async function submit() {
  error.value = ''

  if (!email.value.trim()) return (error.value = '请输入邮箱')
  if (!name.value.trim()) name.value = email.value.trim()
  if (password.value !== confirm.value) return (error.value = '两次输入的密码不一致')

  pending.value = true
  try {
    await $fetch('/api/auth/setup', {
      method: 'POST',
      headers: tokenRequired.value ? { 'x-setup-token': setupToken.value } : undefined,
      body: {
        email: email.value.trim(),
        name: name.value.trim(),
        password: password.value,
      },
    })
    // 先刷新客户端会话状态，否则 /account 的守卫会把刚登录的用户当成未登录。
    await session.fetch()
    await navigateTo('/account')
  } catch (err) {
    error.value = apiErrorMessage(err, '初始化失败')
  } finally {
    pending.value = false
  }
}
</script>

<template>
  <section class="auth-card">
    <h1>初始化管理员</h1>

    <p v-if="available === false" class="error">
      系统已经初始化过了，不能再创建初始管理员。
      <NuxtLink to="/login">去登录</NuxtLink>
    </p>

    <template v-else>
      <p class="muted">创建第一个本地账号，它将成为超级管理员（系统内不可降级或封禁）。创建后这个入口会自动关闭。</p>
      <p v-if="error" class="error">{{ error }}</p>

      <form class="auth-form" @submit.prevent="submit">
        <label>
          <span>管理员邮箱</span>
          <input v-model="email" type="email" autocomplete="email" required>
        </label>
        <label>
          <span>显示名称</span>
          <input v-model="name" type="text" autocomplete="name" placeholder="可留空，默认用邮箱">
        </label>
        <label>
          <span>密码</span>
          <input v-model="password" type="password" autocomplete="new-password" required>
        </label>
        <label>
          <span>确认密码</span>
          <input v-model="confirm" type="password" autocomplete="new-password" required>
        </label>
        <label v-if="tokenRequired">
          <span>初始化令牌（SETUP_TOKEN）</span>
          <input v-model="setupToken" type="password" autocomplete="off" required>
          <small class="token-hint">
            安装时自动生成：部署机上查看安装输出末尾的 ★ 提示，或安装目录 <code>.env</code> 的 <code>SETUP_TOKEN</code>、<code>data/setup-token.txt</code>。每次运行 <code>./scripts/stack-up.sh</code> 启动且无人账号时也会再次打印。
          </small>
        </label>
        <button class="btn btn-primary" type="submit" :disabled="pending">
          {{ pending ? '创建中…' : '创建管理员' }}
        </button>
      </form>

      <p class="muted setup-hint">
        密码至少 10 位，需同时包含字母和数字。创建后建议立即开启动态码（TOTP）。
      </p>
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

.token-hint {
  font-size: 12px;
  font-weight: 400;
  line-height: 1.5;
  color: var(--muted, #667085);
}

.setup-hint {
  margin-top: 10px;
  font-size: 13px;
  line-height: 1.5;
}

@media (max-width: 480px) {
  .auth-card {
    padding: 20px;
  }
}
</style>
