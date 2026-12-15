<template>
  <div class="docs-shell">
    <header class="docs-top">
      <NuxtLink class="docs-brand" to="/">Enevts <span>Docs</span></NuxtLink>
      <nav class="docs-nav">
        <NuxtLink to="/docs/integration">设备接入</NuxtLink>
        <NuxtLink to="/docs/api">API 参考</NuxtLink>
        <NuxtLink to="/docs/face">人脸服务</NuxtLink>
        <NuxtLink to="/docs/design">人脸服务器设计</NuxtLink>
        <NuxtLink to="/admin/devices">管理后台</NuxtLink>
      </nav>
    </header>

    <slot />
  </div>
</template>

<style scoped>
.docs-shell {
  padding: 18px 20px 56px;
}

.docs-top {
  gap: 10px 16px;
  padding-bottom: 10px;
  margin-bottom: 16px;
}

.docs-nav {
  gap: 8px 12px;
}

@media (max-width: 640px) {
  .docs-shell {
    padding: 14px 14px 40px;
  }

  .docs-top {
    margin-bottom: 12px;
  }

  .docs-brand {
    font-size: 17px;
  }
}
</style>
