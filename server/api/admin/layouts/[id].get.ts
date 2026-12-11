import { loadLayoutRow, toLayoutRecord } from './index.get'

export default defineEventHandler(async (event) => {
  await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const row = await loadLayoutRow(id)
  if (!row) {
    throw createError({ statusCode: 404, message: '画布不存在' })
  }

  return { layout: toLayoutRecord(row) }
})
