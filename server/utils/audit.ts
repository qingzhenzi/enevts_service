import type { H3Event } from 'h3'
import { describeAuditRequest, type AuditDescriptor } from '~~/shared/audit'

interface AuditOverride {
  skip?: boolean
  action?: string
  targetType?: string | null
  targetId?: string | number | null
  meta?: Record<string, unknown> | null
  actorId?: number | null
  actorName?: string | null
  actorEmail?: string | null
}

interface AuditActor {
  id: number | null
  name: string | null
  email: string | null
}

function auditOverride(event: H3Event): AuditOverride {
  return ((event.context as any).audit ?? {}) as AuditOverride
}

function normalizeActor(value: any): AuditActor {
  if (!value || typeof value !== 'object') {
    return { id: null, name: null, email: null }
  }
  const rawId = value.dbId ?? value.id
  const numeric = typeof rawId === 'number'
    ? rawId
    : (typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : null)
  return {
    id: numeric !== null && Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null,
    name: typeof value.name === 'string'
      ? value.name
      : (typeof value.username === 'string' ? value.username : null),
    email: typeof value.email === 'string' ? value.email : null,
  }
}

function resolveActor(
  event: H3Event,
  override: AuditOverride,
  action: string,
  response?: any,
): AuditActor {
  let user = (event.context as any).user
  // 登录/初始化成功时，当前用户只出现在响应体里（请求开始时还没有会话）。
  if (!user && action.startsWith('auth.')) {
    const bodyUser = response?.body?.user
    if (bodyUser && typeof bodyUser === 'object') user = bodyUser
  }
  const actor = normalizeActor(user)
  return {
    id: override.actorId !== undefined ? override.actorId : actor.id,
    name: override.actorName !== undefined ? override.actorName : actor.name,
    email: override.actorEmail !== undefined ? override.actorEmail : actor.email,
  }
}

function requestPath(event: H3Event) {
  return (event.path.split('?', 1)[0] ?? '/').replace(/\/+$/, '') || '/'
}

function resolveDescriptor(event: H3Event, override: AuditOverride): AuditDescriptor | null {
  const method = event.node.req.method ?? 'GET'
  const mapped = describeAuditRequest(method, requestPath(event))
  if (!mapped && !override.action) return null

  const targetId = override.targetId !== undefined
    ? (override.targetId === null ? null : String(override.targetId))
    : (mapped?.targetId ?? null)

  return {
    action: override.action ?? mapped!.action,
    targetType: override.targetType !== undefined ? override.targetType : (mapped?.targetType ?? null),
    targetId,
  }
}

function baseMeta(event: H3Event, override: AuditOverride, extra?: Record<string, unknown>) {
  return {
    method: event.node.req.method ?? 'GET',
    path: requestPath(event),
    ...(override.meta ?? {}),
    ...(extra ?? {}),
  }
}

export async function recordAuditEvent(input: {
  actorId?: number | null
  actorName?: string | null
  actorEmail?: string | null
  action: string
  targetType?: string | null
  targetId?: string | number | null
  outcome?: 'success' | 'failure'
  ip?: string | null
  requestId?: string | null
  meta?: Record<string, unknown> | null
}) {
  try {
    await db.insert(tables.auditEvents).values({
      actorId: input.actorId ?? null,
      actorName: input.actorName ?? null,
      actorEmail: input.actorEmail ?? null,
      action: input.action,
      targetType: input.targetType ?? null,
      targetId: input.targetId === null || input.targetId === undefined ? null : String(input.targetId),
      outcome: input.outcome ?? 'success',
      ip: input.ip ?? null,
      requestId: input.requestId ?? null,
      meta: input.meta ?? null,
      createdAt: new Date(),
    })
  } catch (err) {
    // 审计失败不能影响业务响应，但必须留下服务端错误日志。
    log.error('audit.write_failed', {
      action: input.action,
      error: String((err as Error)?.message ?? err),
    })
  }
}

export async function auditSuccessfulRequest(event: H3Event, response?: { body?: unknown }) {
  const override = auditOverride(event)
  if (override.skip) return

  const descriptor = resolveDescriptor(event, override)
  if (!descriptor) return

  const actor = resolveActor(event, override, descriptor.action, response)
  const targetId = descriptor.targetId
    ?? (descriptor.targetType === 'user' && actor.id ? String(actor.id) : null)
  const trace = (event.context as any).trace
  const client = (event.context as any).client

  await recordAuditEvent({
    actorId: actor.id,
    actorName: actor.name,
    actorEmail: actor.email,
    action: descriptor.action,
    targetType: descriptor.targetType,
    targetId,
    outcome: 'success',
    ip: (event.context as any).clientIp ?? client?.ip ?? null,
    requestId: trace?.traceId ?? null,
    meta: baseMeta(event, override, { status: event.node.res.statusCode }),
  })
}

export async function auditFailedRequest(error: any, event: H3Event) {
  if ((event.context as any).auditFailureRecorded) return
  ;(event.context as any).auditFailureRecorded = true

  const override = auditOverride(event)
  if (override.skip) return

  const descriptor = resolveDescriptor(event, override)
  if (!descriptor) return

  const actor = resolveActor(event, override, descriptor.action)
  const targetId = descriptor.targetId
    ?? (descriptor.targetType === 'user' && actor.id ? String(actor.id) : null)
  const trace = (event.context as any).trace
  const client = (event.context as any).client
  const status = Number(error?.statusCode) || 500

  await recordAuditEvent({
    actorId: actor.id,
    actorName: actor.name,
    actorEmail: actor.email,
    action: descriptor.action,
    targetType: descriptor.targetType,
    targetId,
    outcome: 'failure',
    ip: (event.context as any).clientIp ?? client?.ip ?? null,
    requestId: trace?.traceId ?? null,
    meta: baseMeta(event, override, {
      status,
      message: typeof error?.message === 'string' ? error.message.slice(0, 300) : null,
    }),
  })
}
