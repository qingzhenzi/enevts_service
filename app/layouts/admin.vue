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
  { to: '/admin/events', label: '打卡看板' },
  { to: '/admin/attendance', label: '考勤表' },
  { to: '/admin/users', label: '用户与角色' },
  { to: '/admin/audit', label: '审计日志' },
  { to: '/admin/settings', label: '设置' },
  { to: '/docs', label: '文档' },
]

const activePath = computed(() => route.path)

watch(() => route.fullPath, () => {
  mobileNavOpen.value = false
})

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login', { replace: true })
}

function onSelect(index: string) {
  navigateTo(index)
}

function onCommand(command: string) {
  if (command === 'account') navigateTo('/account')
  if (command === 'logout') logout()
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
        <el-menu
          :default-active="activePath"
          class="admin-menu"
          background-color="#101828"
          text-color="#cbd5e1"
          active-text-color="#ffffff"
          @select="onSelect"
        >
          <el-menu-item v-for="item in nav" :key="item.to" :index="item.to">
            {{ item.label }}
          </el-menu-item>
        </el-menu>
      </nav>

      <div class="sidebar-footer">
        <el-dropdown trigger="click" placement="top-start" @command="onCommand">
          <div class="who">
            <strong>{{ user?.name || user?.username }}</strong>
            <span>{{ user?.email }}</span>
          </div>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="account">账号安全</el-dropdown-item>
              <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
        <el-button class="logout-btn" size="small" @click="logout">退出登录</el-button>
      </div>
    </aside>

    <main class="main">
      <slot />
    </main>
  </div>
</template>

<style scoped>
.admin-menu {
  border-right: none;
  background: transparent;
}

.admin-menu :deep(.el-menu-item) {
  height: 34px;
  line-height: 34px;
  margin-bottom: 2px;
  border-radius: 8px;
  font-size: 13.5px;
  padding-left: 12px !important;
}

.admin-menu :deep(.el-menu-item:hover) {
  background: #1d2939;
  color: #ffffff;
}

.admin-menu :deep(.el-menu-item.is-active) {
  background: #2563eb;
  color: #ffffff;
}

.who {
  cursor: pointer;
}

.logout-btn {
  width: 100%;
  margin-top: 6px;
  background: transparent;
  color: #cbd5e1;
  border-color: #344054;
}

.logout-btn:hover {
  color: #ffffff;
  border-color: #475467;
  background: #1d2939;
}
</style>
