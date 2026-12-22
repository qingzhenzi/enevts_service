import { randomBytes, randomUUID } from 'node:crypto'
import { and, eq, isNull, sql } from 'drizzle-orm'
import {
  FaceProtocolError,
  FACE_DEFAULT_BURST_MIN_CONSISTENT,
  FACE_DEFAULT_BURST_MIN_FRAMES,
  FACE_IDENTIFY_GROUPS_MAX,
  FACE_NIL_SUBJECT,
  faceSecurityLevelOf,
  generateEnrollCode,
  hashEnrollCode,
  isFrameConsensusSatisfied,
  issueFaceAdminRequest,
  issueFaceTicket,
  normalizeEnrollCode,
  verifyFaceDeletionReceipt,
  verifyFaceResult,
  type FaceFrameMode,
  type FaceResultClaims,
  type FaceSecurityLevel,
} from '~~/shared/face-protocol'
import { getFaceControlConfig, isFaceEnabled, type FaceControlConfig } from './face-config'
import { getAppSettings, normalizeFaceIdentifyGroups, updateAppSettings } from './settings'

export type FaceSubjectStatus = 'pending' | 'active' | 'delete_pending' | 'deleted' | 'failed'

export interface FaceAuditInput {
  personId?: number | null
  subjectId?: string | null
  deviceId?: number | null
  actorId?: number | null
  action: string
  outcome: string
  meta?: Record<string, unknown> | null
}

function token(bytes = 18) {
  return randomBytes(bytes).toString('base64url')
}

const FACE_GROUP_RE = /^[A-Za-z0-9_.:-]{1,64}$/

/** 设备 meta.faceGroup 或控制面默认分组；非法值回退默认，避免任意分组注入 */
export function normalizeFaceGroup(value: unknown, fallback: string) {
  return typeof value === 'string' && FACE_GROUP_RE.test(value.trim())
    ? value.trim()
    : fallback
}

export type FaceDeviceMode = 'verify' | 'identify' | 'both'

/**
 * 设备 meta.faceMode：verify=只允许 1:1，identify=只允许 1:N，both=两者都允许。
 * 未配置或非法值一律回退 fallback（默认 verify，最小权限），避免设备“默认全开”。
 */
export function normalizeFaceMode(value: unknown, fallback: FaceDeviceMode = 'verify'): FaceDeviceMode {
  return value === 'verify' || value === 'identify' || value === 'both'
    ? value
    : fallback
}

/** 设备 meta.securityLevel：非法值回退 fallback（默认 L1，最小权限）；写入票据前统一成大写 */
export function normalizeSecurityLevel(value: unknown, fallback: FaceSecurityLevel = 'L1'): FaceSecurityLevel {
  const text = typeof value === 'string' ? value.trim().toUpperCase() : ''
  return text === 'L1' || text === 'L2' ? text : fallback
}

/** 设备 meta.frameMode：非法值回退 fallback（默认 off，兼容旧终端单帧）；写入票据前统一成小写 */
export function normalizeFrameMode(value: unknown, fallback: FaceFrameMode = 'off'): FaceFrameMode {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  return text === 'off' || text === 'optional' || text === 'required' ? text : fallback
}

/** 设备当前的安全配置；票据签发和回执校验都必须走这里，避免两处口径不一致 */
export function deviceFaceSecurity(device: DevicePrincipal) {
  return {
    level: normalizeSecurityLevel(device.meta?.securityLevel),
  }
}

export interface DeviceFaceFramePolicy {
  mode: FaceFrameMode
  minFrames: number
  minConsistent: number
}

/**
 * 设备当前的多帧策略：meta.frameMode 只决定模式，阈值统一来自控制面 env。
 * 旧设备没有 frameMode 时按 off（单帧）处理，不会因为升级被挡。
 */
export function deviceFaceFrames(
  device: DevicePrincipal,
  config: FaceControlConfig = getFaceControlConfig(),
): DeviceFaceFramePolicy {
  const minFrames = config.burstMinFrames
  return {
    mode: normalizeFrameMode(device.meta?.frameMode),
    minFrames,
    minConsistent: Math.min(config.burstMinConsistent, minFrames),
  }
}

export function maskSubjectId(subjectId: string) {
  if (subjectId.length <= 12) return subjectId
  return `${subjectId.slice(0, 8)}…${subjectId.slice(-4)}`
}

export function toAdminFace(row: Record<string, any> | null | undefined) {
  if (!row) {
    return {
      status: 'none',
      subjectId: null,
      groupId: null,
      consentVersion: null,
      consentNote: null,
      consentAt: null,
      retentionUntil: null,
      enrolledAt: null,
      lastVerifiedAt: null,
      templateVersion: null,
      model: null,
      deletedAt: null,
    }
  }

  return {
    status: row.status,
    subjectId: maskSubjectId(String(row.subjectId)),
    groupId: row.groupId ?? 'default',
    consentVersion: row.consentVersion ?? null,
    consentNote: row.consentNote ?? null,
    consentAt: toIso(row.consentAt),
    retentionUntil: toIso(row.retentionUntil),
    enrolledAt: toIso(row.enrolledAt),
    lastVerifiedAt: toIso(row.lastVerifiedAt),
    templateVersion: row.templateVersion ?? null,
    model: row.model ?? null,
    deletedAt: toIso(row.deletedAt),
  }
}

export async function findFaceSubjectByPersonId(personId: number) {
  const rows = await db
    .select()
    .from(tables.faceSubjects)
    .where(eq(tables.faceSubjects.personId, personId))
    .limit(1)
  return rows[0]
}

export async function findFaceSubjectBySubjectId(subjectId: string) {
  const rows = await db
    .select()
    .from(tables.faceSubjects)
    .where(eq(tables.faceSubjects.subjectId, subjectId))
    .limit(1)
  return rows[0]
}

/** 审计写失败不应掩盖主流程，但必须留下服务端错误日志 */
export async function recordFaceAudit(input: FaceAuditInput) {
  try {
    await db.insert(tables.faceAuditEvents).values({
      personId: input.personId ?? null,
      subjectId: input.subjectId ?? null,
      deviceId: input.deviceId ?? null,
      actorId: input.actorId ?? null,
      action: input.action,
      outcome: input.outcome,
      meta: input.meta ?? null,
      createdAt: new Date(),
    })
  } catch (err) {
    log.error('face.audit.write_failed', {
      action: input.action,
      outcome: input.outcome,
      message: (err as Error).message,
    })
  }
}

function assertFaceUsable(subject: Record<string, any> | undefined | null): asserts subject is Record<string, any> {
  if (!subject || subject.status !== 'active') {
    throw createError({
      statusCode: 404,
      message: '该人员尚未录入人脸或已停用',
      data: { code: 'face_not_enrolled' },
    })
  }
  if (new Date(subject.retentionUntil).getTime() <= Date.now()) {
    throw createError({
      statusCode: 403,
      message: '人脸信息保存期限已到，请重新取得同意后再使用',
      data: { code: 'consent_expired' },
    })
  }
}

export interface CreateFaceEnrollmentInput {
  person: Record<string, any>
  admin: AppUser
  consentVersion: string
  consentNote: string | null
  retentionDays: number
  groupId: string
}

/**
 * 管理员为某人建立/续期人脸同意，并生成一个一次性登记码。
 * 这一步只写控制面数据库，不接触人脸图像；终端拿码去换 enroll 票据。
 */
export async function createFaceEnrollment(input: CreateFaceEnrollmentInput) {
  const config = getFaceControlConfig()

  const now = new Date()
  const retentionUntil = new Date(now.getTime() + input.retentionDays * 86_400_000)
  const existing = await findFaceSubjectByPersonId(input.person.id)

  if (existing?.status === 'delete_pending') {
    throw createError({
      statusCode: 409,
      message: '该人员的人脸正在删除中，请先重试删除',
      data: { code: 'face_delete_pending' },
    })
  }

  const subjectId = existing?.subjectId ?? randomUUID()
  const nextStatus: FaceSubjectStatus = existing?.status === 'active' ? 'active' : 'pending'

  if (existing) {
    await db.update(tables.faceSubjects).set({
      status: nextStatus,
      groupId: input.groupId,
      consentVersion: input.consentVersion,
      consentAt: now,
      consentBy: input.admin.dbId,
      consentNote: input.consentNote,
      retentionUntil,
      deletedAt: null,
      updatedAt: now,
    }).where(eq(tables.faceSubjects.id, existing.id))
  } else {
    await db.insert(tables.faceSubjects).values({
      personId: input.person.id,
      subjectId,
      status: nextStatus,
      groupId: input.groupId,
      consentVersion: input.consentVersion,
      consentAt: now,
      consentBy: input.admin.dbId,
      consentNote: input.consentNote,
      retentionUntil,
      createdAt: now,
      updatedAt: now,
    })
  }

  const code = generateEnrollCode()
  const secret = process.env.NUXT_APP_SECRET
  if (!secret) {
    throw createError({ statusCode: 500, message: 'NUXT_APP_SECRET 未设置，无法生成登记码' })
  }
  const codeHash = hashEnrollCode(secret, code)
  const expiresAt = new Date(now.getTime() + config.enrollCodeTtlSec * 1000)

  await db.insert(tables.faceEnrollCodes).values({
    personId: input.person.id,
    codeHash,
    codePrefix: normalizeEnrollCode(code).slice(0, 4),
    createdBy: input.admin.dbId,
    expiresAt,
    createdAt: now,
  })

  await recordFaceAudit({
    personId: input.person.id,
    subjectId,
    actorId: input.admin.dbId,
    action: existing ? 'consent_renewed' : 'consent_recorded',
    outcome: 'ok',
    meta: {
      consentVersion: input.consentVersion,
      retentionDays: input.retentionDays,
      retentionUntil: retentionUntil.toISOString(),
      groupId: input.groupId,
    },
  })

  return {
    subjectId,
    groupId: input.groupId,
    status: nextStatus,
    code,
    expiresAt: expiresAt.toISOString(),
    retentionUntil: retentionUntil.toISOString(),
    consentVersion: input.consentVersion,
  }
}

interface ChallengeInput {
  config: FaceControlConfig
  person: Record<string, any> | null
  subject: Record<string, any> | null
  device: DevicePrincipal
  purpose: 'enroll' | 'verify' | 'identify'
  groupId: string
  /** 设备级安全配置；缺省按 L1，票据与回执必须一致 */
  level?: FaceSecurityLevel
  /** 多帧 burst/共识策略；缺省 off，票据带上供终端决定采集帧数 */
  frame?: DeviceFaceFramePolicy
  sourceIp: string | null
}

async function createChallenge(input: ChallengeInput) {
  const nowSec = Math.floor(Date.now() / 1000)
  const expiresAt = new Date((nowSec + input.config.ticketTtlSec) * 1000)
  const challengeId = token(18)
  const jti = token(18)
  const nonce = token(24)
  const level = normalizeSecurityLevel(input.level)
  const frameMode = normalizeFrameMode(input.frame?.mode)
  const minFrames = input.frame?.minFrames ?? FACE_DEFAULT_BURST_MIN_FRAMES
  const minConsistent = Math.min(
    input.frame?.minConsistent ?? FACE_DEFAULT_BURST_MIN_CONSISTENT,
    minFrames,
  )

  const subjectId = input.subject?.subjectId ?? null
  const personId = input.person?.id ?? null

  await db.insert(tables.faceChallenges).values({
    challengeId,
    personId,
    subjectId,
    deviceId: input.device.id,
    purpose: input.purpose,
    groupId: input.groupId,
    nonce,
    ticketJti: jti,
    status: 'pending',
    expiresAt,
    createdAt: new Date(nowSec * 1000),
    sourceIp: input.sourceIp,
  })

  const ticket = issueFaceTicket({
    sub: subjectId ?? FACE_NIL_SUBJECT,
    jti,
    purpose: input.purpose,
    challenge: challengeId,
    dev: input.device.publicId,
    group: input.groupId,
    nonce,
    level,
    frameMode,
    minFrames,
    minConsistent,
    iat: nowSec,
    exp: nowSec + input.config.ticketTtlSec,
  }, input.config.ticketPrivateKey, input.config.ticketKid ?? undefined)

  return { ticket, challengeId, expiresAt }
}

/**
 * 终端只用「一次性登记码」换 enroll 票据；人员由登记码所属记录确定。
 * 登记码在控制面消费后即失效；图像不经过控制面。
 */
export async function issueFaceEnrollTicket(input: {
  device: DevicePrincipal
  code: string
  sourceIp?: string | null
}) {
  const config = getFaceControlConfig()
  const secret = process.env.NUXT_APP_SECRET
  if (!secret) {
    throw createError({ statusCode: 500, message: 'NUXT_APP_SECRET 未设置' })
  }

  let codeHash: string
  try {
    codeHash = hashEnrollCode(secret, input.code)
  } catch {
    throw createError({
      statusCode: 422,
      message: '登记码格式无效',
      data: { code: 'invalid_enroll_code' },
    })
  }

  const codeRows = await db
    .select()
    .from(tables.faceEnrollCodes)
    .where(eq(tables.faceEnrollCodes.codeHash, codeHash))
    .limit(1)

  const codeRow = codeRows[0]
  if (!codeRow) {
    throw createError({
      statusCode: 422,
      message: '登记码无效',
      data: { code: 'invalid_enroll_code' },
    })
  }
  if (codeRow.usedAt) {
    throw createError({
      statusCode: 409,
      message: '登记码已被使用',
      data: { code: 'enroll_code_used' },
    })
  }
  if (new Date(codeRow.expiresAt).getTime() <= Date.now()) {
    throw createError({
      statusCode: 410,
      message: '登记码已过期，请让管理员重新生成',
      data: { code: 'enroll_code_expired' },
    })
  }

  const person = await findPersonById(codeRow.personId)
  if (!person) {
    throw createError({
      statusCode: 422,
      message: '人员不存在',
      data: { code: 'unknown_person' },
    })
  }
  if (person.status !== 'active') {
    throw createError({
      statusCode: 422,
      message: '人员已停用或归档',
      data: { code: 'person_inactive' },
    })
  }

  const subject = await findFaceSubjectByPersonId(person.id)
  if (!subject || subject.status === 'deleted' || subject.status === 'delete_pending') {
    throw createError({
      statusCode: 409,
      message: '该人员没有人脸登记任务',
      data: { code: 'face_not_initialized' },
    })
  }

  const consumed = await db
    .update(tables.faceEnrollCodes)
    .set({ usedAt: new Date(), usedByDeviceId: input.device.id })
    .where(and(
      eq(tables.faceEnrollCodes.id, codeRow.id),
      isNull(tables.faceEnrollCodes.usedAt),
    ))
    .returning({ id: tables.faceEnrollCodes.id })

  if (!consumed[0]) {
    throw createError({
      statusCode: 409,
      message: '登记码已被使用',
      data: { code: 'enroll_code_used' },
    })
  }

  const security = deviceFaceSecurity(input.device)
  const frame = deviceFaceFrames(input.device, config)
  const challenge = await createChallenge({
    config,
    person,
    subject,
    device: input.device,
    purpose: 'enroll',
    groupId: normalizeFaceGroup(subject.groupId, config.defaultGroup),
    level: security.level,
    frame,
    sourceIp: input.sourceIp ?? null,
  })

  await recordFaceAudit({
    personId: person.id,
    subjectId: subject.subjectId,
    deviceId: input.device.id,
    action: 'enroll_ticket_issued',
    outcome: 'ok',
    meta: {
      challengeId: challenge.challengeId,
      level: security.level,
      frameMode: frame.mode,
      minFrames: frame.minFrames,
      minConsistent: frame.minConsistent,
    },
  })

  return {
    ticket: challenge.ticket,
    challengeId: challenge.challengeId,
    faceServiceUrl: config.deviceUrl,
    expiresAt: challenge.expiresAt.toISOString(),
    mode: '1:1',
    personId: person.id,
  }
}

/**
 * 终端发起 1:1 验证：先由卡/工号/PIN 定位人员，再拿 verify 票据去人脸服务。
 * 不返回分数，终端只拿到票据。
 */
export async function issueFaceVerifyTicket(input: {
  person: Record<string, any>
  device: DevicePrincipal
  sourceIp?: string | null
}) {
  const config = getFaceControlConfig()
  const subject = await findFaceSubjectByPersonId(input.person.id)
  assertFaceUsable(subject)

  const security = deviceFaceSecurity(input.device)
  const frame = deviceFaceFrames(input.device, config)
  const challenge = await createChallenge({
    config,
    person: input.person,
    subject,
    device: input.device,
    purpose: 'verify',
    groupId: normalizeFaceGroup(subject.groupId, config.defaultGroup),
    level: security.level,
    frame,
    sourceIp: input.sourceIp ?? null,
  })

  return {
    ticket: challenge.ticket,
    challengeId: challenge.challengeId,
    faceServiceUrl: config.deviceUrl,
    expiresAt: challenge.expiresAt.toISOString(),
    mode: '1:1',
  }
}

/**
 * 1:N 识别：终端不先定位人员，直接在一个分组库内检索。
 * 先看设备级 meta.faceMode（verify 直接拒绝），再受全局 FACE_IDENTIFY_ENABLED 约束；
 * 分组来自设备 meta.faceGroup。
 */
export async function issueFaceIdentifyTicket(input: {
  device: DevicePrincipal
  sourceIp?: string | null
}) {
  const security = deviceFaceSecurity(input.device)

  // L2 必须做 1:1（卡/PIN 定位人员），1:N 直接关闭；该判断先于 faceMode 和全局开关，
  // 防止高安全点位被设备级/全局配置“放行”回 1:N。
  if (security.level === 'L2') {
    throw createError({
      statusCode: 403,
      message: 'L2 设备已关闭 1:N 人脸识别，请使用卡/PIN + 1:1 核验',
      data: { code: 'face_identify_disabled_for_l2' },
    })
  }

  // 未配置 faceMode 的设备沿用既有行为（只受全局开关约束），不能因为升级把老设备全部挡掉；
  // 只有显式配置 verify 才在设备级拒绝 1:N，非法值按最小权限（verify）处理。
  const rawMode = input.device.meta?.faceMode
  const faceMode = rawMode === undefined || rawMode === null || rawMode === ''
    ? null
    : normalizeFaceMode(rawMode)
  if (faceMode === 'verify') {
    throw createError({
      statusCode: 403,
      message: '该设备只允许 1:1 人脸核验，未开启 1:N 识别',
      data: { code: 'face_identify_disabled_for_device' },
    })
  }

  const config = getFaceControlConfig()
  const settings = await getAppSettings()
  if (!settings.faceIdentifyEnabled) {
    throw createError({
      statusCode: 503,
      message: '1:N 人脸识别未启用',
      data: { code: 'face_identify_disabled' },
    })
  }

  const groupId = normalizeFaceGroup(input.device.meta?.faceGroup, config.defaultGroup)
  if (settings.faceIdentifyGroups.length && !settings.faceIdentifyGroups.includes(groupId)) {
    throw createError({
      statusCode: 403,
      message: `分组 ${groupId} 不在 1:N 白名单内`,
      data: { code: 'face_identify_group_not_allowed' },
    })
  }
  const frame = deviceFaceFrames(input.device, config)
  const challenge = await createChallenge({
    config,
    person: null,
    subject: null,
    device: input.device,
    purpose: 'identify',
    groupId,
    level: security.level,
    frame,
    sourceIp: input.sourceIp ?? null,
  })

  return {
    ticket: challenge.ticket,
    challengeId: challenge.challengeId,
    groupId,
    faceServiceUrl: config.deviceUrl,
    expiresAt: challenge.expiresAt.toISOString(),
    mode: '1:N',
  }
}

function mapProtocolError(err: unknown): never {
  log.warn('face.result.invalid', {
    code: err instanceof FaceProtocolError ? err.code : 'unknown',
    message: err instanceof Error ? err.message : String(err),
  })
  throw createError({
    statusCode: 401,
    message: '人脸回执无效',
    data: { code: 'invalid_face_receipt' },
  })
}

/**
 * 消费终端交回的回执。
 *
 * 控制面只信人脸服务的签名：验签 → 匹配 challenge → 原子消费 → 检查人员/同意状态。
 * 同一回执重复提交、跨设备挪用、过期都会被拒绝。
 */
export async function consumeFaceReceipt(input: {
  device: DevicePrincipal
  receipt: string
  expectedPurpose?: 'enroll' | 'verify' | 'identify'
}) {
  const config = getFaceControlConfig()

  let claims: FaceResultClaims
  try {
    claims = verifyFaceResult(input.receipt, config.resultPublicKey, {
      kid: config.resultKid ?? undefined,
    })
  } catch (err) {
    mapProtocolError(err)
  }

  // 设备“当前”安全配置：票据签发后管理员可能改过 meta，回执必须与当前配置一致。
  const security = deviceFaceSecurity(input.device)
  const frame = deviceFaceFrames(input.device, config)
  const receiptLevel = faceSecurityLevelOf(claims)
  // 审计统一记录 level 和帧统计。
  const securityMeta = {
    level: security.level,
    frameMode: frame.mode,
    frameCount: claims.frameCount ?? null,
    consistentFrames: claims.consistentFrames ?? null,
    consensus: claims.consensus ?? null,
  }

  const rows = await db
    .select()
    .from(tables.faceChallenges)
    .where(and(
      eq(tables.faceChallenges.challengeId, claims.challenge),
      eq(tables.faceChallenges.ticketJti, claims.jti),
    ))
    .limit(1)

  const challenge = rows[0]
  if (!challenge) {
    throw createError({
      statusCode: 404,
      message: '验证挑战不存在',
      data: { code: 'unknown_challenge' },
    })
  }

  const identify = claims.purpose === 'identify'
  if (input.expectedPurpose && claims.purpose !== input.expectedPurpose) {
    throw createError({
      statusCode: 400,
      message: '回执用途与端点不匹配',
      data: { code: 'face_purpose_mismatch' },
    })
  }
  const groupMatches = (claims.group ?? 'default') === (challenge.groupId ?? 'default')
  const bindingOk = challenge.deviceId === input.device.id
    && challenge.purpose === claims.purpose
    && claims.dev === input.device.publicId
    && claims.nonce === challenge.nonce
    && groupMatches
    && (identify || challenge.subjectId === claims.sub)

  if (!bindingOk) {
    await recordFaceAudit({
      personId: challenge.personId ?? null,
      subjectId: challenge.subjectId ?? null,
      deviceId: input.device.id,
      action: 'result_rejected',
      outcome: 'binding_mismatch',
      meta: {
        ...(identify ? { group: claims.group } : {}),
        ...securityMeta,
      },
    })
    throw createError({
      statusCode: 403,
      message: '回执与本次验证不匹配',
      data: { code: 'face_receipt_mismatch' },
    })
  }

  // 回执的 level 必须与设备当前 meta 一致：防止 L1 回执被拿到 L2 设备上使用，
  // 也防止设备从 L2 降级后继续消费 L2 回执。
  if (receiptLevel !== security.level) {
    await recordFaceAudit({
      personId: challenge.personId ?? null,
      subjectId: challenge.subjectId ?? null,
      deviceId: input.device.id,
      action: 'result_rejected',
      outcome: 'security_mismatch',
      meta: {
        ...securityMeta,
        receiptLevel,
      },
    })
    throw createError({
      statusCode: 403,
      message: '回执的安全等级与设备当前配置不一致',
      data: { code: 'face_security_mismatch' },
    })
  }

  if (challenge.status === 'consumed') {
    throw createError({
      statusCode: 409,
      message: '该验证回执已被使用',
      data: { code: 'challenge_used' },
    })
  }
  if (challenge.status !== 'pending') {
    throw createError({
      statusCode: 410,
      message: '该验证挑战已失效',
      data: { code: 'challenge_expired' },
    })
  }
  if (new Date(challenge.expiresAt).getTime() <= Date.now()) {
    await db.update(tables.faceChallenges)
      .set({ status: 'expired' })
      .where(and(
        eq(tables.faceChallenges.id, challenge.id),
        eq(tables.faceChallenges.status, 'pending'),
      ))
    throw createError({
      statusCode: 410,
      message: '验证挑战已过期',
      data: { code: 'challenge_expired' },
    })
  }

  // 活体是安全门禁，必须先于“正向结果”的帧共识检查；否则 no_match/活体失败
  // 会被误报成 frame_consensus_required，且挑战已经被消费。
  if (security.level === 'L2' && claims.liveness !== true) {
    await recordFaceAudit({
      personId: challenge.personId ?? null,
      subjectId: challenge.subjectId ?? null,
      deviceId: input.device.id,
      action: claims.purpose,
      outcome: 'liveness_failed',
      meta: securityMeta,
    })
    throw createError({
      statusCode: 403,
      message: 'L2 要求活体通过',
      data: { code: 'liveness_required' },
    })
  }
  const positiveOutcome = claims.outcome === 'match'
    || claims.outcome === 'identified'
    || claims.outcome === 'enrolled'
  // 帧共识只约束正向结果；no_match/liveness 失败必须作为正常否定结果返回，
  // 不能变成 403，否则终端会误以为需要重采而不是走卡/PIN。
  if (positiveOutcome) {
    const frameOk = isFrameConsensusSatisfied({
      mode: frame.mode,
      minFrames: frame.minFrames,
      minConsistent: frame.minConsistent,
      frameCount: claims.frameCount,
      consistentFrames: claims.consistentFrames,
      consensus: claims.consensus,
    })
    if (!frameOk) {
      await recordFaceAudit({
        personId: challenge.personId ?? null,
        subjectId: challenge.subjectId ?? null,
        deviceId: input.device.id,
        action: 'result_rejected',
        outcome: 'frame_consensus_required',
        meta: securityMeta,
      })
      throw createError({
        statusCode: 403,
        message: frame.mode === 'required'
          ? `该设备要求至少 ${frame.minFrames} 帧且 ${frame.minConsistent} 帧一致的多帧共识`
          : '多帧回执未通过一致性校验',
        data: { code: 'frame_consensus_required' },
      })
    }
  }

  const consumed = await db
    .update(tables.faceChallenges)
    .set({
      status: 'consumed',
      consumedAt: new Date(),
      decision: claims.outcome,
    })
    .where(and(
      eq(tables.faceChallenges.id, challenge.id),
      eq(tables.faceChallenges.status, 'pending'),
    ))
    .returning({ id: tables.faceChallenges.id })

  if (!consumed[0]) {
    throw createError({
      statusCode: 409,
      message: '该验证回执已被使用',
      data: { code: 'challenge_used' },
    })
  }

  const subject = identify ? null : await findFaceSubjectBySubjectId(claims.sub)
  const person = challenge.personId ? await findPersonById(challenge.personId) : null

  if (claims.purpose === 'enroll') {
    if (claims.outcome !== 'enrolled' || claims.liveness !== true) {
      await recordFaceAudit({
        personId: challenge.personId ?? null,
        subjectId: claims.sub,
        deviceId: input.device.id,
        action: 'enroll',
        outcome: 'failed',
        meta: { outcome: claims.outcome, liveness: claims.liveness, ...securityMeta },
      })
      throw createError({
        statusCode: 422,
        message: '人脸登记未完成或活体未通过',
        data: { code: 'face_enroll_failed' },
      })
    }
    if (!subject
      || subject.status === 'deleted'
      || subject.status === 'delete_pending'
      || !person
      || person.status !== 'active') {
      await recordFaceAudit({
        personId: challenge.personId ?? null,
        subjectId: claims.sub,
        deviceId: input.device.id,
        action: 'enroll',
        outcome: 'denied',
        meta: securityMeta,
      })
      throw createError({
        statusCode: 409,
        message: '该人员的人脸登记已被取消',
        data: { code: 'face_not_initialized' },
      })
    }

    await db.update(tables.faceSubjects).set({
      status: 'active',
      groupId: normalizeFaceGroup(claims.group, subject.groupId ?? 'default'),
      enrolledAt: new Date(),
      templateVersion: claims.templateVersion ?? null,
      model: claims.model ?? null,
      deletedAt: null,
      updatedAt: new Date(),
    }).where(eq(tables.faceSubjects.id, subject.id))

    await recordFaceAudit({
      personId: challenge.personId ?? null,
      subjectId: claims.sub,
      deviceId: input.device.id,
      action: 'enroll',
      outcome: 'enrolled',
      meta: {
        model: claims.model ?? null,
        templateVersion: claims.templateVersion ?? null,
        group: claims.group ?? null,
        ...securityMeta,
      },
    })

    return {
      ok: true,
      enrolled: true,
      verified: false,
      decision: 'enrolled',
      person: person ? { uid: person.uid, name: person.name } : null,
    }
  }

  if (identify) {
    if (claims.outcome === 'identified' && claims.liveness !== true) {
      await recordFaceAudit({
        personId: null,
        subjectId: null,
        deviceId: input.device.id,
        action: 'identify',
        outcome: 'liveness_failed',
        meta: { group: challenge.groupId ?? null, ...securityMeta },
      })
      return { ok: true, verified: false, decision: 'no_match' }
    }

    const best = claims.matches?.[0]

    if (!best) {
      await recordFaceAudit({
        personId: null,
        subjectId: null,
        deviceId: input.device.id,
        action: 'identify',
        outcome: 'no_match',
        meta: { group: challenge.groupId ?? null, ...securityMeta },
      })
      return { ok: true, verified: false, decision: 'no_match' }
    }

    const matchedSubject = await findFaceSubjectBySubjectId(best.sub)
    const matchedPerson = matchedSubject ? await findPersonById(matchedSubject.personId) : null
    const sameGroup = (matchedSubject?.groupId ?? 'default') === (challenge.groupId ?? 'default')
    const usable = Boolean(
      matchedSubject
      && matchedSubject.status === 'active'
      && matchedPerson
      && matchedPerson.status === 'active'
      && sameGroup
      && new Date(matchedSubject.retentionUntil).getTime() > Date.now(),
    )

    if (!usable || !matchedSubject || !matchedPerson) {
      await recordFaceAudit({
        personId: matchedPerson?.id ?? null,
        subjectId: best.sub,
        deviceId: input.device.id,
        action: 'identify',
        outcome: 'denied',
        meta: { group: challenge.groupId ?? null, ...securityMeta },
      })
      // 不区分“没匹配到”和“匹配到但已停用”，避免成为人员状态探测接口
      return { ok: true, verified: false, decision: 'no_match' }
    }

    await db.update(tables.faceSubjects)
      .set({ lastVerifiedAt: new Date(), updatedAt: new Date() })
      .where(eq(tables.faceSubjects.id, matchedSubject.id))

    await recordFaceAudit({
      personId: matchedPerson.id,
      subjectId: best.sub,
      deviceId: input.device.id,
      action: 'identify',
      outcome: 'identified',
      meta: { group: challenge.groupId ?? null, ...securityMeta },
    })

    return {
      ok: true,
      verified: true,
      decision: 'identified',
      person: { uid: matchedPerson.uid, name: matchedPerson.name },
      // 内部字段：仅供联动引擎定位挑战/人员，路由返回终端前必须剥离（下划线双前缀）
      __challengeId: challenge.challengeId,
      __personId: matchedPerson.id,
    }
  }

  if (!subject || subject.status !== 'active' || !person || person.status !== 'active') {
    await recordFaceAudit({
      personId: challenge.personId ?? null,
      subjectId: claims.sub,
      deviceId: input.device.id,
      action: 'verify',
      outcome: 'denied',
      meta: securityMeta,
    })
    throw createError({
      statusCode: 409,
      message: '人员或人脸模板已停用',
      data: { code: 'face_not_enrolled' },
    })
  }

  if (new Date(subject.retentionUntil).getTime() <= Date.now()) {
    throw createError({
      statusCode: 403,
      message: '人脸信息保存期限已到',
      data: { code: 'consent_expired' },
    })
  }

  const verified = claims.outcome === 'match' && claims.liveness === true

  if (verified) {
    await db.update(tables.faceSubjects)
      .set({ lastVerifiedAt: new Date(), updatedAt: new Date() })
      .where(eq(tables.faceSubjects.id, subject.id))
  }

  await recordFaceAudit({
    personId: challenge.personId ?? null,
    subjectId: claims.sub,
    deviceId: input.device.id,
    action: 'verify',
    outcome: verified ? 'match' : 'no_match',
    meta: {
      liveness: claims.liveness,
      model: claims.model ?? null,
      templateVersion: claims.templateVersion ?? null,
      ...securityMeta,
    },
  })

  return {
    ok: true,
    verified,
    decision: claims.outcome,
    person: { uid: person.uid, name: person.name },
    // 内部字段：仅供联动引擎定位挑战/人员，路由返回终端前必须剥离（下划线双前缀）
    __challengeId: challenge.challengeId,
    __personId: challenge.personId ?? person.id,
  }
}

/**
 * 删除人脸：控制面签一条 admin_delete 请求给人脸服务，人脸服务删除后签回执。
 * 删除是跨服务操作，网络失败时保留 delete_pending，管理员可安全重试。
 */
export async function deleteFaceSubject(input: {
  person: Record<string, any>
  admin: AppUser
}) {
  const config = getFaceControlConfig()
  const subject = await findFaceSubjectByPersonId(input.person.id)
  if (!subject) {
    throw createError({
      statusCode: 404,
      message: '该人员没有人脸登记',
      data: { code: 'face_not_enrolled' },
    })
  }

  if (subject.status === 'deleted') {
    return { deleted: true, already: true, deletedAt: toIso(subject.deletedAt) }
  }

  await db.update(tables.faceSubjects)
    .set({ status: 'delete_pending', updatedAt: new Date() })
    .where(eq(tables.faceSubjects.id, subject.id))

  const nowSec = Math.floor(Date.now() / 1000)
  const jti = token(18)
  const requestToken = issueFaceAdminRequest({
    sub: subject.subjectId,
    jti,
    purpose: 'admin_delete',
    iat: nowSec,
    exp: nowSec + 60,
  }, config.ticketPrivateKey, config.ticketKid ?? undefined)

  let response: Response
  try {
    response = await fetch(`${config.serviceUrl}/v1/admin/delete`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${requestToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    })
  } catch (err) {
    log.error('face.delete.unreachable', {
      personId: input.person.id,
      message: (err as Error).message,
    })
    throw createError({
      statusCode: 502,
      message: '人脸服务不可达，删除未确认，请稍后重试',
      data: { code: 'face_service_unavailable' },
    })
  }

  let body: any = null
  try {
    body = await response.json()
  } catch {
    body = null
  }

  if (!response.ok || !body?.receipt) {
    log.error('face.delete.rejected', {
      personId: input.person.id,
      status: response.status,
      code: body?.error?.code ?? null,
    })
    throw createError({
      statusCode: 502,
      message: '人脸服务未确认删除，请稍后重试',
      data: { code: 'face_delete_failed' },
    })
  }

  try {
    const deletionClaims = verifyFaceDeletionReceipt(String(body.receipt), config.resultPublicKey, {
      kid: config.resultKid ?? undefined,
    })
    if (deletionClaims.sub !== subject.subjectId || deletionClaims.jti !== jti) {
      throw new FaceProtocolError('bad_receipt', '删除回执与请求不匹配')
    }
  } catch (err) {
    log.error('face.delete.bad_receipt', {
      personId: input.person.id,
      message: (err as Error).message,
    })
    throw createError({
      statusCode: 502,
      message: '人脸服务删除回执无效',
      data: { code: 'face_delete_failed' },
    })
  }

  const deletedAt = new Date()
  await db.update(tables.faceSubjects).set({
    status: 'deleted',
    deletedAt,
    updatedAt: deletedAt,
  }).where(eq(tables.faceSubjects.id, subject.id))

  await recordFaceAudit({
    personId: input.person.id,
    subjectId: subject.subjectId,
    actorId: input.admin.dbId,
    action: 'delete',
    outcome: 'deleted',
  })

  return { deleted: true, already: false, deletedAt: deletedAt.toISOString() }
}

export async function getFaceServiceStatus() {
  if (!isFaceEnabled()) {
    return { enabled: false }
  }

  const counts = await db
    .select({ status: tables.faceSubjects.status, count: sql<number>`count(*)` })
    .from(tables.faceSubjects)
    .groupBy(tables.faceSubjects.status)

  const byStatus: Record<string, number> = {}
  for (const row of counts) byStatus[row.status] = Number(row.count)

  let config: FaceControlConfig
  try {
    config = getFaceControlConfig()
  } catch {
    return {
      enabled: true,
      configured: false,
      reachable: false,
      identifyEnabled: false,
      counts: byStatus,
      error: '环境变量未配置完整',
    }
  }

  let health: any = null
  let reachable = false
  try {
    const response = await fetch(`${config.serviceUrl}/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (response.ok) {
      health = await response.json()
      reachable = health?.ok === true
    }
  } catch {
    reachable = false
  }

  const settings = await getAppSettings()

  return {
    enabled: true,
    configured: true,
    reachable,
    serviceUrl: config.serviceUrl,
    deviceUrl: config.deviceUrl,
    identifyControlEnabled: settings.faceIdentifyEnabled,
    identifyServiceEnabled: health?.identifyEnabled === true,
    identifyEnabled: settings.faceIdentifyEnabled && health?.identifyEnabled === true,
    identifyGroups: Array.isArray(health?.identifyGroups) ? health.identifyGroups : [],
    defaultGroup: config.defaultGroup,
    ticketKid: config.ticketKid,
    resultKid: config.resultKid,
    provider: health?.provider ?? null,
    version: health?.version ?? null,
    counts: byStatus,
  }
}

export interface FaceServiceResources {
  cpuPercent: number
  cpuMaxPercent: number | null
  rssBytes: number
  rssMaxBytes: number | null
  engine: {
    cpuPercent: number
    cpuMaxPercent: number | null
    rssBytes: number
    rssMaxBytes: number | null
  } | null
  totalCpuPercent: number
  totalCpuMaxPercent: number | null
  totalMemBytes: number
}

/** 人脸服务 + 人脸引擎资源占用（/health 最近 30 秒窗口汇总：平均 + 峰值）；不可达/未启用返回 null */
export async function faceResources(): Promise<FaceServiceResources | null> {
  if (!isFaceEnabled()) return null

  let config: FaceControlConfig
  try {
    config = getFaceControlConfig()
  } catch {
    return null
  }

  try {
    const response = await fetch(`${config.serviceUrl}/health`, {
      signal: AbortSignal.timeout(2_000),
    })
    if (!response.ok) return null
    const health: any = await response.json()
    const raw = health?.resources
    if (!raw || typeof raw.cpuPercent !== 'number') return null
    const num = (v: any) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const engineRaw = raw.engine
    return {
      cpuPercent: raw.cpuPercent,
      cpuMaxPercent: num(raw.cpuMaxPercent),
      rssBytes: typeof raw.rssBytes === 'number' ? raw.rssBytes : 0,
      rssMaxBytes: num(raw.rssMaxBytes),
      engine: engineRaw && typeof engineRaw.cpuPercent === 'number'
        ? {
            cpuPercent: engineRaw.cpuPercent,
            cpuMaxPercent: num(engineRaw.cpuMaxPercent),
            rssBytes: typeof engineRaw.rssBytes === 'number' ? engineRaw.rssBytes : 0,
            rssMaxBytes: num(engineRaw.rssMaxBytes),
          }
        : null,
      totalCpuPercent: typeof raw.totalCpuPercent === 'number'
        ? raw.totalCpuPercent
        : raw.cpuPercent + (typeof engineRaw?.cpuPercent === 'number' ? engineRaw.cpuPercent : 0),
      totalCpuMaxPercent: num(raw.totalCpuMaxPercent),
      totalMemBytes: typeof raw.totalMemBytes === 'number'
        ? raw.totalMemBytes
        : (typeof raw.rssBytes === 'number' ? raw.rssBytes : 0) + (typeof engineRaw?.rssBytes === 'number' ? engineRaw.rssBytes : 0),
    }
  } catch {
    return null
  }
}

/**
 * 人脸验证/识别统计（概览页运行分析用）：以 admin_stats 票据向人脸服务索要
 * since（秒级时间戳）以来的聚合：按动作的成功/失败/重复次数、失败原因分布、每设备拆分。
 * 人脸服务不可达时返回 reachable=false 与全零结构，页面照常降级展示。
 */
export async function getFaceServiceVerifyStats(sinceSec: number) {
  const empty = {
    reachable: false,
    actions: {} as Record<string, { success: number, failure: number, duplicates: number, total: number }>,
    byReason: [] as Array<{ action: string, reason: string, count: number }>,
    byDevice: [] as Array<{ deviceRef: string | null, action: string, success: number, failure: number, duplicates: number }>,
  }
  if (!isFaceEnabled()) return empty

  let config: FaceControlConfig
  try {
    config = getFaceControlConfig()
  } catch {
    return empty
  }

  const nowSec = Math.floor(Date.now() / 1000)
  const requestToken = issueFaceAdminRequest({
    sub: 'stats',
    jti: token(18),
    purpose: 'admin_stats',
    iat: nowSec,
    exp: nowSec + 60,
  }, config.ticketPrivateKey, config.ticketKid ?? undefined)

  try {
    const response = await fetch(`${config.serviceUrl}/v1/admin/stats?since=${Math.floor(sinceSec)}`, {
      headers: { authorization: `Bearer ${requestToken}` },
      signal: AbortSignal.timeout(3_000),
    })
    if (!response.ok) return empty
    const body: any = await response.json()
    const verifyStats = body?.verifyStats
    if (!verifyStats || body?.ok !== true) return empty
    return {
      reachable: true,
      actions: verifyStats.actions ?? {},
      byReason: Array.isArray(verifyStats.byReason) ? verifyStats.byReason : [],
      byDevice: Array.isArray(verifyStats.byDevice) ? verifyStats.byDevice : [],
    }
  } catch {
    return empty
  }
}

/**
 * 网页设置 1:N 开关/白名单。
 *
 * 先把配置用控制面票据私钥签成 admin_config 请求推给人脸服务（运行时立即生效并持久化），
 * 成功后才写回控制面 app_settings。这样两边不会出现“网页显示已开、人脸服务仍关闭”，
 * 推送失败时也不留下只改了一半的状态。
 */
export async function updateFaceIdentifyConfig(input: {
  enabled: boolean
  groups: unknown
  admin: AppUser
}) {
  const config = getFaceControlConfig()

  if (typeof input.enabled !== 'boolean') {
    throw createError({
      statusCode: 400,
      message: 'enabled 必须是布尔值',
      data: { code: 'bad_face_identify_config' },
    })
  }

  const rawGroups = input.groups === undefined || input.groups === null ? [] : input.groups
  if (!Array.isArray(rawGroups)) {
    throw createError({
      statusCode: 400,
      message: 'groups 必须是字符串数组',
      data: { code: 'bad_face_identify_config' },
    })
  }
  const trimmed: string[] = []
  for (const value of rawGroups) {
    if (typeof value !== 'string' || !FACE_GROUP_RE.test(value.trim())) {
      throw createError({
        statusCode: 400,
        message: 'groups 包含非法分组名（只允许字母、数字及 _. :-，最长 64）',
        data: { code: 'bad_face_identify_config' },
      })
    }
    trimmed.push(value.trim())
  }
  const groups = normalizeFaceIdentifyGroups(trimmed)
  if (groups.length > FACE_IDENTIFY_GROUPS_MAX) {
    throw createError({
      statusCode: 400,
      message: `groups 最多 ${FACE_IDENTIFY_GROUPS_MAX} 个`,
      data: { code: 'bad_face_identify_config' },
    })
  }

  const nowSec = Math.floor(Date.now() / 1000)
  const requestToken = issueFaceAdminRequest({
    sub: 'config',
    jti: token(18),
    purpose: 'admin_config',
    identify: { enabled: input.enabled, groups },
    iat: nowSec,
    exp: nowSec + 60,
  }, config.ticketPrivateKey, config.ticketKid ?? undefined)

  let response: Response
  try {
    response = await fetch(`${config.serviceUrl}/v1/admin/identify-config`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${requestToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(config.requestTimeoutMs),
    })
  } catch (err) {
    log.error('face.identify_config.unreachable', { message: (err as Error).message })
    throw createError({
      statusCode: 502,
      message: '人脸服务不可达，1:N 设置未保存，请稍后重试',
      data: { code: 'face_service_unavailable' },
    })
  }

  let body: any = null
  try {
    body = await response.json()
  } catch {
    body = null
  }

  const groupsMatch = Array.isArray(body?.identifyGroups)
    && body.identifyGroups.length === groups.length
    && body.identifyGroups.every((item: unknown, index: number) => item === groups[index])

  if (!response.ok || body?.identifyEnabled !== input.enabled || !groupsMatch) {
    log.error('face.identify_config.rejected', {
      status: response.status,
      code: body?.error?.code ?? null,
    })
    throw createError({
      statusCode: 502,
      message: '人脸服务未确认 1:N 设置，请稍后重试',
      data: { code: 'face_identify_config_failed' },
    })
  }

  await updateAppSettings({
    faceIdentifyEnabled: input.enabled,
    faceIdentifyGroups: groups,
  }, input.admin.dbId)

  await recordFaceAudit({
    actorId: input.admin.dbId,
    action: 'identify_config',
    outcome: input.enabled ? 'enabled' : 'disabled',
    meta: { identifyEnabled: input.enabled, identifyGroups: groups },
  })

  return { enabled: input.enabled, groups }
}
