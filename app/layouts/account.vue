<script setup lang="ts">
const { user, clear } = useUserSession()
const isAdmin = computed(() => user.value?.role === 'admin' || user.value?.role === 'superadmin')

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
  await navigateTo('/login')
}
</script>

<template>
  <div class="account-shell">
    <header class="account-top">
      <NuxtLink class="brand" to="/">
        Enevts
        <span>Account</span>
      </NuxtLink>

      <div class="account-top-actions">
        <span class="account-email">{{ user?.email }}</span>
        <NuxtLink v-if="isAdmin" class="btn btn-sm" to="/admin">进入后台</NuxtLink>
        <button class="btn btn-sm" type="button" @click="logout">退出登录</button>
      </div>
    </header>

    <main class="account-main">
      <slot />
    </main>
  </div>
</template>

<style scoped>
.account-shell {
  min-height: 100vh;
  background: var(--bg, #f7f8fa);
}

.account-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px;
  background: var(--surface, #fff);
  border-bottom: 1px solid var(--border, #e4e7ec);
  position: sticky;
  top: 0;
  z-index: 10;
}

.account-top a.brand {
  color: var(--text, #101828);
  text-decoration: none;
}

.account-top .brand span {
  color: var(--muted, #667085);
  font-weight: 500;
}

.account-top-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.account-email {
  color: var(--muted, #667085);
  font-size: 13px;
}

.account-main {
  max-width: 1040px;
  margin: 0 auto;
  padding: 28px 24px 64px;
}

@media (max-width: 640px) {
  .account-top {
    padding: 12px 16px;
  }

  .account-email {
    display: none;
  }

  .account-main {
    padding: 20px 16px 48px;
  }
}
</style>
