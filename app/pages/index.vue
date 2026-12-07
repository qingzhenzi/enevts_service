<script setup lang="ts">
useHead({ title: 'Enevts' })

const { loggedIn, user, clear } = useUserSession()
const isAdmin = computed(() => user.value?.role === 'admin')

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
}
</script>

<template>
  <section class="auth-card">
    <h1>Enevts</h1>
    <p>设备打卡与人员管理服务。</p>

    <template v-if="loggedIn">
      <p class="muted">当前账号：{{ user?.email }}</p>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px;">
        <NuxtLink v-if="isAdmin" class="btn btn-primary" to="/admin/devices">进入管理后台</NuxtLink>
        <button class="btn" type="button" @click="logout">退出登录</button>
      </div>
    </template>

    <template v-else>
      <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 16px;">
        <NuxtLink class="btn btn-primary" to="/login">登录</NuxtLink>
      </div>
    </template>
  </section>
</template>
