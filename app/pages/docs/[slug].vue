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
