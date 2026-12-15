<script setup lang="ts">
import { DOCS, renderDoc, type DocSlug } from '~/utils/docs'

definePageMeta({ layout: 'docs' })

const route = useRoute()
const slug = String(route.params.slug || '') as DocSlug

if (!DOCS[slug]) {
  throw createError({ statusCode: 404, message: '文档不存在' })
}

const html = renderDoc(slug)
const doc = DOCS[slug]

useHead(() => ({
  title: `${doc.title} · Enevts 文档`,
  meta: [{ name: 'description', content: doc.description }],
}))
</script>

<template>
  <article class="markdown" v-html="html" />
</template>

<style scoped>
.markdown {
  line-height: 1.7;
}

.markdown :deep(h1) {
  font-size: 26px;
  margin: 2px 0 12px;
}

.markdown :deep(h2) {
  font-size: 19px;
  margin: 26px 0 10px;
  padding-bottom: 5px;
}

.markdown :deep(h3) {
  margin: 20px 0 6px;
}

.markdown :deep(p) {
  margin: 8px 0;
}

.markdown :deep(ul),
.markdown :deep(ol) {
  margin: 8px 0;
  padding-left: 22px;
}

.markdown :deep(li) {
  margin: 3px 0;
}

.markdown :deep(pre) {
  margin: 12px 0;
  padding: 12px 14px;
}

.markdown :deep(table) {
  margin: 12px 0;
}

.markdown :deep(th),
.markdown :deep(td) {
  padding: 6px 9px;
}

.markdown :deep(blockquote) {
  margin: 12px 0;
  padding: 2px 0 2px 12px;
}

.markdown :deep(hr) {
  margin: 22px 0;
}
</style>
