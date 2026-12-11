/**
 * 设备下行 WebSocket Hub（P0，设计 §7.3）。
 *
 * 职责：
 * - 维护 `Map<deviceId, 已鉴权连接>`；首帧 hello 复用设备令牌 + HMAC（METHOD=WS、PATH=/api/device/ws、
 *   bodyHash=空串 sha256），3s 未 hello 直接关闭；
 * - `request(deviceId, command, timeoutMs)`：发 command，按 actionId 同步等 ack（门锁开锁走这里）；
 * - `send(deviceId, command)`：灯/音响/屏的异步投递，不阻塞回执；
 * - ack 归属校验：必须来自该设备已鉴权连接，且 actionId 在该设备 in-flight 表里；
 * - 每台设备同时只允许一个 in-flight 请求（门锁串行），后来的排队、到 expiresAt 直接作废；
 * - 应用层 ping/pong 20s；断线清理 in-flight，让等待者失败/超时。
 *
 * 单实例限制：连接只在一个 Nitro 进程里，多实例需要共享注册表/粘性路由（P2 与 MQTT 一起做）。
 */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { and, eq, gt, isNull, or } from 'drizzle-orm'
import type { DeviceTransport } from '../../../shared/automation'
import { db, tables } from '../db'
import { decryptDeviceSecret } from '../crypto'
import { verifyDeviceSignature } from '../device-signature'
import { consumeRateLimit } from '../ratelimit'
import { log } from '../trace'

const WS_PATH = '/api/device/ws'
const HELLO_TIMEOUT_MS = clampNumber(Number(process.env.AUTOMATION_WS_HELLO_TIMEOUT_MS), 1_000, 10_000, 3_000)
const PING_INTERVAL_MS = clampNumber(Number(process.env.AUTOMATION_WS_PING_INTERVAL_MS), 5_000, 120_000, 20_000)
const MAX_BUFFERED_BYTES = 512 * 1024
const MAX_STATE_BYTES = 8 * 1024

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.floor(value)))
}

export type WsRequestErrorCode =
  | 'offline'
  | 'timeout'
  | 'expired'
  | 'closed'
  | 'send_failed'
  | 'backpressure'
  | 'unsupported'

export class WsRequestError extends Error {
  readonly code: WsRequestErrorCode

  constructor(code: WsRequestErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'WsRequestError'
    this.code = code
  }
}

/** 只依赖用到的 crossws Peer 能力，避免直接依赖 crossws 包类型 */
export interface WsPeerLike {
  id?: string
  remoteAddress?: string
  send(data: string | Uint8Array): unknown
  close(code?: number, reason?: string): void
  terminate?(): void
  websocket?: { readyState?: number; bufferedAmount?: number }
}

/** 服务端 → 设备的 command 帧（门锁据此校验 sig / expiresAt / actionId 去重） */
export interface OutboundCommand {
  /** 即 actionId；全局唯一，设备按它去重 */
  id: string
  /** 动作类型，如 door.unlock / lamp.set */
  type: string
  deviceId: number
  params?: Record<string, unknown>
  issuedAt: string
  expiresAt: string
  traceId?: string | null
  requireAck?: boolean
  /** 门锁必填：HMAC(deviceSecret, "{id}\n{type}\n{expiresAt}") */
  sig?: string
}

export interface CommandAck {
  id: string
  ok: boolean
  at?: string
  durationMs?: number
  result?: unknown
  error?: string | null
}

export interface SendHandlers {
  /** ack 到达；late=true 表示已过等待窗口的迟到 ack */
  onAck?: (ack: CommandAck, meta: { late: boolean }) => void
  onTimeout?: () => void
}

interface Inflight {
  actionId: string
  command: OutboundCommand
  resolve?: (ack: CommandAck) => void
  reject?: (err: WsRequestError) => void
  onAck?: (ack: CommandAck, meta: { late: boolean }) => void
  onTimeout?: () => void
  onLateAck?: (ack: CommandAck) => void
  settled: boolean
  timeoutFired: boolean
  lateDelivered: boolean
  timer?: ReturnType<typeof setTimeout>
  cleanupTimer?: ReturnType<typeof setTimeout>
}

interface Connection {
  deviceId: number
  publicId: string
  peer: WsPeerLike
  peerId: string
  connectedAt: number
  lastActivityAt: number
  pingTimer?: ReturnType<typeof setInterval>
  inflight: Map<string, Inflight>
}

interface HelloDevice {
  id: number
  publicId: string
  name: string
  heartbeatIntervalSec: number
}

type JsonRecord = Record<string, unknown>

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function peerIdOf(peer: WsPeerLike): string {
  return peer.id || `peer_${randomUUID()}`
}

function safeClose(peer: WsPeerLike, code: number, reason: string) {
  try {
    peer.close(code, reason)
  } catch {
    try {
      peer.terminate?.()
    } catch {
      // ignore
    }
  }
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** 门锁指令签名：防中间人/伪造注入（设计 §7.3） */
export function buildCommandSignature(
  secret: string,
  command: { id: string; type: string; expiresAt: string },
): string {
  return createHmac('sha256', secret)
    .update(`${command.id}\n${command.type}\n${command.expiresAt}`, 'utf8')
    .digest('hex')
}

function presenceMetaPatch(existing: unknown, patch: JsonRecord): JsonRecord {
  const meta = isRecord(existing) ? existing : {}
  return { ...meta, ...patch }
}

class WsHub {
  private byDevice = new Map<number, Connection>()
  private peerToDevice = new Map<string, number>()
  private helloTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private deviceQueues = new Map<number, Promise<void>>()

  /** WS 路由在连接建立时调用：只登记 hello 超时，不算已鉴权 */
  onOpen(peer: WsPeerLike) {
    const peerId = peerIdOf(peer)
    const timer = setTimeout(() => {
      this.helloTimers.delete(peerId)
      if (this.peerToDevice.has(peerId)) return
      log.warn('automation.ws.hello_timeout', { peerId })
      safeClose(peer, 4001, 'hello timeout')
    }, HELLO_TIMEOUT_MS)
    timer.unref?.()
    this.helloTimers.set(peerId, timer)
  }

  /** WS 路由在连接关闭时调用 */
  onClose(peer: WsPeerLike) {
    const peerId = peerIdOf(peer)
    const timer = this.helloTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this.helloTimers.delete(peerId)
    }

    const deviceId = this.peerToDevice.get(peerId)
    if (deviceId === undefined) return
    const conn = this.byDevice.get(deviceId)
    if (conn && conn.peerId !== peerId) return
    this.dropConnection(deviceId, 'socket_closed')
  }

  /** 处理设备上行文本帧；返回是否被识别 */
  async handleMessage(peer: WsPeerLike, text: string): Promise<boolean> {
    let frame: JsonRecord | null = null
    try {
      const parsed = JSON.parse(text)
      frame = isRecord(parsed) ? parsed : null
    } catch {
      frame = null
    }
    if (!frame || typeof frame.type !== 'string') {
      log.warn('automation.ws.invalid_frame', { peerId: peerIdOf(peer) })
      return false
    }

    const conn = this.connectionForPeer(peer)
    if (conn) conn.lastActivityAt = Date.now()

    switch (frame.type) {
      case 'hello':
        await this.handleHello(peer, frame)
        return true
      case 'ack':
        this.handleAck(peer, frame)
        return true
      case 'state':
        await this.handleState(peer, frame)
        return true
      case 'ping':
        try {
          peer.send(JSON.stringify({ type: 'pong', at: new Date().toISOString() }))
        } catch {
          // 连接可能已断，close 会清理
        }
        return true
      case 'pong':
        return true
      default:
        log.warn('automation.ws.unknown_frame', { peerId: peerIdOf(peer), frameType: frame.type })
        return false
    }
  }

  isOnline(deviceId: number): boolean {
    const conn = this.byDevice.get(deviceId)
    if (!conn) return false
    const readyState = conn.peer.websocket?.readyState
    if (typeof readyState === 'number' && readyState !== 1) return false
    return true
  }

  connectedDeviceIds(): number[] {
    return [...this.byDevice.keys()]
  }

  /**
   * 同步请求/响应：门锁开锁用。每设备串行，排队到 expiresAt 直接作废。
   * @throws WsRequestError
   */
  async request(
    deviceId: number,
    command: OutboundCommand,
    timeoutMs: number,
    options: { onLateAck?: (ack: CommandAck) => void } = {},
  ): Promise<CommandAck> {
    const run = async (): Promise<CommandAck> => {
      if (Date.parse(command.expiresAt) <= Date.now()) {
        throw new WsRequestError('expired', 'command already expired')
      }
      const conn = this.byDevice.get(deviceId)
      if (!conn || !this.isOnline(deviceId)) {
        throw new WsRequestError('offline', 'device ws offline')
      }

      return new Promise<CommandAck>((resolve, reject) => {
        const entry: Inflight = {
          actionId: command.id,
          command,
          resolve,
          reject,
          onLateAck: options.onLateAck,
          settled: false,
          timeoutFired: false,
          lateDelivered: false,
        }
        this.trackInflight(conn, entry)

        const timeout = clampNumber(Number(timeoutMs), 100, 60_000, 2_500)
        entry.timer = setTimeout(() => {
          if (entry.settled) return
          entry.settled = true
          entry.timeoutFired = true
          entry.timer = undefined
          reject(new WsRequestError('timeout', 'ack timeout'))
          // 迟到 ack 仍要在 TTL 内更新后台状态，所以先保留 in-flight 条目
          this.scheduleInflightCleanup(conn, entry)
        }, timeout)
        entry.timer.unref?.()

        try {
          this.sendFrame(conn, this.commandFrame(command))
        } catch (err) {
          entry.settled = true
          clearTimeout(entry.timer)
          entry.timer = undefined
          conn.inflight.delete(entry.actionId)
          reject(err instanceof WsRequestError ? err : new WsRequestError('send_failed', String(err)))
        }
      })
    }

    return this.withDeviceLock(deviceId, run)
  }

  /**
   * 异步投递：灯/音响/屏用。立即返回，ack/超时通过回调通知，不阻塞回执。
   * @throws WsRequestError（离线/背压/过期）
   */
  send(deviceId: number, command: OutboundCommand, handlers: SendHandlers = {}): void {
    if (Date.parse(command.expiresAt) <= Date.now()) {
      throw new WsRequestError('expired', 'command already expired')
    }
    const conn = this.byDevice.get(deviceId)
    if (!conn || !this.isOnline(deviceId)) {
      throw new WsRequestError('offline', 'device ws offline')
    }

    const entry: Inflight = {
      actionId: command.id,
      command,
      onAck: handlers.onAck,
      onTimeout: handlers.onTimeout,
      settled: false,
      timeoutFired: false,
      lateDelivered: false,
    }
    this.trackInflight(conn, entry)

    const untilExpiry = Math.max(100, Date.parse(command.expiresAt) - Date.now())
    entry.timer = setTimeout(() => {
      if (entry.settled) return
      entry.settled = true
      entry.timeoutFired = true
      entry.timer = undefined
      try {
        entry.onTimeout?.()
      } catch (err) {
        log.error('automation.ws.send_timeout_handler_failed', { deviceId, actionId: command.id, message: (err as Error).message })
      }
      this.scheduleInflightCleanup(conn, entry)
    }, untilExpiry)
    entry.timer.unref?.()

    try {
      this.sendFrame(conn, this.commandFrame(command))
    } catch (err) {
      entry.settled = true
      clearTimeout(entry.timer)
      entry.timer = undefined
      conn.inflight.delete(entry.actionId)
      throw err instanceof WsRequestError ? err : new WsRequestError('send_failed', String(err))
    }
  }

  /** 断线/关闭时清理 in-flight，并让等待者失败 */
  private dropConnection(deviceId: number, reason: string) {
    const conn = this.byDevice.get(deviceId)
    if (!conn) return
    this.byDevice.delete(deviceId)
    this.peerToDevice.delete(conn.peerId)
    if (conn.pingTimer) clearInterval(conn.pingTimer)
    for (const entry of conn.inflight.values()) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer)
      if (!entry.settled) {
        entry.settled = true
        entry.reject?.(new WsRequestError('closed', 'connection closed'))
      }
    }
    conn.inflight.clear()
    log.info('automation.ws.disconnected', { deviceId, publicId: conn.publicId, reason })
    if (reason !== 'replaced') {
      void this.touchPresence(deviceId, {
        wsConnected: false,
        wsDisconnectedAt: new Date().toISOString(),
        wsCloseReason: reason,
      })
    }
  }

  private connectionForPeer(peer: WsPeerLike): Connection | undefined {
    const deviceId = this.peerToDevice.get(peerIdOf(peer))
    if (deviceId === undefined) return undefined
    const conn = this.byDevice.get(deviceId)
    if (!conn || conn.peerId !== peerIdOf(peer)) return undefined
    return conn
  }

  private async handleHello(peer: WsPeerLike, frame: JsonRecord) {
    const peerId = peerIdOf(peer)
    if (this.peerToDevice.has(peerId)) {
      // 重复 hello：已鉴权连接不再处理
      return
    }

    const remoteAddress = peer.remoteAddress || 'unknown'
    const limit = consumeRateLimit({
      key: `ws-hello:${remoteAddress}`,
      capacity: 60,
      refillPerSec: 1,
    })
    if (!limit.allowed) {
      log.warn('automation.ws.hello_rate_limited', { remoteAddress })
      safeClose(peer, 4003, 'rate limited')
      return
    }

    const device = await this.authenticateHello(frame)
    if (!device) {
      log.warn('automation.ws.hello_rejected', { remoteAddress })
      safeClose(peer, 4001, 'unauthorized')
      return
    }

    const existing = this.byDevice.get(device.id)
    if (existing) {
      // 同一设备重连：旧连接让位，旧 in-flight 失效
      safeClose(existing.peer, 4000, 'replaced by new connection')
      this.dropConnection(device.id, 'replaced')
    }

    const conn: Connection = {
      deviceId: device.id,
      publicId: device.publicId,
      peer,
      peerId,
      connectedAt: Date.now(),
      lastActivityAt: Date.now(),
      inflight: new Map(),
    }
    this.byDevice.set(device.id, conn)
    this.peerToDevice.set(peerId, device.id)

    const timer = this.helloTimers.get(peerId)
    if (timer) {
      clearTimeout(timer)
      this.helloTimers.delete(peerId)
    }

    const pingTimer = setInterval(() => this.pingConnection(device.id), PING_INTERVAL_MS)
    pingTimer.unref?.()
    conn.pingTimer = pingTimer

    try {
      peer.send(JSON.stringify({
        type: 'hello.ok',
        v: 1,
        ok: true,
        serverTime: new Date().toISOString(),
        device: { id: device.id, publicId: device.publicId, name: device.name },
        heartbeatIntervalSec: device.heartbeatIntervalSec,
        pingIntervalMs: PING_INTERVAL_MS,
      }))
    } catch (err) {
      log.warn('automation.ws.hello_send_failed', { deviceId: device.id, message: (err as Error).message })
      this.dropConnection(device.id, 'hello_send_failed')
      return
    }

    log.info('automation.ws.connected', { deviceId: device.id, publicId: device.publicId, remoteAddress })
    void this.touchPresence(device.id, {
      wsConnected: true,
      wsConnectedAt: new Date().toISOString(),
      wsRemoteAddress: remoteAddress,
    })
  }

  /** 首帧 hello 鉴权：令牌 + HMAC(WS /api/device/ws / 空 body) */
  private async authenticateHello(frame: JsonRecord): Promise<HelloDevice | null> {
    const token = typeof frame.token === 'string' ? frame.token.trim() : ''
    const timestamp = String(frame.ts ?? '').trim()
    const nonce = typeof frame.nonce === 'string' ? frame.nonce.trim() : ''
    const signature = typeof frame.sig === 'string' ? frame.sig.trim().toLowerCase() : ''

    if (!token || !/^\d{10}$/.test(timestamp) || !/^[A-Za-z0-9._~-]{8,128}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(signature)) {
      return null
    }

    const now = new Date()
    const rows = await db
      .select({ device: tables.devices, tokenId: tables.deviceTokens.id })
      .from(tables.deviceTokens)
      .innerJoin(tables.devices, eq(tables.deviceTokens.deviceId, tables.devices.id))
      .where(and(
        eq(tables.deviceTokens.tokenHash, hashToken(token)),
        isNull(tables.deviceTokens.revokedAt),
        or(isNull(tables.deviceTokens.expiresAt), gt(tables.deviceTokens.expiresAt, now)),
        eq(tables.devices.status, 'active'),
      ))
      .limit(1)

    const row = rows[0]
    if (!row) return null
    if (!row.device.hmacSecretEnc) {
      log.error('automation.ws.hmac_missing', { deviceId: row.device.id })
      return null
    }

    let secret: string
    try {
      secret = decryptDeviceSecret(row.device.hmacSecretEnc)
    } catch (err) {
      log.error('automation.ws.hmac_decrypt_failed', { deviceId: row.device.id, message: (err as Error).message })
      return null
    }

    // 复用 HTTP 的同一套待签名串：METHOD 固定 WS，PATH 固定 /api/device/ws，bodyHash 为空串 sha256
    const fakeEvent = {
      method: 'WS',
      path: WS_PATH,
      node: {
        req: {
          headers: {
            'x-timestamp': timestamp,
            'x-nonce': nonce,
            'x-signature': signature,
          },
        },
      },
    } as any

    if (!verifyDeviceSignature(fakeEvent, row.device.id, secret, '')) return null

    void (async () => {
      try {
        await db.update(tables.deviceTokens)
          .set({ lastUsedAt: now })
          .where(eq(tables.deviceTokens.id, row.tokenId))
        await db.update(tables.devices)
          .set({ lastSeenAt: now })
          .where(eq(tables.devices.id, row.device.id))
      } catch (err) {
        log.warn('automation.ws.touch_failed', { deviceId: row.device.id, message: (err as Error).message })
      }
    })()

    return {
      id: row.device.id,
      publicId: row.device.publicId,
      name: row.device.name,
      heartbeatIntervalSec: Number(row.device.heartbeatIntervalSec) || 60,
    }
  }

  private handleAck(peer: WsPeerLike, frame: JsonRecord) {
    const peerId = peerIdOf(peer)
    const deviceId = this.peerToDevice.get(peerId)
    const conn = deviceId !== undefined ? this.byDevice.get(deviceId) : undefined

    // 安全底线：ack 必须来自该设备已鉴权的同一条连接
    if (!conn || conn.peerId !== peerId) {
      log.warn('automation.ws.ack_unauthenticated', { peerId })
      return
    }

    const actionId = typeof frame.id === 'string' ? frame.id.trim() : ''
    if (!actionId || actionId.length > 128) {
      log.warn('automation.ws.ack_invalid_id', { deviceId: conn.deviceId })
      return
    }

    const entry = conn.inflight.get(actionId)
    if (!entry) {
      log.warn('automation.ws.ack_unknown_action', { deviceId: conn.deviceId, actionId })
      return
    }

    const ack: CommandAck = {
      id: actionId,
      ok: frame.ok === true,
      at: typeof frame.at === 'string' ? frame.at : new Date().toISOString(),
      durationMs: Number.isFinite(Number(frame.durationMs)) ? Number(frame.durationMs) : undefined,
      result: frame.result,
      error: typeof frame.error === 'string' ? frame.error : null,
    }

    if (!entry.settled) {
      entry.settled = true
      if (entry.timer) clearTimeout(entry.timer)
      entry.timer = undefined
      if (entry.reject) {
        // request 路径：resolve ack
        entry.resolve?.(ack)
        conn.inflight.delete(actionId)
      } else {
        // send 路径：回调后保留到 TTL，允许迟到 ack 再更新一次
        try {
          entry.onAck?.(ack, { late: false })
        } finally {
          this.scheduleInflightCleanup(conn, entry)
        }
      }
      return
    }

    // 已超时的迟到 ack：只在 TTL 内接受一次
    if (entry.lateDelivered) return
    if (Date.now() > Date.parse(entry.command.expiresAt)) {
      conn.inflight.delete(actionId)
      return
    }
    entry.lateDelivered = true
    try {
      if (entry.onLateAck) entry.onLateAck(ack)
      else entry.onAck?.(ack, { late: true })
    } finally {
      // 迟到 ack 已消费，立即清理
      if (entry.cleanupTimer) clearTimeout(entry.cleanupTimer)
      conn.inflight.delete(actionId)
    }
  }

  private async handleState(peer: WsPeerLike, frame: JsonRecord) {
    const conn = this.connectionForPeer(peer)
    if (!conn) {
      log.warn('automation.ws.state_unauthenticated', { peerId: peerIdOf(peer) })
      return
    }

    const state = isRecord(frame.state) ? frame.state : null
    if (!state) return
    let serialized = ''
    try {
      serialized = JSON.stringify(state)
    } catch {
      return
    }
    if (serialized.length > MAX_STATE_BYTES) {
      log.warn('automation.ws.state_too_large', { deviceId: conn.deviceId, bytes: serialized.length })
      return
    }

    log.info('automation.ws.state', {
      deviceId: conn.deviceId,
      publicId: conn.publicId,
      state,
    })
    await this.touchPresence(conn.deviceId, {
      wsState: state,
      wsStateAt: new Date().toISOString(),
    })
  }

  /** 在线状态写到 devices.lastSeenAt + devices.meta，不动其它字段 */
  private async touchPresence(deviceId: number, patch: JsonRecord) {
    try {
      const rows = await db
        .select({ id: tables.devices.id, meta: tables.devices.meta })
        .from(tables.devices)
        .where(eq(tables.devices.id, deviceId))
        .limit(1)
      const row = rows[0]
      if (!row) return
      await db.update(tables.devices)
        .set({ lastSeenAt: new Date(), meta: presenceMetaPatch(row.meta, patch) })
        .where(eq(tables.devices.id, deviceId))
    } catch (err) {
      // presence 是派生状态，写失败不能影响开锁主流程
      log.warn('automation.ws.presence_update_failed', { deviceId, message: (err as Error).message })
    }
  }

  private pingConnection(deviceId: number) {
    const conn = this.byDevice.get(deviceId)
    if (!conn) return
    if (Date.now() - conn.lastActivityAt > PING_INTERVAL_MS * 2) {
      log.warn('automation.ws.ping_timeout', { deviceId, publicId: conn.publicId })
      safeClose(conn.peer, 4002, 'ping timeout')
      this.dropConnection(deviceId, 'ping_timeout')
      return
    }
    try {
      this.sendFrame(conn, { type: 'ping', at: new Date().toISOString() })
    } catch (err) {
      log.warn('automation.ws.ping_failed', { deviceId, message: (err as Error).message })
      safeClose(conn.peer, 4002, 'ping failed')
      this.dropConnection(deviceId, 'ping_failed')
    }
  }

  private commandFrame(command: OutboundCommand): JsonRecord {
    return {
      type: 'command',
      id: command.id,
      cmd: command.type,
      params: command.params ?? {},
      issuedAt: command.issuedAt,
      expiresAt: command.expiresAt,
      traceId: command.traceId ?? null,
      requireAck: command.requireAck === true,
      ...(command.sig ? { sig: command.sig } : {}),
    }
  }

  private sendFrame(conn: Connection, frame: JsonRecord): void {
    const readyState = conn.peer.websocket?.readyState
    if (typeof readyState === 'number' && readyState !== 1) {
      throw new WsRequestError('closed', 'socket not open')
    }
    const buffered = Number(conn.peer.websocket?.bufferedAmount ?? 0)
    if (Number.isFinite(buffered) && buffered > MAX_BUFFERED_BYTES) {
      // 门锁指令不能静默堆积：直接拒绝，由服务端返回 unavailable
      throw new WsRequestError('backpressure', 'socket buffered amount too high')
    }
    conn.peer.send(JSON.stringify(frame))
    // 注意：发送不算“设备活动”，否则 ping 会自己续命，掉线永远检测不到。
    // 设备活动只由 handleMessage 里的上行帧刷新。
  }

  private trackInflight(conn: Connection, entry: Inflight) {
    if (conn.inflight.has(entry.actionId)) {
      throw new WsRequestError('send_failed', 'duplicate actionId')
    }
    conn.inflight.set(entry.actionId, entry)
  }

  private scheduleInflightCleanup(conn: Connection, entry: Inflight) {
    if (entry.cleanupTimer) return
    const remaining = Math.max(0, Date.parse(entry.command.expiresAt) - Date.now()) + 1_000
    entry.cleanupTimer = setTimeout(() => {
      entry.cleanupTimer = undefined
      // 迟到 ack 已消费或连接已换，删除该条目
      if (conn.inflight.get(entry.actionId) === entry) conn.inflight.delete(entry.actionId)
    }, remaining)
    entry.cleanupTimer.unref?.()
  }

  /** 每设备串行：前一个请求 settle 之后才发下一个 */
  private async withDeviceLock<T>(deviceId: number, task: () => Promise<T>): Promise<T> {
    const previous = this.deviceQueues.get(deviceId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = previous.then(() => gate, () => gate)
    this.deviceQueues.set(deviceId, tail)
    try {
      await previous.catch(() => {})
      return await task()
    } finally {
      release()
      // 队列尾部清掉，避免 Map 无限增长
      if (this.deviceQueues.get(deviceId) === tail) this.deviceQueues.delete(deviceId)
    }
  }
}

/** 单实例/热更新下保持同一个 Hub */
const globalRef = globalThis as any
export const wsHub: WsHub = (globalRef.__automationWsHub ??= new WsHub())

/** 通道选择：P0 只有 WS；mqtt/local 明确报不支持，避免静默丢指令 */
export function assertTransportSupported(transport: DeviceTransport | string | null | undefined): void {
  if (transport === 'mqtt' || transport === 'local') {
    throw new WsRequestError('unsupported', `transport=${transport} 尚未接入`)
  }
}
