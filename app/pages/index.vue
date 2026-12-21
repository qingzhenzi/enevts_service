<script setup lang="ts">
useHead({ title: 'Enevts' })

const { user, clear } = useUserSession()
const requestFetch = useRequestFetch()

// 角色以数据库为准：session 里是登录时的快照，提权/降权后不会自己更新
const { data: me } = await useAsyncData('home-me', async () => {
  try {
    return await requestFetch<any>('/api/me')
  } catch {
    return null
  }
})

const currentUser = computed(() => me.value?.user ?? user.value)
const isAdmin = computed(() => currentUser.value?.role === 'admin' || currentUser.value?.role === 'superadmin')

const features = ['刷脸打卡', '设备令牌 + HMAC 签名', '考勤统计与导出']

async function logout() {
  await $fetch('/auth/logout', { method: 'POST' })
  await clear()
}
</script>

<template>
  <section class="home-card">
    <div class="home-brand">
      <span class="home-logo">E</span>
      <div>
        <h1>Enevts</h1>
        <p class="home-sub">设备打卡与人员管理服务</p>
      </div>
    </div>

    <ul class="home-features">
      <li v-for="item in features" :key="item">{{ item }}</li>
    </ul>

    <template v-if="currentUser">
      <p class="home-account">当前账号：{{ currentUser.email }}</p>
      <div class="home-actions">
        <NuxtLink v-if="isAdmin" class="btn btn-primary" to="/admin">进入管理后台</NuxtLink>
        <button class="btn" type="button" @click="logout">退出登录</button>
      </div>
    </template>

    <template v-else>
      <div class="home-actions">
        <NuxtLink class="btn btn-primary" to="/login">登录</NuxtLink>
      </div>
    </template>
  </section>
</template>

<style scoped>
.home-card {
  width: min(400px, 100%);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  box-shadow: var(--shadow);
  padding: 24px;
}

.home-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}

.home-logo {
  display: grid;
  place-items: center;
  width: 40px;
  height: 40px;
  border-radius: 10px;
  background: var(--accent);
  color: #fff;
  font-size: 18px;
  font-weight: 700;
  flex: 0 0 40px;
}

.home-brand h1 {
  font-size: 18px;
  line-height: 1.2;
}

.home-sub {
  color: var(--muted);
  font-size: 13px;
  margin-top: 2px;
}

.home-features {
  list-style: none;
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 16px 0;
  padding: 0;
}

.home-features li {
  font-size: 12px;
  color: var(--accent-dark);
  background: var(--el-color-primary-light-9);
  border-radius: 999px;
  padding: 3px 10px;
}

.home-account {
  color: var(--muted);
  font-size: 13px;
}

.home-actions {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 12px;
}

@media (max-width: 480px) {
  .home-card {
    padding: 20px;
  }
}
</style>
