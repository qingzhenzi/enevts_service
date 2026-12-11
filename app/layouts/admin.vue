<script setup lang="ts">
const { user, clear } = useUserSession()
const route = useRoute()

const mobileNavOpen = ref(false)

const nav = [
  { to: '/admin/devices', label: '设备' },
  { to: '/admin/automation/scenes', label: '场景编排' },
  { to: '/admin/automation/rules', label: '联动规则' },
  { to: '/admin/automation/runs', label: '运行记录' },
  { to: '/admin/persons', label: '人员库' },
  { to: '/admin/events', label: '打卡记录' },
  { to: '/admin/users', label: '用户与角色' },
  { to: '/admin/settings', label: '设置' },
  { to: '/account', label: '账号安全' },
  { to: '/docs', label: '文档' },
]

// 移动端点完导航就收起，避免菜单挡住页面内容
watch(() => route.fullPath, () => {
  mobileNavOpen.value = false
})

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login', { replace: true })
}
</script>

<template>
  <div class="admin-shell">
    <aside class="sidebar" :class="{ 'is-open': mobileNavOpen }">
      <div class="sidebar-head">
        <div class="brand">
          Enevts
          <span>Admin</span>
        </div>
        <button
          class="btn btn-sm sidebar-toggle"
          type="button"
          :aria-expanded="mobileNavOpen"
          aria-controls="admin-nav"
          :aria-label="mobileNavOpen ? '收起导航' : '展开导航'"
          @click="mobileNavOpen = !mobileNavOpen"
        >
          {{ mobileNavOpen ? '收起' : '菜单' }}
          <span class="sidebar-toggle-caret" :class="{ 'is-open': mobileNavOpen }" aria-hidden="true">▾</span>
        </button>
      </div>

      <nav id="admin-nav" class="nav">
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
