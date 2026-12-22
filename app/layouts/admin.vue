<script setup lang="ts">
const { user, clear } = useUserSession()
const route = useRoute()

const mobileNavOpen = ref(false)

interface NavItem {
  to: string
  label: string
  exact?: boolean
}

const groups: { title: string, items: NavItem[] }[] = [
  { title: '', items: [{ to: '/admin', label: '概览', exact: true }] },
  {
    title: '设备与自动化',
    items: [
      { to: '/admin/devices', label: '设备' },
      { to: '/admin/automation/scenes', label: '场景编排' },
      { to: '/admin/automation/rules', label: '联动规则' },
      { to: '/admin/automation/runs', label: '运行记录' },
    ],
  },
  {
    title: '人员考勤',
    items: [
      { to: '/admin/persons', label: '人员库' },
      { to: '/admin/events', label: '打卡看板' },
      { to: '/admin/attendance', label: '考勤表' },
    ],
  },
  {
    title: '系统',
    items: [
      { to: '/admin/users', label: '用户与角色' },
      { to: '/admin/audit', label: '审计日志' },
      { to: '/admin/traffic', label: '路径分析' },
      { to: '/admin/settings', label: '设置' },
      { to: '/docs', label: '文档' },
    ],
  },
]

function isActive(item: NavItem) {
  return item.exact ? route.path === item.to : route.path.startsWith(item.to)
}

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
    <button
      v-if="mobileNavOpen"
      type="button"
      class="nav-backdrop"
      aria-label="收起导航"
      @click="mobileNavOpen = false"
    />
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

      <div class="sidebar-panel">
      <nav id="admin-nav" class="nav">
        <div v-for="group in groups" :key="group.title || 'root'" class="nav-group">
          <div v-if="group.title" class="nav-title">{{ group.title }}</div>
          <NuxtLink
            v-for="item in group.items"
            :key="item.to"
            :to="item.to"
            :class="{ 'is-active': isActive(item) }"
          >
            {{ item.label }}
          </NuxtLink>
        </div>
      </nav>

      <div class="sidebar-footer">
        <div class="who">
          <strong>{{ user?.name || user?.username }}</strong>
          <span>{{ user?.email }}</span>
        </div>
        <div class="who-links">
          <NuxtLink to="/account">账号安全</NuxtLink>
          <button type="button" @click="logout">退出登录</button>
        </div>
      </div>
      </div>
    </aside>

    <main class="main">
      <slot />
    </main>
  </div>
</template>
