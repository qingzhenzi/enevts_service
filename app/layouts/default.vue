<template>
  <div class="public-shell">
    <slot />
  </div>
</template>

<style scoped>
.public-shell {
  padding: 20px 16px;
}

@media (max-width: 480px) {
  .public-shell {
    padding: 16px 12px;
  }
}
</style>
