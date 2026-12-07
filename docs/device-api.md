# 设备接入与打卡 API

设备与后台用户是两类完全独立的请求主体：

- 后台用户：`nuxt-auth-utils` 的密封 session cookie（微软登录）。
- 设备：每设备一个随机令牌，放在请求头里，不使用 cookie、不走 OAuth。

## 1. 设备认证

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
- 在线状态由 `lastSeenAt` 推导：`now - lastSeenAt < 2.5 × heartbeatIntervalSec`。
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
| 401 | - | 令牌无效 / 设备被停用 / 令牌过期或吊销 |
| 413 | - | 请求体或 `meta` 过大 |
| 422 | `unknown_person` | `personUid` 不在人员库 |
| 422 | `person_inactive` | 人员已停用 |
| 422 | `clock_skew_ahead` | `occurredAt` 超前服务器时间过多 |
| 422 | `event_too_old` | `occurredAt` 过于老旧，超出补录范围 |

时间容差由环境变量控制：

- `DEVICE_EVENT_MAX_FUTURE_SEC`（默认 300）
- `DEVICE_EVENT_MAX_AGE_DAYS`（默认 30）

库表同时保存 `occurredAt`（设备时钟，业务语义）和 `receivedAt`（服务器时钟，排序与排查的权威时间）。

## 4. 后台管理 API

均需管理员 session；权限判断每次回表，降权后旧 session 立刻失效。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/users?q=&limit=&offset=` | 用户列表 |
| PATCH | `/api/admin/users/:id/role` | 改角色（不能改自己，不能降级最后一个管理员） |
| GET | `/api/admin/devices?q=&limit=&offset=` | 设备列表（含 online、活跃令牌数） |
| POST | `/api/admin/devices` | 创建设备，**返回一次令牌明文** |
| GET | `/api/admin/devices/:id` | 设备详情 + 令牌列表（不含明文） |
| PATCH | `/api/admin/devices/:id` | 改名称/位置/状态/心跳间隔 |
| POST | `/api/admin/devices/:id/tokens` | 签发令牌；`revokePrevious: true` 可轮换 |
| DELETE | `/api/admin/devices/:id/tokens/:tokenId` | 吊销单个令牌 |
| GET | `/api/admin/persons?q=&status=&limit=&offset=` | 人员列表/搜索 |
| POST | `/api/admin/persons` | `{ uid, name, department?, status?, meta? }` |
| PATCH | `/api/admin/persons/:id` | 改人员；`uid` 不可修改 |
| GET | `/api/admin/events?deviceId=&personId=&personUid=&from=&to=&limit=&offset=` | 打卡记录 |

### 设备接入流程

1. 管理员调用 `POST /api/admin/devices`，保存返回的 `token.value`。
2. 把令牌写进设备（或设备的安全存储）。
3. 设备定时 `POST /api/device/heartbeat`，打卡时 `POST /api/device/events`。
4. 疑似泄露：`DELETE .../tokens/:tokenId` 立刻吊销；整机停用：`PATCH` 设备 `status=disabled`。
5. 轮换：`POST .../tokens { "revokePrevious": true }`，新令牌生效、旧令牌立即失效。

### 引导第一个管理员

在 `.env` 里设置 `ADMIN_EMAILS=a@example.com,b@example.com`，对应账号下次登录会被强制设为 `admin`。
这些账号不允许在后台被降级（每次登录会被环境变量纠正）。
