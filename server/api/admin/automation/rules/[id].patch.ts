import { eq } from 'drizzle-orm'
import { loadRuleView } from './index.get'
import { insertRuleActions, normalizeRuleInput } from './index.post'

const PATCHABLE_FIELDS = [
  'name',
  'siteId',
  'enabled',
  'priority',
  'trigger',
  'conditions',
  'actions',
  'cooldownMs',
  'maxRunsPerDay',
  'stopOnError',
] as const

export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')
  const body = await readObjectBody(event)

  if (!PATCHABLE_FIELDS.some(field => field in body)) {
    throw createError({ statusCode: 400, message: '没有可更新的字段' })
  }

  const existingRows = await db
    .select()
    .from(tables.automationRules)
    .where(eq(tables.automationRules.id, id))
    .limit(1)

  const existing = existingRows[0]
  if (!existing) {
    throw createError({ statusCode: 404, message: '联动规则不存在' })
  }

  const base = await loadRuleView(id)
  const input = await normalizeRuleInput(body, admin, base)

  await db.update(tables.automationRules).set({
    siteId: input.siteId,
    name: input.name,
    enabled: input.enabled,
    priority: input.priority,
    trigger: input.trigger,
    conditions: input.conditions,
    cooldownMs: input.cooldownMs,
    maxRunsPerDay: input.maxRunsPerDay,
    stopOnError: input.stopOnError,
    // 每次发布 version+1；run 里存 ruleSnapshot，历史行为仍可解释（设计 §5.5）
    version: Number(existing.version ?? 1) + 1,
    updatedBy: admin.dbId,
    updatedAt: new Date(),
  }).where(eq(tables.automationRules.id, id))

  await db
    .delete(tables.automationRuleActions)
    .where(eq(tables.automationRuleActions.ruleId, id))
  await insertRuleActions(id, input.actions)

  log.info('admin.automation.rule.updated', {
    by: admin.dbId,
    ruleId: id,
    name: input.name,
    enabled: input.enabled,
    version: Number(existing.version ?? 1) + 1,
    fields: PATCHABLE_FIELDS.filter(field => field in body),
  })

  event.context.audit = {
    meta: {
      name: input.name,
      enabled: input.enabled,
      version: Number(existing.version ?? 1) + 1,
      fields: PATCHABLE_FIELDS.filter(field => field in body),
    },
  }

  return { rule: await loadRuleView(id) }
})
