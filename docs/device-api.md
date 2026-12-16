# 设备接入、用户与后台 API

设备端接入步骤、签名示例和上线检查清单见 [device-integration.md](device-integration.md)。

设备与后台用户是两类完全独立的请求主体：

- 后台用户：`nuxt-auth-utils` 的密封 session cookie（微软登录）。
- 设备：**令牌 + HMAC 签名密钥**两层凭据，不使用 cookie、不走 OAuth。

## 1. 设备认证（HMAC 强制）

每台设备有两样凭据，缺一不可：

| 凭据 | 请求头 | 作用 |
| --- | --- | --- |
| 设备令牌 | `Authorization: Bearer evt_...` 或 `X-Device-Token: evt_...` | 标识"我是哪台设备" |
| 签名密钥 | `X-Signature` 等（见下） | 证明请求由持有密钥者发出、未被篡改、未被重放 |

- 服务端只存令牌的 `sha256`，明文只在创建/重置时返回一次。
- 签名密钥用 `NUXT_APP_SECRET` 经 HKDF 派生的 AES-256-GCM 密钥加密存储。
- 令牌只从请求头读取，**不接受 query string**（会进访问日志）。
- 设备身份完全由令牌决定；请求体里的 `deviceId` 一律忽略。
- 认证失败统一返回 `401`，不区分"设备不存在 / 令牌错误 / 签名错误 / 已吊销"。

签名请求头：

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
心跳没有 body 时，body 哈希按空字符串计算。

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

> 从旧版本（令牌-only）升级的设备必须调用一次"重置凭据"，拿到新令牌和新签名密钥后重新配置。

## 2. 心跳

```
POST /api/device/heartbeat
Authorization: Bearer <token>
X-Timestamp / X-Nonce / X-Signature ...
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
X-Timestamp / X-Nonce / X-Signature ...
```

```json
{
  "personUid": "E1001",
  "occurredAt": "2026-12-07T10:00:00Z",
  "clientEventId": "01JABCDEF...",
  "direction": "in",
  "meta": { "method": "face" }
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `personUid` | 是 | 人员库里的 `uid`，设备不需要知道数据库 id |
| `occurredAt` | 是 | 带时区的 ISO 8601，如 `Z` 或 `+08:00`；不接受无时区时间 |
| `clientEventId` | 否 | 幂等键，建议用 UUID/ULID；不传则不参与去重 |
| `direction` | 否 | 进入/离开：`in` / `out`；兼容 `enter`/`leave`/`checkin`/`checkout`。不传为未知；也接受 `meta.direction` |
| `meta` | 否 | JSON 对象，序列化后上限 128 KB |

成功响应：

```json
{
  "ok": true,
  "eventId": 1,
  "deduplicated": false,
  "alreadyScanned": false,
  "receivedAt": "2026-12-07T10:00:00.084Z"
}
```

- 新建返回 `201`；重复上报返回 `200` 且 `deduplicated: true`，`eventId` 是已有记录。
- 幂等范围是 `(deviceId, clientEventId)`，只对同一台设备生效。
- 刷脸打卡（`meta.method=face`）按时段查重：同一设备、同一人员、同一时段再次上报时（不区分进入/离开）返回 `200`、`alreadyScanned: true`、`deduplicated: true`、`slot`（`key/label/startTime/endTime`）和 `message`，`eventId` 是首次记录；不会写入新记录。卡片/PIN 等其它方式不受影响。

### 3.1 刷脸重复打卡时段

每个设备可以独立设置自己的刷脸查重时段，保存在服务端设备 meta：

```
GET  /api/device/attendance-slots
PATCH /api/device/attendance-slots
```

需要设备 HMAC 认证。`PATCH` 请求体：

```json
{
  "attendanceSlots": [
    { "key": "morning", "label": "上午", "startMinute": 0, "endMinute": 720 },
    { "key": "noon", "label": "中午", "startMinute": 720, "endMinute": 840 },
    { "key": "afternoon", "label": "下午", "startMinute": 840, "endMinute": 1440 }
  ]
}
```

要求至少 1 个、最多 8 个，名称 1-24 字符，时间不重叠；最后一个时段可到 `1440`（24:00）。未落在任何时段内的时间不做刷脸查重。

`GET` 返回 `{ slots, custom, fallbackSlots }`：`slots` 是当前生效时段，`custom=true` 表示该设备已保存独立时段；未配置时返回全局考勤时段作为默认值。`PATCH` 只修改当前设备，不影响考勤表的全局时段和其它设备。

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

时间容差可在后台「设置」页调整（默认超前 300 秒、补录 30 天）。

库表同时保存 `occurredAt`（设备时钟，业务语义）和 `receivedAt`（服务器时钟，排序与排查的权威时间）。

## 4. 限流

进程内令牌桶，返回 `429` 并带 `Retry-After`：

- 单设备：`DEVICE_RATE_LIMIT_PER_MIN`（默认 120/分钟），心跳和上报共用。
- 同一 IP 认证失败：`DEVICE_AUTH_FAILURE_LIMIT_PER_MIN`（默认 30/分钟）。
  认证成功不消耗这个桶，避免同一 NAT 出口的正常设备互相拖累。

多实例部署时每个实例各算一份；要全局额度需要放网关或换共享存储。

## 5. 后台页面

登录后访问 `/admin`：

| 路径 | 页面 |
| --- | --- |
| `/admin/devices` | 设备列表、创建（返回令牌+签名密钥）、重置凭据、停用、在线历史与操作记录 |
| `/admin/persons` | 人员库新增、编辑、搜索、停用、归档；uid/编号自动生成 |
| `/admin/persons/:id` | 单个人员的全部打卡记录、近 30 天分布和方向统计 |
| `/admin/events` | 打卡看板：今日/昨日/本月概览、趋势图、人员×日期热力图，以及按人员/设备/时间筛选的合并明细 |
| `/admin/attendance` | 考勤表：在册人员 × 上午/中午/下午到岗（默认紧凑视图，可切舒适），定位缺勤/待打卡/缺时段 |
| `/admin/users` | 新增本地用户、用户角色、封禁/解封 |
| `/admin/settings` | 登录注册策略、设备与打卡默认值 |

未登录访问 `/admin/*` 会跳转 `/login`；非管理员会跳回首页。页面守卫只是 UX，
真正的权限判断仍在每个 API handler 的 `requireAdmin()` 里。

## 6. 后台管理 API

均需管理员 session；权限判断每次回表。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/users?q=&limit=&offset=` | 用户列表（含角色、状态、最近登录） |
| POST | `/api/admin/users` | 新增本地用户：`{ username, name?, email?, password, role? }`；`role` 仅 `user/admin`，密码需至少 10 位且含字母和数字 |
| PATCH | `/api/admin/users/:id/role` | 改角色（不能改自己、超管、最后一个管理员） |
| PATCH | `/api/admin/users/:id/status` | 封禁/解封（不能封自己、超管、最后一个管理员） |
| GET | `/api/admin/devices?q=&limit=&offset=` | 设备列表（含 online、活跃令牌数、签名密钥状态） |
| POST | `/api/admin/devices` | 创建设备，返回一次令牌 + 签名密钥 |
| GET | `/api/admin/devices/:id` | 设备详情 + 令牌列表 |
| PATCH | `/api/admin/devices/:id` | 改名称/位置/状态/心跳间隔 |
| POST | `/api/admin/devices/:id/credentials` | 重置凭据：吊销全部旧令牌、发新令牌+新签名密钥 |
| DELETE | `/api/admin/devices/:id/tokens/:tokenId` | 吊销单个历史令牌 |
| GET | `/api/admin/devices/:id/history?days=7` | 在线会话、在线率、操作记录、最近打卡 |
| GET | `/api/admin/persons?q=&status=&limit=&offset=` | 人员列表/搜索 |
| POST | `/api/admin/persons` | `{ name, uid?, department?, meta? }`；`uid` 留空自动生成 |
| PATCH | `/api/admin/persons/:id` | 改人员；`uid` 不可修改；`status` 支持 `active/disabled/archived` |
| GET | `/api/admin/persons/:id/summary?days=30` | 人员打卡分析：总量、方向、每日分布 |
| GET | `/api/admin/events?deviceId=&personId=&personUid=&direction=&from=&to=&limit=&offset=` | 原始打卡记录；`direction` 可选 `in/out` |
| GET | `/api/admin/events/insights?days=&deviceId=&personId=` | 出勤分析：今日/昨日/本月指标、逐日趋势、人员×日期矩阵（`days` 1–92） |
| GET | `/api/admin/events/sessions?from=&to=&deviceId=&personId=&limit=&offset=` | 按「人员 + 东八区日期」合并的打卡明细；含原始打卡，时间范围上限 92 天 |
| GET | `/api/admin/events/attendance-sheet?date=&department=&personId=&deviceId=&workStart=09:00` | 某天的考勤表：在册人员 × 上午/中午/下午，可筛选未到/待打卡/缺时段；上班时间前显示待打卡 |
| GET | `/api/admin/settings` | 当前软件层设置 + tenant / 超管数量 |
| PATCH | `/api/admin/settings` | 更新设置（域名白名单、自动建号、设备默认值） |

## 6.1 设备在线历史

- `device_sessions` 记录每一段"上线 → 超时/停用/凭据重置"的会话：
  - **一个会话不是一次心跳**：会话从离线后的第一次认证开始，可跨越很多次心跳；心跳只刷新 `lastSeenAt`，不会新增一行；
  - `sourceIp` 是会话内最后一次认证请求的来源 IP；
  - 超过 `2.5 × heartbeatIntervalSec` 没有请求，认为离线，结束时间记为最后一次活跃加阈值；
  - 后台每 60 秒扫一次超时会话，查询历史时也会先懒收尾，避免出现"永远在线"。
- `device_activities` 记录管理操作：`created`、`enabled`、`disabled`、`updated`、`credentials_rotated`、`token_revoked`，包含操作人。
- `GET /api/admin/devices/:id/history?days=7`（1-90 天）返回：
  - `summary`：当前是否在线、在线时长、在线率、会话数、最后在线时间；
  - `sessions`：开始/结束/时长/结束原因/来源 IP；
  - `activities`：操作记录（含操作人）；
  - `recentEvents`：该设备最近的打卡。
- 历史数据目前不自动清理；如果设备量大、需要长期保留，建议按时间归档或定期删除旧会话。

人员记录里 `code` 是系统自动生成的内部编号（`per_...`），`uid` 默认也自动生成（`u_...`），设备上报时使用它；创建后都不可修改。创建时也可以手动指定 `uid`（导入工号/卡号时用）。

## 7. 用户、超管与注册策略

角色：

| 角色 | 来源 | 说明 |
| --- | --- | --- |
| `user` | 默认 | 普通用户，不能进后台 |
| `admin` | 后台设置 / `ADMIN_EMAILS` | 可管理设备、人员、打卡、用户 |
| `superadmin` | `SUPER_ADMIN_EMAILS` 或数据库 `role='superadmin'` | 系统保留，**系统内不可改角色、不可封禁** |

- `ADMIN_EMAILS`：每次登录都会被纠正为 `admin`，后台不允许降级。
- `SUPER_ADMIN_EMAILS`：优先级高于数据库角色；这些账号也不能在系统内被修改。
- 最后一个管理员保护：降级/封禁前会检查剩余的有效管理员（含超管）。
- 封禁立即生效：服务端每个请求都会回表检查 `users.status`，旧 session 会被清除。

注册策略（后台「设置」页，数据库覆盖环境变量默认值）：

- `allowedEmailDomains`：允许登录的邮箱域名，空数组表示不限制；超管始终放行。
- `autoProvision`：首次登录是否自动建号；关闭后只有库里已有用户能登录。
- Microsoft tenant：由 `NUXT_OAUTH_MICROSOFT_TENANT` 控制（默认 `common`），**改动需重启**。
  强烈建议设为你们组织的 tenant GUID，从源头挡掉个人与其他组织账号。

## 8. 引导第一个管理员/超管

系统里的第一个用户（`/setup` 创建，或微软登录首次落库）直接写入 `role='superadmin'`，
不需要再配 `SUPER_ADMIN_EMAILS`。之后创建的管理员仍是普通 `admin`。

```bash
# .env
ADMIN_EMAILS=boss@example.com
SUPER_ADMIN_EMAILS=root@example.com
```

重启服务并重新登录一次即可生效。也可以由运维直接在数据库里写
`users.role='superadmin'`；一旦写入，系统内没有任何接口能改它。

## 9. 人脸核验设备接口（可选）

架构、密钥、合规和完整流程见 [face-service.md](face-service.md)。核心原则：**图像只走终端 → 人脸服务，不经过控制面**；控制面只发短期票据、验人脸服务签名回执。

设备接口仍需令牌 + HMAC：

| 方法 | 路径 | 请求体 | 说明 |
| --- | --- | --- | --- |
| POST | `/api/device/face/enroll-ticket` | `{ personUid, code }` | 用管理员生成的一次性登记码换 enroll 票据 |
| POST | `/api/device/face/enroll-result` | `{ receipt }` | 交回人脸服务签名的登记回执 |
| POST | `/api/device/face/verify-challenge` | `{ personUid }` | 1:1 核验，换 verify 票据 |
| POST | `/api/device/face/verify-result` | `{ receipt }` | 交回人脸服务签名的核验回执 |
| POST | `/api/device/face/identify-challenge` | 无 body | 1:N 识别票据；需控制面 `FACE_IDENTIFY_ENABLED=true` |
| POST | `/api/device/face/identify-result` | `{ receipt }` | 交回 1:N 识别回执 |

换票据响应包含 `ticket`、`challengeId`、`faceServiceUrl`、`expiresAt`、`mode: "1:1"`（identify 为 `"1:N"` 并额外带 `groupId`）。终端拿 `ticket` 直接调：

```
POST {faceServiceUrl}/v1/enroll   或   /v1/verify   或   /v1/identify
Authorization: Bearer <ticket>
Content-Type: application/json

{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."] }
```

`images` 为多帧 burst 数组；旧终端仍可只发单个 `image`（`off`/`optional` 下按单帧处理，`required` 需达到 `minFrames`）。帧策略不额外返回 JSON 字段，而是绑定在签名票据里，见 9.1。

人脸服务只返回 `receipt`，终端把 `receipt` 原样交给控制面的 `*-result` 接口。**不要解码/修改 receipt，不要把分数当成本地判断依据。**

### 9.1 多帧 burst/共识（可选）

设备 `meta.frameMode` 控制多帧策略；旧设备不配置即 `off`，升级后不需要改固件也能继续单帧工作。

| `frameMode` | 终端 | 服务端判定 |
| --- | --- | --- |
| `off` | 只接受单帧；兼容旧终端 | 多帧直接 400 `multi_frame_not_allowed`；不校验帧统计 |
| `optional` | 可单帧，也可多帧 | 单帧放行；多帧必须 `consensus=true` |
| `required` | 必须多帧 | 必须达到 `minFrames`、`minConsistent` 且 `consensus=true` |

`off` 下不要发多帧：服务端会直接 400 `multi_frame_not_allowed`。终端要使用多帧加固时，应把设备切到 `optional` 或 `required`。

- `minFrames`：最少总帧数，控制面 `FACE_BURST_MIN_FRAMES` 默认 6（2-12）。
- `minConsistent`：最少一致帧数，控制面 `FACE_BURST_MIN_CONSISTENT` 默认 4，不得大于 `minFrames`。
- 两个阈值会随 `frameMode` 一起签进票据；终端不需要解析票据，支持多帧时按约定帧数采集即可。`required` 帧数不足时人脸服务返回 `400 insufficient_frames`，票据未被消费，**同一张票补足帧后可以重试**。

设备配置示例（`meta` 是整体覆盖，保留原有字段）：

```http
PATCH /api/admin/devices/:id
{ "meta": { "faceGroup": "floor-3", "securityLevel": "L1", "frameMode": "optional" } }
```

请求：

```json
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."] }
```

- `/v1/enroll`、`/v1/verify`、`/v1/identify` 都接受 `images`；旧字段 `image` 继续可用（`off`/`optional` 单帧放行，`required` 需 `images` 达到 `minFrames`）。两者同时出现时只按 `images` 处理。
- 单帧默认上限 2 MB；`images` 为空 400 `missing_image`，不是数组 400 `invalid_images`，超过单请求上限 400 `too_many_frames`，某帧非法 400 `invalid_image`（这些 400 都不消费票据，可重采重试）。

回执 claim 会带 `frameCount`、`consistentFrames`、`consensus`，但回执对终端是不透明 JWS：**不要解析，更不要改写**。控制面按设备**当前** `frameMode` 校验：

| 设备模式 | 回执要求 | 不满足 |
| --- | --- | --- |
| `off` | 忽略帧字段 | - |
| `optional` | `frameCount<=1`，或 `consensus=true` | 403 `frame_consensus_required` |
| `required` | `frameCount>=minFrames` 且 `consistentFrames>=minConsistent` 且 `consensus=true` | 403 `frame_consensus_required` |

旧回执没有帧字段，按 `0/0/false` 解释，因此只能在 `off`/单帧 `optional` 下通过；`required` 会拒绝。控制面拒绝时不会消费挑战，但人脸服务的一次性票据已经用掉，实际做法是**重新换票、重新采集**，不要反复提交同一张回执。

兼容与 fallback：

| 终端能力 | `off` | `optional` | `required` |
| --- | --- | --- | --- |
| 旧终端只发单帧 | 通过 | 通过（单帧） | 400 `insufficient_frames` |
| 支持多帧、发送达到 `minFrames` 的帧 | 通过 | 通过 | 需一致帧达标，否则 403 |
| 支持多帧但帧间不一致 | 400 `multi_frame_not_allowed` | 403 `frame_consensus_required` | 403 `frame_consensus_required` |

1:1 与 1:N 的差异：

- 1:1 先用卡/工号/PIN 定位人员，多帧都与同一 `subject` 模板比对；不一致时直接 `no_match`，走卡/PIN/人工兜底。
- 1:N 没有人员锚点，帧间候选不稳定会直接 `no_match`；阈值也更高（默认 0.55 vs 0.42）。1:N 多帧失败时**退回 1:1**（重新取卡/PIN 定位），不要在同一 1:N 票据上反复补帧。
- L2 设备无论 `frameMode` 如何都关闭 1:N，只能卡/PIN + 1:1 + RGB 活体；多帧不能替代活体校验。

推荐默认值：`frameMode=optional` 用于支持多帧的新终端；旧终端/未配置保持 `off`；高安全点位用 `required`（必须确认终端能稳定采到帧，否则会直接 400）。注意：`optional` 允许终端只发单帧，因此它是兼容策略，不是安全边界；对不配合的终端等于 off。多帧只是增加单帧注入成本，不等于活体，也不能替代 L2 的卡/PIN + 活体校验。

多帧错误码见 [face-service.md](face-service.md) 第 6、7 节。

### 9.2 后台管理接口

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/persons/:id/face` | 人脸状态、同意、最近审计 |
| POST | `/api/admin/persons/:id/face/enroll-code` | 记录单独同意并生成一次性登记码；`{ consent: true, consentVersion, consentNote?, retentionDays?, groupId? }` |
| DELETE | `/api/admin/persons/:id/face` | 删除模板：控制面签发 admin_delete，人脸服务删后签回执 |
| GET | `/api/admin/face/status` | 人脸服务配置/可达性/模板数量（管理员） |
| PATCH | `/api/admin/face/identify` | 网页配置 1:N：`{ enabled: boolean, groups: string[] }`；先签名推送人脸服务，成功后落库并审计（管理员） |

1:N 分组由设备 `meta.faceGroup` 决定（`PATCH /api/admin/devices/:id { "meta": { "faceGroup": "floor-3" } }`），没配置时用控制面 `FACE_DEFAULT_GROUP`；登记时也要写同一个 group。1:N 默认关闭，开启前只建议用在小的分组库。

人脸相关错误码见 [face-service.md](face-service.md) 第 6 节。`verified=false` 用 `200` 返回，终端走卡/PIN/人工兜底；`challenge_used`、`challenge_expired`、`consent_expired` 不应盲目重试。
