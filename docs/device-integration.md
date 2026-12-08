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
- 如果前面有反向代理/CDN，由网关负责 mTLS、WAF、IP 限制；应用层只做令牌 + HMAC。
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
  "receivedAt": "2026-12-07T10:00:00.084Z"
}
```

- 新建返回 `201`。
- 同一 `clientEventId` 重复上报返回 `200` + `deduplicated: true`，`eventId` 是第一次的记录。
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
6. 对公网/4G 设备，建议后续再加网关 mTLS；应用层 HMAC 不能替代传输加密。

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
- [ ] 后台已配置 `SUPER_ADMIN_EMAILS`，并确认封禁/降权保护生效。
- [ ] 监控 401/422/429 比例；401 突增通常意味着凭据错误或时钟漂移。
