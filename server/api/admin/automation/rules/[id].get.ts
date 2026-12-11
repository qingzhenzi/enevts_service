import { loadRuleView } from './index.get'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const rule = await loadRuleView(id)
  if (!rule) {
    throw createError({ statusCode: 404, message: '联动规则不存在' })
  }

  return { rule }
})
