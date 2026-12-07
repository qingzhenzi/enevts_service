<script setup lang="ts">
useHead({ title: '登录 · Enevts' })

const route = useRoute()
const { loggedIn, user, clear } = useUserSession()

const errorMessages: Record<string, string> = {
  disabled: '账号已停用，请联系管理员',
  invite_only: '该账号未开通访问权限，请联系管理员',
  domain: '该邮箱域名不在允许登录范围内',
  microsoft: 'Microsoft 登录失败，请重试',
}

const errorMessage = computed(() => {
  const code = String(route.query.error || '')
  if (!code) return ''
  return errorMessages[code] || '登录失败，请重试'
})

const isAdmin = computed(() => user.value?.role === 'admin' || user.value?.role === 'superadmin')

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
}
</script>

<template>
  <section class="auth-card">
    <h1>登录</h1>
    <p>使用公司 Microsoft 账号登录；管理员登录后可进入后台。</p>

    <p v-if="errorMessage" class="error">{{ errorMessage }}</p>

    <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px;">
      <a class="btn btn-primary" href="/auth/microsoft">使用 Microsoft 登录</a>
      <NuxtLink class="btn" to="/">返回首页</NuxtLink>
    </div>

    <p v-if="loggedIn" class="muted" style="margin-top: 18px;">
      已登录为 {{ user?.email }}
      <template v-if="isAdmin">，<NuxtLink to="/admin/devices">进入后台</NuxtLink></template>
      <button class="btn btn-sm" type="button" style="margin-left: 8px;" @click="logout">退出</button>
    </p>
  </section>
</template>
