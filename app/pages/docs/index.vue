<script setup lang="ts">
import { DOCS } from '~/utils/docs'

definePageMeta({ layout: 'docs' })
useHead({ title: '文档 · Enevts' })
</script>

<template>
  <section>
    <h1 class="docs-title">文档</h1>
    <p class="muted docs-lead">设备端接入和接口参考。页面内容直接来自仓库里的 Markdown。</p>

    <div class="docs-cards">
      <NuxtLink
        v-for="(doc, slug) in DOCS"
        :key="slug"
        class="docs-card"
        :to="`/docs/${slug}`"
      >
        <h2>{{ doc.title }}</h2>
        <p>{{ doc.description }}</p>
      </NuxtLink>
    </div>
  </section>
</template>

<style scoped>
.docs-title {
  font-size: 26px;
  margin-bottom: 4px;
}

.docs-lead {
  margin-bottom: 14px;
  font-size: 13px;
}

.docs-cards {
  gap: 12px;
  grid-template-columns: repeat(auto-fit, minmax(min(240px, 100%), 1fr));
}

.docs-card {
  padding: 14px 16px;
}

.docs-card h2 {
  margin-bottom: 4px;
}

.docs-card p {
  line-height: 1.5;
}

@media (max-width: 640px) {
  .docs-title {
    font-size: 24px;
  }

  .docs-cards {
    gap: 10px;
  }
}
</style>
