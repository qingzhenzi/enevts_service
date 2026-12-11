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
