import { eq } from 'drizzle-orm'
import { loadRuleView } from './index.get'

/**
 * 软删：只置 enabled=false，不物理删除。
 * 规则被 automation_runs.ruleSnapshot 引用，物理删会破坏历史可解释性（设计 §5.5、§11）。
 */
export default defineEventHandler(async (event) => {
  const admin = await requireAdmin(event)
  const id = requireIntParam(event, 'id')

  const rows = await db
    .select()
    .from(tables.automationRules)
    .where(eq(tables.automationRules.id, id))
    .limit(1)

  if (!rows[0]) {
    throw createError({ statusCode: 404, message: '联动规则不存在' })
  }

  await db.update(tables.automationRules).set({
    enabled: false,
    updatedBy: admin.dbId,
    updatedAt: new Date(),
  }).where(eq(tables.automationRules.id, id))

  // 设计 §11 要求独立 automation_audit；当前 schema 尚未建表，先落结构化日志 + 更新时间。
  log.info('admin.automation.rule.deleted', {
    by: admin.dbId,
    ruleId: id,
    name: rows[0].name,
    softDelete: true,
  })

  event.context.audit = { meta: { name: rows[0].name, softDelete: true } }

  return { ok: true, rule: await loadRuleView(id) }
})
