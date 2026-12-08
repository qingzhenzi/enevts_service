<script setup lang="ts">
const { user, clear } = useUserSession()

const nav = [
  { to: '/admin/devices', label: '设备' },
  { to: '/admin/persons', label: '人员库' },
  { to: '/admin/events', label: '打卡记录' },
  { to: '/admin/users', label: '用户与角色' },
  { to: '/admin/settings', label: '设置' },
  { to: '/docs', label: '文档' },
]

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login', { replace: true })
}
</script>

<template>
  <div class="admin-shell">
    <aside class="sidebar">
      <div class="brand">
        Enevts
        <span>Admin</span>
      </div>

      <nav class="nav">
        <NuxtLink v-for="item in nav" :key="item.to" :to="item.to">
          {{ item.label }}
        </NuxtLink>
      </nav>

      <div class="sidebar-footer">
        <div class="who">
          <strong>{{ user?.name || user?.username }}</strong>
          <span>{{ user?.email }}</span>
        </div>
        <button class="btn btn-ghost btn-sm" type="button" @click="logout">
          退出登录
        </button>
      </div>
    </aside>

    <main class="main">
      <slot />
    </main>
  </div>
</template>
