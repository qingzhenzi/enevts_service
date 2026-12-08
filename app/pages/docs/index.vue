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
