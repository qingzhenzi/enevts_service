# 设备接入与打卡 API

设备与后台用户是两类完全独立的请求主体：

- 后台用户：`nuxt-auth-utils` 的密封 session cookie（微软登录）。
- 设备：每设备一个随机令牌，放在请求头里，不使用 cookie、不走 OAuth。

## 1. 设备认证

每次请求都必须带令牌：

```
Authorization: Bearer evt_xxxxxxxx
# 或者（给不方便改 Authorization 的固件）
X-Device-Token: evt_xxxxxxxx
```

- 令牌只从请求头读取，**不接受 query string**（会进访问日志）。
- 服务端只存 `sha256(token)`，明文只在签发时返回一次。
- 令牌可以单独吊销、设置过期时间，也支持轮换（新旧令牌可短暂并存）。
- 设备身份完全由令牌决定；请求体里的 `deviceId` 一律忽略。
- 校验失败统一返回 `401`，不区分"设备不存在 / 令牌错误 / 已吊销"。

设备有两种认证模式（`authMode`）：

| 模式 | 额外要求 | 适用 |
| --- | --- | --- |
| `token`（默认） | 无 | 局域网内、链路可信的设备 |
| `hmac` | 每个请求额外签名 | 公网/4G、不可信网络 |

mTLS 建议在网关层做，应用层不重复实现。

### HMAC 签名（可选）

管理员调用 `POST /api/admin/devices/:id/hmac` 启用，返回一次签名密钥；
`DELETE /api/admin/devices/:id/hmac` 关闭。启用后该设备**所有**请求都必须带：

| 请求头 | 说明 |
| --- | --- |
| `x-timestamp` | Unix 秒（10 位），与服务器时间偏差不超过 `DEVICE_HMAC_WINDOW_SEC`（默认 300） |
| `x-nonce` | 8-128 位随机串，`[A-Za-z0-9._~-]`，时间窗内不可重复 |
| `x-signature` | HMAC-SHA256 十六进制，64 字符 |

待签名串（`\n` 分隔，顺序不能变）：

```
METHOD
PATH_WITH_QUERY
TIMESTAMP
NONCE
SHA256_HEX(RAW_BODY)
```

`PATH_WITH_QUERY` 是请求路径原样，例如 `/api/device/events`（无 query 时就是路径本身）。
签名密钥在库里用 `NUXT_APP_SECRET` 派生的 AES-256-GCM 密钥加密存储；轮换 `NUXT_APP_SECRET` 会让已启用的签名密钥失效，需要重新签发。

Node 示例：

```js
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'

const token = process.env.DEVICE_TOKEN
const secret = process.env.DEVICE_HMAC_SECRET
const path = '/api/device/events'
const body = JSON.stringify({
  personUid: 'E1001',
  occurredAt: new Date().toISOString(),
  clientEventId: randomUUID(),
})

const timestamp = Math.floor(Date.now() / 1000).toString()
const nonce = randomBytes(12).toString('hex')
const bodyHash = createHash('sha256').update(body).digest('hex')
const payload = ['POST', path, timestamp, nonce, bodyHash].join('\n')
const signature = createHmac('sha256', secret).update(payload).digest('hex')

await fetch(`https://your-host${path}`, {
  method: 'POST',
  headers: {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-timestamp': timestamp,
    'x-nonce': nonce,
    'x-signature': signature,
  },
  body,
})
```

## 2. 心跳

```
POST /api/device/heartbeat
Authorization: Bearer <token>
```

```json
{
  "ok": true,
  "serverTime": "2026-12-07T10:00:00.000Z",
  "device": { "publicId": "dev-front-01", "name": "前台打卡机" },
  "config": { "heartbeatIntervalSec": 60 }
}
```

- `serverTime` 可用来校准设备时钟。
- 在线状态由 `lastSeenAt` 推导：`now - lastSeenAt < 2.5 × heartbeatIntervalSec`，
  不存 `is_online` 布尔值。
- 所有认证通过的设备请求都会刷新 `lastSeenAt`（30 秒写入节流）。

## 3. 上报打卡

```
POST /api/device/events
Authorization: Bearer <token>
Content-Type: application/json
```

```json
{
  "personUid": "E1001",
  "occurredAt": "2026-12-07T10:00:00Z",
  "clientEventId": "01JABCDEF...",
  "meta": { "method": "face" }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `personUid` | 是 | 人员库里的 `uid`，设备不需要知道数据库 id |
| `occurredAt` | 是 | 带时区的 ISO 8601，如 `Z` 或 `+08:00`；不接受无时区时间 |
| `clientEventId` | 否 | 幂等键，建议用 UUID/ULID；不传则不参与去重 |
| `meta` | 否 | JSON 对象，序列化后上限 8 KB |

成功响应：

```json
{
  "ok": true,
  "eventId": 1,
  "deduplicated": false,
  "receivedAt": "2026-12-07T10:00:00.084Z"
}
```

- 新建返回 `201`；重复上报返回 `200` 且 `deduplicated: true`，`eventId` 是已有记录。
- 幂等范围是 `(deviceId, clientEventId)`，只对同一台设备生效。

错误码：

| HTTP | `data.code` | 含义 |
| --- | --- | --- |
| 400 | - | 参数格式错误（含 `occurredAt` 缺时区） |
| 401 | - | 令牌无效 / 设备停用 / 令牌过期或吊销 / 签名错误或重放 |
| 413 | - | 请求体或 `meta` 过大 |
| 422 | `unknown_person` | `personUid` 不在人员库 |
| 422 | `person_inactive` | 人员已停用 |
| 422 | `clock_skew_ahead` | `occurredAt` 超前服务器时间过多 |
| 422 | `event_too_old` | `occurredAt` 过于老旧，超出补录范围 |
| 429 | `rate_limited` | 触发限流，响应头带 `Retry-After` |

时间容差：

- `DEVICE_EVENT_MAX_FUTURE_SEC`（默认 300）
- `DEVICE_EVENT_MAX_AGE_DAYS`（默认 30）

库表同时保存 `occurredAt`（设备时钟，业务语义）和 `receivedAt`（服务器时钟，排序与排查的权威时间）。

## 4. 限流

进程内令牌桶，返回 `429` 并带 `Retry-After`：

- 单设备：`DEVICE_RATE_LIMIT_PER_MIN`（默认 120/分钟），心跳和上报共用。
- 同一 IP 认证失败：`DEVICE_AUTH_FAILURE_LIMIT_PER_MIN`（默认 30/分钟）。
  认证成功不消耗这个桶，避免同一 NAT 出口的正常设备互相拖累。

多实例部署时每个实例各算一份；要全局额度需要放网关或换共享存储。

## 5. 后台管理 API

均需管理员 session；权限判断每次回表，降权后旧 session 立刻失效。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/users?q=&limit=&offset=` | 用户列表 |
| PATCH | `/api/admin/users/:id/role` | 改角色（不能改自己，不能降级最后一个管理员） |
| GET | `/api/admin/devices?q=&limit=&offset=` | 设备列表（含 online、活跃令牌数、认证模式） |
| POST | `/api/admin/devices` | 创建设备，**返回一次令牌明文** |
| GET | `/api/admin/devices/:id` | 设备详情 + 令牌列表（不含明文） |
| PATCH | `/api/admin/devices/:id` | 改名称/位置/状态/心跳间隔 |
| POST | `/api/admin/devices/:id/tokens` | 签发令牌；`revokePrevious: true` 可轮换 |
| DELETE | `/api/admin/devices/:id/tokens/:tokenId` | 吊销单个令牌 |
| POST | `/api/admin/devices/:id/hmac` | 启用/重置 HMAC 签名，**返回一次密钥明文** |
| DELETE | `/api/admin/devices/:id/hmac` | 关闭 HMAC，退回令牌模式 |
| GET | `/api/admin/persons?q=&status=&limit=&offset=` | 人员列表/搜索 |
| POST | `/api/admin/persons` | `{ uid, name, department?, status?, meta? }` |
| PATCH | `/api/admin/persons/:id` | 改人员；`uid` 不可修改 |
| GET | `/api/admin/events?deviceId=&personId=&personUid=&from=&to=&limit=&offset=` | 打卡记录 |

## 6. 设备接入流程

1. 管理员调用 `POST /api/admin/devices`，保存返回的 `token.value`。
2. 把令牌写进设备（或设备的安全存储）。
3. 需要更强保证时调用 `POST /api/admin/devices/:id/hmac`，把签名密钥也写进设备。
4. 设备定时 `POST /api/device/heartbeat`，打卡时 `POST /api/device/events`。
5. 疑似泄露：`DELETE .../tokens/:tokenId` 立刻吊销；整机停用：`PATCH` 设备 `status=disabled`。
6. 轮换：`POST .../tokens { "revokePrevious": true }`，新令牌生效、旧令牌立即失效。

## 7. 后台页面

登录后访问 `/admin`：

| 路径 | 页面 |
| --- | --- |
| `/admin/devices` | 设备列表、创建、轮换/吊销令牌、启停、启用/关闭 HMAC |
| `/admin/persons` | 人员库新增、编辑、搜索、停用 |
| `/admin/events` | 打卡记录按设备/人员/时间筛选 |
| `/admin/users` | 用户角色设置 |

未登录访问 `/admin/*` 会跳转 `/login`；非管理员会跳回首页。页面守卫只是 UX，
真正的权限判断仍在每个 API handler 的 `requireAdmin()` 里。

## 8. 引导第一个管理员

在 `.env` 里设置 `ADMIN_EMAILS=a@example.com,b@example.com`，对应账号下次登录会被强制设为 `admin`。
这些账号不允许在后台被降级（每次登录会被环境变量纠正）。
