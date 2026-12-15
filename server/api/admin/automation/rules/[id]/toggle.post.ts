import { eq } from 'drizzle-orm'
import { loadRuleView } from '../index.get'

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const rows = await db
    .select()
    .from(tables.automationRules)
    .where(eq(tables.automationRules.id, id))
    .limit(1)

  const rule = rows[0]
  if (!rule) {
    throw createError({ statusCode: 404, message: '联动规则不存在' })
  }

  const body = await readObjectBody(event).catch(() => ({} as Record<string, unknown>))
  let enabled: boolean
  if (typeof body.enabled === 'boolean') {
    enabled = body.enabled
  } else {
    enabled = !rule.enabled
  }

  await db.update(tables.automationRules).set({
    enabled,
    updatedBy: admin.dbId,
    updatedAt: new Date(),
  }).where(eq(tables.automationRules.id, id))

  log.info('admin.automation.rule.toggled', {
    by: admin.dbId,
    ruleId: id,
    from: Boolean(rule.enabled),
    to: enabled,
  })

  event.context.audit = { meta: { from: Boolean(rule.enabled), to: enabled } }

  return { rule: await loadRuleView(id) }
})
