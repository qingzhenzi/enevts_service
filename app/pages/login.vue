<script setup lang="ts">
useHead({ title: '登录 · Enevts' })

const route = useRoute()
const { loggedIn, user, clear } = useUserSession()

const hasError = computed(() => Boolean(route.query.error))
const isAdmin = computed(() => user.value?.role === 'admin')

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
}
</script>

<template>
  <section class="auth-card">
    <h1>登录</h1>
    <p>使用公司 Microsoft 账号登录；管理员登录后可进入后台。</p>

    <p v-if="hasError" class="error">登录失败，请重试或联系管理员。</p>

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
