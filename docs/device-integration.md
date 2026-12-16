# 设备接入完整指南

面向固件/设备端开发者。接口字段的权威参考见 [device-api.md](device-api.md)。

## 1. 接入模型

```
后台管理员                你的服务                    设备
   │  创建设备             │                           │
   ├──────────────────────▶│                           │
   │  拿到 token + secret  │                           │
   ├──────────────────────────────────────────────────▶│ 写入安全存储
   │                       │◀── 心跳/打卡（令牌+签名） ──┤
```

每台设备有两层凭据，缺一不可：

- **设备令牌**：标识“我是哪台设备”，放在 `Authorization: Bearer`。
- **签名密钥**：对每个请求签名，证明请求没有被篡改、没有被重放。

两者都只在创建/重置时返回一次，服务端不保存明文令牌，签名密钥加密存储。

## 2. 接入前准备

1. 后台「人员库」录入人员。`uid` 默认自动生成（形如 `u_...`），设备上报时用它定位人员；如果你们已有工号/卡号，也可以在创建时手动填写 `uid`。
2. 后台「设备」创建一台设备：
   - 名称、位置、`publicId`（可留空自动生成）、心跳间隔。
   - 创建成功后页面会显示 **设备令牌** 和 **签名密钥**，只显示一次。
3. 把两样凭据写进设备的安全存储（不要写进日志、不要硬编码在公开仓库）。
4. 确认设备能访问服务地址，生产环境必须是 HTTPS。

## 3. 凭据与轮换

| 操作 | 后台位置 | 影响 |
| --- | --- | --- |
| 重置凭据 | 设备 → 重置凭据 | 旧令牌立即失效，签发新令牌 + 新签名密钥 |
| 停用设备 | 设备 → 停用 | 所有请求 401，当前在线会话结束 |
| 吊销单个历史令牌 | 设备详情 → 令牌列表 | 只让某一枚旧令牌失效 |

凭据泄露时先“重置凭据”，再更新设备；只吊销令牌不会更换签名密钥。
`NUXT_APP_SECRET` 变更会导致已存的签名密钥无法解密，需要给所有设备重置凭据。

## 4. 网络与 TLS

- 生产环境必须走 HTTPS；设备应校验证书（不要把 TLS 校验关掉）。
- 如果前面有反向代理/CDN，由网关负责 TLS、WAF、IP 限制；应用层只做令牌 + HMAC（不做设备证书）。
- 设备时钟必须可校准：NTP 或使用心跳响应里的 `serverTime`。

## 5. 请求签名

每个 POST 请求都要带：

```
Authorization: Bearer evt_xxxxxxxx
X-Timestamp: 1796718178
X-Nonce: 3f2a9c1d8b7e6a5f4c3d2b1a
X-Signature: 64位十六进制HMAC-SHA256
Content-Type: application/json
```

### 5.1 待签名串

按下面顺序拼，`\n` 分隔，最后一行是请求体原始字节的 SHA-256（十六进制小写）：

```
METHOD
PATH_WITH_QUERY
TIMESTAMP
NONCE
SHA256_HEX(RAW_BODY)
```

示例（心跳没有 body，空字符串参与哈希）：

```
POST
/api/device/heartbeat
1796718178
3f2a9c1d8b7e6a5f4c3d2b1a
e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
```

然后用 **签名密钥** 做 `HMAC-SHA256`，输出小写十六进制，放进 `X-Signature`。

### 5.2 时间戳与 nonce

- `X-Timestamp` 是 Unix 秒（10 位），与服务器时间偏差默认不能超过 300 秒（`DEVICE_HMAC_WINDOW_SEC`）。
- `X-Nonce` 是 8-128 位随机串，只允许 `A-Z a-z 0-9 . _ ~ -`；同一个 nonce 在时间窗内不能重复使用。
- 每次重试都要生成新的 timestamp 和 nonce；**body 保持不变**。

### 5.3 签名注意事项

- 签名覆盖的是 **原始请求体字节**。设备端先序列化好 JSON，再对这段字符串签名，然后原样发送；不要在签名后再改变字段顺序或空格。
- `PATH_WITH_QUERY` 要包含 query string（本服务的设备接口一般没有 query）。
- 空 body 的哈希是 `e3b0c442...b855`，不是空字符串。

## 6. 心跳

```
POST /api/device/heartbeat
```

请求体为空，但签名仍要带（空 body 哈希）。

成功响应：

```json
{
  "ok": true,
  "serverTime": "2026-12-07T10:00:00.000Z",
  "device": { "publicId": "dev-front-01", "name": "前台打卡机" },
  "config": { "heartbeatIntervalSec": 60 }
}
```

- 建议按 `config.heartbeatIntervalSec` 发送心跳，可加 ±10% 抖动避免同时打服务器。
- 用 `serverTime` 校准本地时钟。
- 心跳失败时不要立刻重启设备，按 5s、10s、30s、60s 退避重试。
- 在线判定：服务端以 `2.5 × heartbeatIntervalSec` 为阈值；超过就认为离线，并在在线历史里结束会话。

## 7. 打卡上报

```
POST /api/device/events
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
| `personUid` | 是 | 人员库里的 `uid` |
| `occurredAt` | 是 | 带时区的 ISO 8601；用设备当前 UTC 时间 |
| `clientEventId` | 否，强烈建议 | 幂等键，UUID/ULID；同一设备的同一条记录用它去重 |
| `direction` | 否 | `in`（进入）/ `out`（离开）；兼容 `enter`/`leave`/`checkin`/`checkout`，也接受 `meta.direction`。不传为未知 |
| `meta` | 否 | JSON 对象，序列化后 ≤ 128 KB |

成功：

```json
{
  "ok": true,
  "eventId": 123,
  "deduplicated": false,
  "alreadyScanned": false,
  "receivedAt": "2026-12-07T10:00:00.084Z"
}
```

- 新建返回 `201`。
- 同一 `clientEventId` 重复上报返回 `200` + `deduplicated: true`，`eventId` 是第一次的记录。
- `meta.method=face` 的打卡由服务端按时段查重：同一设备、同一人员、同一时段再次上报（不区分进入/离开）返回 `200` + `alreadyScanned: true`、`deduplicated: true`、`slot` 和 `message`，不会新增记录。
- 每个设备可独立设置刷脸查重时段；未设置时沿用全局考勤时段。可用设备认证的 `GET/PATCH /api/device/attendance-slots` 读取和更新当前设备的时段。
- `direction` 会存成独立字段，后台可按“进入/离开”筛选；原始 `meta` 仍完整保留，可在打卡记录页展开查看。
- `occurredAt` 允许的超前/补录范围由后台「设置」控制（默认超前 300 秒、补录 30 天）。

## 8. 重试与幂等

设备网络不稳定时按以下策略：

1. 生成一个 `clientEventId`，持久化到本地待发队列。
2. 发送失败（超时、5xx）→ 用**同一个 body**、新的 timestamp/nonce 重试。
3. 收到 `201` 或 `200` → 删除本地记录。
4. 收到 `422` 中的业务错误（人员不存在/已停用/时间超范围）→ 不要盲目重试，记录日志并告警。
5. 收到 `429` → 按 `Retry-After` 等待后再试。

服务端只有 `(deviceId, clientEventId)` 这一层去重；不传 `clientEventId` 时重试会产生重复打卡。

## 9. 错误码与处理

| HTTP | `data.code` | 含义 | 设备侧建议 |
| --- | --- | --- | --- |
| 400 | - | 参数格式错误 | 修正固件；不要重试 |
| 401 | - | 令牌无效/停用/过期，或签名错误/重放 | 检查凭据和时间；持续 401 要告警 |
| 413 | - | 请求体/meta 过大 | 减小 meta |
| 422 | `unknown_person` | uid 不在人员库 | 检查人员库或设备配置 |
| 422 | `person_inactive` | 人员已停用 | 不重试，记录 |
| 422 | `clock_skew_ahead` | occurredAt 超前服务器 | 校准时钟 |
| 422 | `event_too_old` | occurredAt 太旧 | 检查本地队列积压 |
| 429 | `rate_limited` | 触发限流 | 读 `Retry-After` 再试 |
| 5xx | - | 服务端错误 | 指数退避重试 |

## 10. 在线状态与历史

- 服务端为每台设备维护“在线会话”，认证成功的请求都会刷新会话。
- 超过 `2.5 × heartbeatIntervalSec` 无请求 → 会话结束，后台显示离线。
- 后台设备详情可以看到：
  - 近 1/7/30/90 天的在线时长、在线率、会话列表；
  - 操作记录（创建/启停/重置凭据/吊销令牌）；
  - 最近打卡。
- 历史按会话存储，不是每次心跳一行，数据量可控。

## 11. 限流

- 单设备默认 120 次/分钟（心跳 + 上报共用）。
- 同一 IP 认证失败默认 30 次/分钟（成功认证不消耗）。
- 超限返回 `429`，带 `Retry-After`。
- 多实例部署时每个实例各有一份限流桶；要全局额度需要放网关。

## 12. 安全建议

1. 令牌和签名密钥写进安全存储（ESP32 NVS 加密分区、安全元件、TPM 等）。
2. 不要在日志里打印完整令牌/密钥/签名。
3. 设备端开启 TLS 证书校验。
4. 发现异常打卡或设备丢失：后台停用设备，或重置凭据。
5. 不要把同一套凭据烧录到多台设备；服务端只能识别“凭据”，不能识别“物理机器”。
6. 对公网/4G 设备，传输加密由反代网关终止 TLS；应用层 HMAC 不能替代传输加密。

## 13. 示例

### curl（快速验证）

```bash
TOKEN=evt_xxx
SECRET=evt_hmac_xxx
PATH=/api/device/heartbeat
TS=$(date +%s)
NONCE=$(openssl rand -hex 12)
BODY_HASH=$(printf '' | openssl dgst -sha256 -hex | awk '{print $2}')
PAYLOAD=$(printf 'POST\n%s\n%s\n%s\n%s' "$PATH" "$TS" "$NONCE" "$BODY_HASH")
SIG=$(printf '%s' "$PAYLOAD" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $2}')

curl -X POST "http://localhost:3001$PATH" \
  -H "Authorization: Bearer $TOKEN" \
  -H "X-Timestamp: $TS" \
  -H "X-Nonce: $NONCE" \
  -H "X-Signature: $SIG"
```

### Node

见 [device-api.md](device-api.md) 里的完整 `fetch` 示例。

### 固件伪代码（mbedTLS）

```c
sha256(body, body_len, body_hash);
snprintf(payload, sizeof(payload), "%s\n%s\n%lld\n%s\n%s",
         "POST", path, (long long)time(NULL), nonce, hex(body_hash));
mbedtls_md_hmac(mbedtls_md_info_from_type(MBEDTLS_MD_SHA256),
                (const unsigned char *)secret, strlen(secret),
                (const unsigned char *)payload, strlen(payload), sig);
hex(sig, 32, sig_hex);
// 发送 Authorization / X-Timestamp / X-Nonce / X-Signature / body
```

注意：`body` 必须是最终发送的字节，序列化后不要再改动。

## 14. 本地联调

### 一键演示数据

```bash
pnpm demo:seed
```

会写入一台「演示打卡机」、人员 `DEMO-001`、最近 3 天的在线会话/打卡/操作记录，
并生成 `data/demo-device.env`（演示设备凭据，已被 gitignore）。
刷新后台设备页，展开「演示打卡机」就能看到在线历史和最近打卡。

### 模拟器持续上报

```bash
set -a; . data/demo-device.env; set +a
pnpm device:sim
```

也可以手动指定：

```bash
DEVICE_TOKEN=evt_xxx \
DEVICE_HMAC_SECRET=evt_hmac_xxx \
BASE_URL=http://localhost:3001 \
PERSON_UID=E1001 \
CHECKIN_ONCE=1 \
node scripts/device-sim.mjs
```

它会签名并发送心跳，`CHECKIN_ONCE=1` 时打一次卡；`HEARTBEAT_SEC` 控制心跳间隔，
`CHECKIN_SEC` 可设置周期打卡。

## 15. 自动化测试

```bash
# 纯逻辑单元测试（HMAC/加密/设置/限流/格式），不启动服务
pnpm test:unit

# 真实 HTTP E2E：启动 Nitro + 临时 SQLite，测试签名、重放、幂等、422、鉴权
pnpm test:e2e

# 全部
pnpm test
```

E2E 会占用 `3199` 端口并构建一次应用；在开发机跑之前建议先停掉 `nuxt dev`，避免 `.nuxt` 目录互相影响。

## 16. 上线检查清单

- [ ] 生产环境 `NUXT_APP_SECRET` 是随机值，且已备份（变更会导致设备签名密钥失效）。
- [ ] `NUXT_OAUTH_MICROSOFT_TENANT` 已设为公司租户 GUID（或明确接受 `common` 的风险）。
- [ ] 设备走 HTTPS，证书校验开启。
- [ ] 每台设备独立凭据，已写入安全存储。
- [ ] 设备能校准时间（NTP 或心跳 `serverTime`），偏差在 300 秒内。
- [ ] 设备实现了 `clientEventId` 幂等和 429/5xx 退避重试。
- [ ] 多帧终端已按现场帧率实测 6 帧采集；`optional` 单帧回退、`required` 补帧重试和 `403 frame_consensus_required` 兜底都验证过。
- [ ] 后台已配置 `SUPER_ADMIN_EMAILS`，并确认封禁/降权保护生效。
- [ ] 监控 401/422/429 比例；401 突增通常意味着凭据错误或时钟漂移。

## 17. 人脸核验（可选）

完整设计见 [face-service.md](face-service.md)。终端接入只需要记住三条：

1. **人脸图像不发给控制面**。终端用设备令牌 + HMAC 向控制面换一个 60 秒票据，再把图像和票据直接发给人脸服务。
2. **控制面只认人脸服务的签名回执**。终端拿到回执后原样交回 `/api/device/face/verify-result` 或 `/api/device/face/enroll-result`。
3. **先定位人，再做 1:1**。门禁一体机先读卡/输入工号/PIN 得到 `personUid`，再请求验证票据；不要默认做全员 1:N。只有纯刷脸场景才使用分组 1:N（`FACE_IDENTIFY_ENABLED=true` + 设备 `meta.faceGroup`），且只在小库内检索。

验证时序：

```
终端 → 控制面  POST /api/device/face/verify-challenge { personUid }   （HMAC）
控制面 → 终端  { ticket, faceServiceUrl, challengeId, expiresAt }
终端 → 人脸服务 POST {faceServiceUrl}/v1/verify  { images }            （Bearer ticket）
人脸服务 → 终端 { receipt }
终端 → 控制面  POST /api/device/face/verify-result { receipt }        （HMAC）
控制面 → 终端  { verified: true/false, decision }
```

- `verified=false` 是正常结果，走备用验证；不要重试同一张回执。
- 票据/回执都一次性；重试要重新申请 challenge。
- 活体失败、超时、5xx 时按 5s/10s/30s 退避，但不要无限刷脸。
- 分数不返回终端；阈值只配在人脸服务。
- 删除人脸由管理员在后台操作，终端不需要保存模板。

登记时序：

```
管理员后台 → 一次性登记码
终端 → 控制面  /api/device/face/enroll-ticket { personUid, code }
终端 → 人脸服务 /v1/enroll { images }
终端 → 控制面  /api/device/face/enroll-result { receipt }
```

登记码只显示一次、默认 10 分钟有效；采集前管理员必须记录本人单独同意和保存期限。

1:N 时序（可选）：

```
终端 → 控制面  POST /api/device/face/identify-challenge            （HMAC，无 personUid）
控制面 → 终端  { ticket, faceServiceUrl, groupId, mode: "1:N" }
终端 → 人脸服务 POST {faceServiceUrl}/v1/identify  { images }        （Bearer ticket）
人脸服务 → 终端 { receipt }
终端 → 控制面  POST /api/device/face/identify-result { receipt }
控制面 → 终端  { verified, decision, person }
```

1:N 回执只带命中候选的 subject，不带分数；控制面负责映射人员、检查组和同意状态。分组由设备 `meta.faceGroup` 决定，没配置时用控制面默认分组。

### 17.1 多帧 burst/共识（可选）

多帧是终端侧的采集加固：在一次采集窗口内连续抓多张 RGB，放进 `images` 数组一起提交；人脸服务逐帧分析，再用“一致帧 + 分数稳定性”判定。它提高单帧注入/重放的成本，**不等于活体，也不能替代 L2 的卡/PIN + 活体校验**。

设备 `meta.frameMode` 三档，旧设备不配置即 `off`：

| 模式 | 终端行为 | 结果 |
| --- | --- | --- |
| `off` | 只接受单帧，兼容旧终端 | 多帧会 400；按原有单帧逻辑 |
| `optional` | 能多帧就多帧，网络差可退回单帧 | 单帧放行；多帧必须一致，否则不通过 |
| `required` | 必须多帧 | 帧数/一致帧/共识不达标直接拒绝 |

采集与请求：

- 默认 `minFrames=6`、`minConsistent=4`：建议同一人、同一角度连续采 6 帧，间隔约 100-250 ms，在 1-2 秒内完成；不要混入不同人或中途切换摄像头。
- 图像会送人脸服务，**不要发控制面**；请求体示例：

```json
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."] }
```

- 旧终端继续发 `{ "image": "..." }` 在 `off`/`optional` 下也能用；`required` 会 400 `insufficient_frames`。`images` 和 `image` 同时出现时只按 `images` 处理。
- `required` 下帧数不足会返回 `400 insufficient_frames`；这个 400 发生在消费票据之前，**同一张票补足帧后可以重发**，不用重新换票。
- `images` 为空、不是数组、超过上限、某帧解码失败都会返回 400（单帧超过 2 MB 为 413），票据未被消费，重新采集即可（错误码见 [face-service.md](face-service.md) 第 7 节）。

票据与回执：

- 换票响应的 JSON 字段不变；`frameMode/minFrames/minConsistent` 签在票据里，终端不需要解析。
- 人脸服务回执会带 `frameCount/consistentFrames/consensus`，但回执对终端不透明：原样交回控制面，不要解码或改写。
- 控制面按设备**当前** `frameMode` 复核：只有正向结果（match/identified/enrolled）在 `optional` 多帧不一致、`required` 帧数或一致帧不足时才返回 `403 frame_consensus_required`；no_match 仍应作为 200 `verified=false` 处理。此时人脸服务的一次性票据已消费，应重新换票采集。
- 旧回执没有帧字段，按单帧解释：`off`、`optional` 单帧可以通过，`required` 会被拒绝。

1:1 与 1:N：

- 1:1 已由卡/工号/PIN 锁定人员，多帧都与同一模板比对；不一致就是 `no_match`，走卡/PIN/人工兜底。
- 1:N 没有人员锚点，帧间候选必须稳定；阈值更高（默认 0.55 vs 0.42），不一致时 `no_match`。1:N 多帧失败应**退回 1:1**（重新读卡/输入工号），不要在同一张 1:N 票据上补帧硬凑。
- L2 设备关闭 1:N，只能卡/PIN + 1:1 + RGB 活体；`frameMode` 只管帧数/共识，多帧不能代替活体校验。

默认建议：

- 新部署、支持多帧的终端用 `optional`；旧终端/未配置设备保持 `off`，这样升级不会把存量设备挡住。
- 高安全点位用 `required`，但上线前必须实测终端能在 1-2 秒内稳定采到 `minFrames` 帧；否则会频繁 400，反而降低通行率。
- 高安全优先“卡/PIN + 1:1 + `required`”；纯刷脸 1:N 建议至少 `optional`，但 `required` 会增加每次识别等待时间。

多帧相关错误与处理：

| 现象 | 处理 |
| --- | --- |
| `400 insufficient_frames` | 同一张票补足帧后重发；不要重新申请 challenge |
| `400 invalid_image` / `too_many_frames` / `invalid_images` | 重新采集并修正请求；票据未消费 |
| `200` 但 `verified=false` | 1:1 不匹配或 1:N 未命中；走兜底，不要重试同一回执 |
| `403 frame_consensus_required` | 重新换票采集；或改用 1:1 + 卡/PIN |
| 5xx / 超时 | 按 5s/10s/30s 退避，失败后走备用验证；不要无限刷脸 |

### 17.2 联动开锁确认（可选设备侧契约）

完整设计见 [automation-linkage-design.md](automation-linkage-design.md) §6.7、§7.3。没有配置联动规则的终端就是纯打卡设备：`verify-result` / `identify-result` 响应**不带** `unlock` 字段，行为与现在完全一致。被控设备（门锁/灯/音响/屏）需要额外支持下行通道；下面只写设备侧必须实现的契约。

#### 响应字段与状态机

命中开锁规则时，`/api/device/face/verify-result`、`/api/device/face/identify-result`、以及刷卡/PIN 用的 `/api/device/events` 响应都会新增 `unlock`：

```json
{
  "verified": true,
  "decision": "match",
  "unlock": {
    "actionId": "3f0c2a4e-...",
    "status": "unlocked",
    "doorDeviceId": 7,
    "durationMs": 3000,
    "at": "2026-12-10T05:31:22.500Z",
    "expiresAt": "2026-12-10T05:31:25.000Z",
    "pollAfterMs": 500,
    "reason": null
  }
}
```

| status | 含义 | 终端显示 |
| --- | --- | --- |
| `unlocked` | 门锁已 ack 且执行开锁脉冲 | 绿色“已解锁，请通行” |
| `pending` | 命令已发出，窗口内没等到 ack | 黄色“正在开门…”并长轮询 |
| `failed` | 门锁明确拒绝/执行失败 | 红色“开锁失败”，给重试/联系管理员 |
| `unavailable` | 门锁不在线 | 红色“门锁离线”，提示物理手动开锁 |
| `unknown` | 超过等待窗口仍未确认 | 灰色“未能确认，请手动确认门是否打开” |

**严禁**把 `pending` 显示成“失败”或“成功”：门可能已经开了，只是 ack 没回来。`unlocked` 只代表门锁执行了脉冲，不代表门磁确认已开；没有门磁时文案用“已解锁，请通行”。语音只播“验证通过/请重试”，不要播“已解锁/门已开”。

终端处理建议：

```ts
const r = await postSigned('/api/device/face/verify-result', { receipt })
if (!r.unlock) return showPass()                    // 仅打卡，没有联动
if (r.unlock.status === 'unlocked') return showUnlocked()
if (r.unlock.status !== 'pending') return showUnlockError(r.unlock)  // failed / unavailable
showOpening()
const s = await getSigned(`/api/device/unlock-status?actionId=${r.unlock.actionId}&waitMs=3000`)
showUnlockResult(s.status)                          // 到 expiresAt 仍无结果按 unknown
```

#### 下行 WebSocket：command / ack 帧

被控设备（尤其门锁）与控制面保持一条 WS：`wss://<控制面>/api/device/ws`。连接后 **3 秒内**必须发首帧 `hello` 完成鉴权，超时关闭：

```json
{ "type": "hello", "v": 1, "token": "evt_...", "ts": 1796718178, "nonce": "abc123", "sig": "hex" }
```

待签名串复用 HTTP 的同一套格式：`METHOD=WS`、`PATH_WITH_QUERY=/api/device/ws`、`bodyHash=sha256("")`，其余字段取首帧里的 `ts/nonce`；服务端返回 `{ "type": "hello.ok", "serverTime": "..." }`。之后：

| 帧 | 方向 | 说明 |
| --- | --- | --- |
| `command` | 服务端 → 设备 | `{id(即 actionId), cmd, params, issuedAt, expiresAt, traceId, requireAck, sig}` |
| `ack` | 设备 → 服务端 | `{id, ok, at, durationMs?, result?, error?}` |
| `state` | 设备 → 服务端 | 在线状态、灯/音响当前状态、门磁/锁舌（可选） |
| `ping` / `pong` | 双向 | 应用层心跳，20s |

- `ack.id` 必须是收到的 `command.id`；ack 只认该设备**已鉴权的同一条连接**，且 actionId 必须在服务端 in-flight 表里。
- 门锁指令 `requireAck=true`，必须等 ack 才认为成功；灯/音响 `requireAck=false`，失败不影响通行。
- 断线重连后只补状态类指令；**开锁指令不补发**，过期即丢弃。

#### 长轮询结果查询

```http
GET /api/device/unlock-status?actionId=<actionId>&waitMs=3000
Authorization: Bearer <设备令牌> + HMAC
```

- `waitMs` 0–5000，默认 0（立即返回）；>0 时服务端挂起，ack/nack/unknown 到达立刻返回。
- HMAC 的 `PATH_WITH_QUERY` 必须包含 `?actionId=...&waitMs=...`。
- 只允许发起该 action 的终端查询；响应 `Cache-Control: no-store`；`expiresAt + 30s` 后返回 `410 gone`。
- 优先长轮询（3–5s）；不支持则 500ms 短轮询；只能同步等一次时，`pending` 可直接作为屏幕终态。
- 反向代理读超时必须大于 `waitMs`（建议 ≥10s）。

#### 门锁固件四条硬性要求

1. **sig 校验**：`sig = HMAC-SHA256(deviceSecret, "{id}\n{cmd}\n{expiresAt}")`，其中 `cmd` 就是设计文档里的 `{type}`（动作类型，如 `door.unlock`），`expiresAt` 用帧里的字符串原值。签名不对直接 nack(`invalid`)，不执行。
2. **actionId 去重 ≥30s**：收到重复 command 只补发 ack，不再脉冲；重连/重投都不会变成二次开门。
3. **expiresAt 校验**：过期命令直接 nack(`expired`) 并丢弃；断网/重启后不得补执行旧命令。
4. **脉冲看门狗**：`durationMs = min(指令值, 固件上限 10s)`；继电器/电机必须有硬件看门狗，固件挂死也不能常开。

门磁/锁舌状态为可选项；没有门磁时 ack 即最终结果，ack 超时由服务端转 `unknown`，终端提示人工确认，不提供“重试开锁”作为默认动作。
