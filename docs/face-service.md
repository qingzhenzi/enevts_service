# 人脸分析与控制面分离

> 完整平台设计（server-first、SeetaFace6、部署/合规/路线）见 [face-platform-design.md](face-platform-design.md)。
> L2（RGB+IR、IR 可选 off/optional/required、卡/PIN 双因子）见 [face-l2-design.md](face-l2-design.md)。
> 多帧 burst/共识（`frameMode=off/optional/required`）见第 4.7 节。
>
> 本文聚焦当前已实现的服务边界、协议和 API。

面向门禁一体机。默认采用 **1:1 核验**：终端先用卡/工号/PIN 确定“是谁”，再让人脸服务只做“这张脸是不是这个 subject”的比对。这样控制面和人脸服务互相看不到对方最敏感的数据，也不需要一上来就做全员 1:N 检索。

如果终端必须“纯刷脸”，项目也实现了 **分组 1:N**（`FACE_IDENTIFY_ENABLED=true`），但只允许在小的 `group` 库内检索，默认关闭。

## 1. 两个信任域

```
         ┌──────────────────────────── 控制面（Nuxt） ───────────────────────────┐
         │ 用户/登录、设备注册、设备令牌、HMAC、人员库、单独同意、审计、subject 映射 │
         │ 知道：谁是谁、哪台设备、同意到什么时候                                    │
         │ 不知道：人脸图像、人脸向量、模板密钥                                      │
         └───────────────▲───────────────────────────────┬───────────────────────┘
                         │ (1) 设备 HMAC 换短期票据        │ (4) 验签回执
                         │ 票据只含 subject_id/nonce       │ 只信人脸服务签名
         ┌───────────────┴──────────────┐                │
         │        门禁一体机             │                │
         │ 卡/工号/PIN → 1:1 人脸采集    │                │
         └───────────────┬──────────────┘                │
                         │ (2) 图像 + 票据                 │
                         ▼                                │
         ┌──────────────────────────── 人脸服务（face-service） ──────────────────┐
         │ 票据验签、活体、提特征、1:1 比对、加密模板、删除回执、审计              │
         │ 知道：subject_id、设备 publicId、分数、模型                             │
         │ 不知道：姓名、手机号、工号、设备令牌、同意书正文                        │
         └─────────────────────────────────────────────────────────────────────────┘
```

关键点：

- **图像不经过控制面**。终端拿到票据后，直传人脸服务；控制面只收“人脸服务签名的回执”。
- **subject_id 是随机 UUID**，不是手机号/工号/身份证号的哈希。控制面保存 `person_id ↔ subject_id`，人脸服务只有 `subject_id`。
- **票据由控制面私钥签，人脸服务只有公钥**。人脸服务被攻破也造不出新票据。
- **回执由人脸服务私钥签，控制面只有公钥**。控制面不信请求通道、不信终端转述，只信签名。
- 两张库物理分开：控制面库没有人脸模板；人脸服务库没有姓名/手机号/设备令牌。

## 2. 为什么门禁一体机先做 1:1

1:N 检索要求人脸服务持有整个库的向量，一旦泄露影响面更大，也更容易被阈值试探。门禁终端通常已经有卡、工号或 PIN，先定位人员再做 1:1，精度更高、隐私更小、审计更清楚。

如果业务必须“刷脸即开”，当前实现已经支持分组 1:N，但必须满足：

- 只在小范围（一个部门/一个楼层）做 1:N，并单独做同意与影响评估；
- 人脸服务按 `group` 分区，票据里带 group，**禁止跨组检索**；
- 设备通过 `meta.faceGroup` 指定自己的检索分组；没有配置时用 `FACE_DEFAULT_GROUP`；
- 仍然只返回 `subject_id`，由控制面映射到人；
- 1:N 使用独立阈值 `FACE_IDENTIFY_THRESHOLD`（默认 0.55，高于 1:1 的 0.42），并限制 `FACE_IDENTIFY_TOP_K` 和 `FACE_IDENTIFY_MAX_TEMPLATES`；
- 对 1:N 的失败、短时间多次尝试单独告警；
- 不要把 1:N 的结果直接当考勤/门禁的唯一依据，保留卡/PIN 兜底。

分组 1:N 默认关闭；开启前建议先只给一个测试设备/一个小组用。

## 3. 数据模型

### 控制面（`server/db/schema.*.ts`）

| 表 | 作用 |
| --- | --- |
| `face_subjects` | `person_id ↔ subject_id`、1:N `group_id`、同意版本/时间/经办人、保存期限、状态、模板版本/模型 |
| `face_challenges` | 每次登记/验证/识别的一次性挑战：`challenge_id`、`nonce`、`ticket_jti`、设备、`group_id`、状态、过期时间；identify 时 `person_id/subject_id` 为空 |
| `face_enroll_codes` | 管理员生成的一次性登记码，只存 HMAC，不存明文 |
| `face_audit_events` | 同意、登记、验证、删除、拒绝等审计；不含图像/向量 |

状态机：

```
none ──生成登记码──▶ pending ──终端登记成功──▶ active
  ▲                    │                         │
  │                    └──登记码过期/失败──▶ pending（可重发）
  │                                              │
  └────────── deleted ◀──删除回执验签成功── delete_pending ◀──管理员删除
```

`active` 且 `retention_until` 到期后，控制面会拒绝新的验证挑战，要求重新取得同意。

### 人脸服务（`face-service/src/db.ts`）

| 表 | 作用 |
| --- | --- |
| `face_templates` | `subject_id`、`group_id`、状态、模板版本、模型、密文模板、被包裹的 DEK、最近验证时间 |
| `ticket_uses` | 已消费的票据 `jti`，防重放；过期自动清理 |
| `audit_events` | 登记/验证/删除/活体失败；只记录分数、模型、设备 ref、`level/irMode/irLiveness/irSkipped` 和 `frameMode/frameCount/consistentFrames/consensus`，不记录图像/向量/IR 图 |

## 4. 端到端流程

### 4.1 管理员建立同意 + 生成登记码

```http
POST /api/admin/persons/:id/face/enroll-code
Cookie: <管理员 session>
Content-Type: application/json

{
  "consent": true,
  "consentVersion": "v1",
  "consentNote": "纸质同意书 HR-2026-001",
  "retentionDays": 365,
  "groupId": "floor-3"
}
```

响应（登记码只返回一次）：

```json
{
  "ok": true,
  "enrollment": {
    "subjectId": "uuid",
    "status": "pending",
    "code": "ABCD-EFGH",
    "expiresAt": "2026-12-08T10:10:00.000Z",
    "retentionUntil": "2027-12-08T10:00:00.000Z",
    "consentVersion": "v1"
  },
  "warning": "登记码只显示一次，请在有效期内到门禁终端完成人脸采集"
}
```

控制面此时只写了同意、subject 映射和登记码哈希，**没有图像**。

### 4.2 终端换登记票据

```http
POST /api/device/face/enroll-ticket
Authorization: Bearer evt_...
X-Timestamp / X-Nonce / X-Signature ...
Content-Type: application/json

{ "personUid": "E1001", "code": "ABCD-EFGH" }
```

响应：

```json
{
  "ok": true,
  "ticket": "<EdDSA JWS>",
  "challengeId": "...",
  "faceServiceUrl": "https://face.internal.example",
  "expiresAt": "2026-12-08T10:01:00.000Z",
  "mode": "1:1"
}
```

终端随后把图像和票据直接发给人脸服务：

```http
POST {faceServiceUrl}/v1/enroll
Authorization: Bearer <ticket>
Content-Type: application/json

{ "images": ["data:image/jpeg;base64,/9j/4AAQ...", "data:image/jpeg;base64,..."], "irImage": "data:image/jpeg;base64,..." }
```

`images` 是多帧 burst 的请求字段；旧终端继续发单个 `image` 在 `off`/`optional` 下也兼容。`irImage` 始终只有一张，多帧只针对 RGB（见 4.7）。

L2 设备的登记同样按票据 `irMode` 处理：`required` 必须带 `irImage`，否则 400 `ir_required`；`optional` 可省略，回执标记 `irSkipped`；`off` 忽略。IR 明确不通过时 enroll 返回 422 `liveness_failed`，不签回执。

人脸服务返回 `receipt`（EdDSA JWS）。终端把回执交回控制面：

```http
POST /api/device/face/enroll-result
Authorization: Bearer evt_...
Content-Type: application/json

{ "receipt": "<EdDSA JWS>" }
```

控制面验签、匹配 challenge、原子消费，然后把 `face_subjects.status` 置为 `active`。
人脸服务在这个过程中**不落盘原图**，只保存加密后的向量模板。

### 4.3 1:1 验证

```http
POST /api/device/face/verify-challenge
{ "personUid": "E1001" }
```

→ 返回 `ticket` + `challengeId` + `faceServiceUrl`（票据绑定设备、subject、nonce、用途、60 秒有效期）。

```http
POST {faceServiceUrl}/v1/verify
Authorization: Bearer <ticket>
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."], "irImage": "data:image/jpeg;base64,..." }
```

`irImage` 只在 L2 设备的票据要求 IR 时携带：`irMode=required` 必须带，`optional` 有则带，`off` 不带（带了也会被忽略）。L2/IR 的完整语义见 [face-l2-design.md](face-l2-design.md) 第 1.2 节。

→ 返回 `receipt`。终端再调：

```http
POST /api/device/face/verify-result
{ "receipt": "<...>" }
```

→ 控制面返回：

```json
{
  "ok": true,
  "verified": true,
  "decision": "match",
  "person": { "uid": "E1001", "name": "张三" }
}
```

`verified=false` 也是 `200`，终端据此提示重试或走备用验证；**分数不返回给终端**，避免被用来试探阈值。

### 4.4 删除

```http
DELETE /api/admin/persons/:id/face
```

控制面：

1. 把状态置 `delete_pending`；
2. 用票据私钥签一条 `admin_delete` 请求（audience 是 `enevts-face-admin`，60 秒有效）；
3. 调人脸服务 `POST /v1/admin/delete`；
4. 人脸服务删除模板（`secure_delete` + WAL checkpoint），签删除回执；
5. 控制面验回执，置 `deleted`，写审计。

网络失败时状态停在 `delete_pending`，管理员可安全重试；人脸服务侧删除是幂等的，模板不存在也会返回“已不存在”的回执。

### 4.5 分组 1:N 识别（可选）

设备没有卡/工号时，可以不传 `personUid`，直接发起组内识别：

```http
POST /api/device/face/identify-challenge
Authorization: Bearer evt_...
```

→ 返回 `ticket`、`challengeId`、`groupId`、`faceServiceUrl`、`mode: "1:N"`。

```http
POST {faceServiceUrl}/v1/identify
Authorization: Bearer <ticket>
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."] }
```

→ 返回 `receipt`，其中只有命中候选的 `subject`（最多 `FACE_IDENTIFY_TOP_K` 个），**不含分数**。终端把回执交给：

```http
POST /api/device/face/identify-result
{ "receipt": "<...>" }
```

→ 控制面验签、映射 subject → person、检查人员/模板状态和同意期限，返回：

```json
{ "ok": true, "verified": true, "decision": "identified", "person": { "uid": "E1001", "name": "张三" } }
```

没命中或候选已停用时返回 `verified: false`，终端走卡/PIN/人工兜底。人脸服务只在该设备的 `group` 内检索，不会跨组。设备分组通过设备 `meta.faceGroup` 配置，例如：

```http
PATCH /api/admin/devices/:id
{ "meta": { "faceGroup": "floor-3" } }
```

没有配置时使用控制面 `FACE_DEFAULT_GROUP`。人员登记时也要使用同一个 group（后台“人脸”弹窗里的“1:N 分组”），否则不会被该设备检索到。

### 4.6 L2 与 IR 可选（off / optional / required）

`securityLevel=L2` 与 `irMode` 是设备 `meta` 上的两个独立开关：L2 决定“卡/PIN 必选、关闭 1:N”，`irMode` 决定“这次是否要 IR 活体”。控制面把两者签进票据，face-service 按票据执行：

| `irMode` | 请求 | face-service 行为 | 回执 |
| --- | --- | --- | --- |
| `off` | 不带 `irImage` | 忽略 IR，只做 RGB 活体 | 只有 `level/irMode` |
| `optional` | 可带可不带 | 有图且有 provider 才调用；未配置/超时/5xx 标记 `irSkipped` | `irLiveness=false, irSkipped=true`（跳过）；provider 明确判攻击则 `irLiveness=false, irSkipped=false` |
| `required` | 必须带 | 缺图 400 `ir_required`；无 provider 503；provider 故障 503；IR 不通过则拒绝 | 通过时 `irLiveness=true, irSkipped=false` |

要点：

- **L2-Basic ≠ L2-IR**：`L2 + off` 没有 IR 证据，不能宣称防照片/屏幕；要宣称 L2-IR 必须 `required`。
- 控制面消费回执时要求回执 `level/irMode` 与设备当前 meta 一致（403 `face_security_mismatch`），L2 必须 `liveness=true`，`required` 必须 `irLiveness=true` 且未跳过（403 `ir_liveness_required`）。
- `irMode=off` 时 `irImage` 会被完全忽略（连格式都不校验），回执里不会出现 `irLiveness/irSkipped`。
- L2 设备不能做 1:N：控制面签票 403 `face_identify_disabled_for_l2`，face-service 对 L2 identify 票据再 403 `l2_identify_disabled`。
- IR 图只在内存中转发给 provider，不落盘、不进日志；审计只记 `irLiveness/irSkipped/irScore/irReason/irProvider`。
- IR provider 契约：`POST {FACE_IR_LIVENESS_URL}/v1/ir-liveness`，请求 `{ rgb, ir, mime }`，响应 `{ passed, score, reason, provider? }`；未配置 provider 时绝不 mock 通过。

### 4.7 多帧 burst 与共识（off / optional / required）

多帧是可选的采集加固：终端在一次采集窗口内连续抓取多帧 RGB，一起提交；face-service 逐帧分析，再用“一致帧 + 分数稳定性”做共识。多帧提高的是单帧注入/重放的成本，**不等于活体**，也不能替代 IR 或 L2。

设备 `meta.frameMode` 控制策略；旧设备没有该字段按 `off`，不需要升级就继续单帧工作。

| frameMode | 终端 | face-service/控制面 |
| --- | --- | --- |
| `off` | 只接受单帧，兼容旧终端 | 多帧直接 400 `multi_frame_not_allowed`；帧统计不参与判定 |
| `optional` | 可单帧，也可多帧 | 单帧直接放行；多帧要求一致帧达标（verify/identify 还要求分数稳定），否则 `consensus=false` |
| `required` | 必须多帧 | 少于 `minFrames` 返回 400；达到帧数后还必须 `consistentFrames >= minConsistent` 且 `consensus=true` |

三个配置项与共识结论：

- `frameMode`：设备 `meta` 上的模式，控制面写进票据；非法值/缺省按 `off`。
- `minFrames`：要求的最少总帧数。控制面 `FACE_BURST_MIN_FRAMES` 默认 6（2-12），签进票据；仅 `required` 把它当硬门槛。
- `minConsistent`：要求的最少一致帧数。控制面 `FACE_BURST_MIN_CONSISTENT` 默认 4，且不得大于 `minFrames`；`required` 强制，`optional` 在多帧时要求 `min(minConsistent, 实际帧数)`。
- `consensus`：回执里的共识结论。`required` 必须为 true；`optional` 单帧自动为 true，多帧必须为 true；`off` 忽略。

“一致帧”的含义随用途不同：

| 用途 | 逐帧比较 | 一致帧 | 最终结果 |
| --- | --- | --- | --- |
| `enroll` | 每帧都要过质量/活体/模型检查 | 通过检查的帧数（新回执等于总帧数） | 模板 = 各帧 embedding 的归一化均值；单帧时等价旧模板 |
| `verify` | 每帧与 `subject` 的模板比对，阈值 `FACE_MATCH_THRESHOLD`（默认 0.42） | 分数 ≥ 阈值的帧数 | 多帧需一致帧达标且分数标准差 ≤ `FACE_BURST_MAX_SCORE_STD`（默认 0.08） |
| `identify` | 每帧在 `group` 内检索，取每个候选的最好分数 | 首位候选分数 ≥ `FACE_IDENTIFY_THRESHOLD`（默认 0.55）的帧数 | 首位候选还需 `maxScore` 达阈值且共识通过，否则 `no_match` |

请求协议：

```http
POST {faceServiceUrl}/v1/verify
Authorization: Bearer <ticket>
Content-Type: application/json

{
  "images": [
    "data:image/jpeg;base64,...",
    "data:image/jpeg;base64,..."
  ],
  "irImage": "data:image/jpeg;base64,..."
}
```

- `/v1/enroll`、`/v1/verify`、`/v1/identify` 都支持 `images`；旧终端的单个 `image` 仍按单帧处理（`off`/`optional` 放行，`required` 会 400 `insufficient_frames`）。同时出现时只按 `images` 处理。
- `images` 为空 → 400 `missing_image`；不是数组 → 400 `invalid_images`；超过单请求上限 → 400 `too_many_frames`；某一帧不是合法图片 → 400 `invalid_image`（不消费票据，可重采后重试）。单帧默认上限 2 MB，请求体上限随最大帧数放大。
- `required` 下帧数不足 → 400 `insufficient_frames`，在消费票据之前返回，**同一张票补足帧后仍可重试**。verify/identify 达到帧数但一致性不通过时返回 `200` + `no_match` 回执，`consensus=false`，票据已消费；enroll 任一帧质量/活体失败则返回 422，不签回执。
- `irImage` 仍然只有一张：face-service 只用第一帧 RGB 与它配对调用 IR provider，不会为每一帧重复调用 IR。多帧只增加 RGB 证据。

默认与建议：

- 支持多帧的新终端建议 `optional`：正常采集多帧，网络/算力不足时单帧也能工作。
- 旧终端/未配置设备保持 `off`；`off` 发多帧会 400 `multi_frame_not_allowed`；`required` 会直接挡住只发单帧的旧终端（400 `insufficient_frames`），不要在存量设备上直接开。
- 高安全点位（如需 `L2 + irMode=required`）用 `required`，并同时保证 `minFrames/minConsistent` 与现场采集能力匹配；多帧和 IR 是两个独立开关，`required` 多帧不能代替 IR。
- 1:N 对帧间稳定性更敏感，建议至少 `optional`；但 `required` 会增加每次识别等待时间，通行速度优先的点位优先用卡/PIN + 1:1，再考虑 1:1 多帧。

## 5. 协议

所有内部票据/回执都是 Ed25519 签名的紧凑 JWS（`alg=EdDSA`），不使用 HMAC 共享密钥。

### 5.1 票据 claim

```json
{
  "iss": "enevts-control-plane",
  "aud": "enevts-face-service",
  "sub": "subject uuid",
  "jti": "一次性票据 id",
  "purpose": "enroll | verify | identify",
  "challenge": "控制面挑战 id",
  "dev": "设备 publicId",
  "nonce": "一次性 nonce",
  "level": "L1 | L2",
  "irMode": "off | optional | required",
  "frameMode": "off | optional | required",
  "minFrames": 6,
  "minConsistent": 4,
  "iat": 1796727000,
  "exp": 1796727060,
  "v": 1
}
```

`level/irMode` 由控制面按设备 `meta.securityLevel/meta.irMode` 签发；旧票据不带时按 `L1/off` 解释。`irMode=required` 时请求必须带 `irImage`，`optional` 可跳过（回执 `irSkipped=true`），`off` 不处理 IR。

`frameMode/minFrames/minConsistent` 由控制面按设备 `meta.frameMode` 和 `FACE_BURST_MIN_FRAMES/FACE_BURST_MIN_CONSISTENT` 签发；旧票据不带时按 `off` + 单帧解释。`required` 时请求帧数不得少于 `minFrames`，多帧一致性还必须达到 `minConsistent`。

- TTL 默认 60 秒，代码上限 300 秒；
- 人脸服务在验票后、读完请求体并计算请求指纹后消费 `jti`；缺 `irImage`/IR provider 未配置等前置校验在消费前拒绝（票据仍可用），引擎/IR provider 运行故障在消费后发生（不退票）。重复使用返回 `409 ticket_reused`；
- 票据只含 subject_id，不含姓名/手机号/工号。

### 5.2 回执 claim

```json
{
  "iss": "enevts-face-service",
  "aud": "enevts-control-plane",
  "sub": "subject uuid",
  "jti": "对应票据 jti",
  "challenge": "对应挑战 id",
  "purpose": "enroll | verify | identify",
  "dev": "设备 publicId",
  "nonce": "一次性 nonce",
  "outcome": "enrolled | match | no_match | identified",
  "liveness": true,
  "level": "L1 | L2",
  "irMode": "off | optional | required",
  "irLiveness": true,
  "irSkipped": false,
  "frameCount": 6,
  "consistentFrames": 6,
  "consensus": true,
  "group": "floor-3",
  "matches": [{ "sub": "subject uuid" }],
  "templateVersion": 1796727000,
  "model": "seetaface6-resnet50-1024",
  "iat": 1796727001,
  "exp": 1796727061,
  "v": 1
}
```

`level/irMode` 总是带；`irLiveness/irSkipped` 只在 `irMode != off` 时出现（`off` 时不出现，避免把“没做 IR”写成“IR 通过”）。`required` 通过时必须是 `irLiveness=true, irSkipped=false`；`optional` 跳过是 `irLiveness=false, irSkipped=true`；provider 明确判攻击是 `irLiveness=false, irSkipped=false`。

`frameCount/consistentFrames/consensus` 是新回执都会带的帧统计；旧回执没有这三个字段，按 `0/0/false` 解释。`consistentFrames` 不得大于 `frameCount`。控制面按设备**当前** `frameMode` 校验：`off` 忽略；`optional` 在 `frameCount<=1` 时放行，多帧必须 `consensus=true`；`required` 必须同时满足 `frameCount>=minFrames`、`consistentFrames>=minConsistent`、`consensus=true`。旧回执在 `required` 设备上会被拒绝。

控制面校验：签名、iss/aud、TTL、`challenge`/`jti`/`sub`/`dev`/`group`/`nonce` 与本次挑战一致、挑战未过期未消费、人员/同意仍有效；回执 `level/irMode` 还必须等于设备**当前** meta，否则 403 `face_security_mismatch`。正向结果（match/identified/enrolled）帧策略不满足才返回 403 `frame_consensus_required`；no_match/liveness 失败仍返回 200 + verified=false。任何一项不满足都拒绝。

**回执里没有 `score`**。分数只保留在人脸服务的审计表里，避免终端从 JWS payload 里读出分数来试探阈值。1:N 回执只带命中候选的 `sub`，不带分数。

## 6. 设备接口

均需现有设备令牌 + HMAC 签名（见 [device-integration.md](device-integration.md)）。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/device/face/enroll-ticket` | `{ personUid, code }` → enroll 票据 |
| POST | `/api/device/face/enroll-result` | `{ receipt }` → 登记完成 |
| POST | `/api/device/face/verify-challenge` | `{ personUid }` → verify 票据 |
| POST | `/api/device/face/verify-result` | `{ receipt }` → 核验结果 |
| POST | `/api/device/face/identify-challenge` | 无 body → 1:N 票据（需 `FACE_IDENTIFY_ENABLED=true`） |
| POST | `/api/device/face/identify-result` | `{ receipt }` → 1:N 识别结果 |

错误码：

| HTTP | `data.code` | 含义 |
| --- | --- | --- |
| 403 | `consent_expired` | 同意保存期限已到，需重新取得同意 |
| 404 | `face_not_enrolled` | 未登记/已删除/已停用 |
| 409 | `enroll_code_used` | 登记码已被使用 |
| 409 | `challenge_used` | 回执已消费（重放） |
| 410 | `enroll_code_expired` | 登记码过期 |
| 410 | `challenge_expired` | 挑战过期 |
| 422 | `invalid_enroll_code` | 登记码错误 |
| 403 | `face_identify_disabled_for_l2` | L2 设备关闭 1:N，只能用卡/PIN + 1:1 |
| 403 | `face_security_mismatch` | 回执 `level/irMode` 与设备当前 meta 不一致 |
| 403 | `ir_liveness_required` | L2+required 但 IR 未通过/未使用 |
| 403 | `frame_consensus_required` | 正向结果的帧统计不满足设备当前 `frameMode`（含旧回执遇到 `required`）；重新换票采集。no_match 不走该错误 |
| 503 | `face_disabled` | 控制面未开启人脸 |
| 503 | `face_identify_disabled` | 控制面未开启 1:N |
| 503 | `group_too_large` | 该分组模板数超过 1:N 上限，改用 1:1 |
| 502 | `face_service_unavailable` | 人脸服务不可达（删除） |

## 7. 人脸服务接口

| 方法 | 路径 | 认证 | 说明 |
| --- | --- | --- | --- |
| GET | `/health` | 无 | 服务名/版本/引擎名/1:N 开关/`irLivenessConfigured` |
| POST | `/v1/enroll` | 票据（purpose=enroll） | 采集 + 活体 + 提特征 + 加密存储 |
| POST | `/v1/verify` | 票据（purpose=verify） | 活体 + 解密模板 + 1:1 比对 |
| POST | `/v1/identify` | 票据（purpose=identify） | 组内 1:N 检索，只返回候选 subject |
| POST | `/v1/admin/delete` | 管理 JWS（admin_delete） | 删除模板，签删除回执 |
| GET | `/v1/admin/stats` | 管理 JWS（admin_stats） | 模板数量等运维指标 |

`/v1/enroll` 和 `/v1/verify` 的请求：

```json
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."], "irImage": "data:image/jpeg;base64,..." }
```

`images` 是多帧数组；旧终端仍可只发 `image` 单帧，两者择一。`irImage` 可选，仅 L2 票据使用；`irMode=required` 时必须提供，`optional` 可省略，`off` 会被忽略。支持 `image/jpeg`、`image/png`、`image/webp`，单图默认上限 2 MB（RGB/IR 各自计算，多帧按每帧计算）。响应只返回 `receipt`，不返回向量、分数或模板。

L2/IR 相关错误（直接由 face-service 返回给终端）：

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 400 | `missing_image` | `image`/`images` 为空 |
| 400 | `invalid_images` | `images` 不是字符串数组 |
| 400 | `too_many_frames` | 帧数超过单请求上限（默认 12，受 `FACE_BURST_MAX_FRAMES` 控制） |
| 400 | `insufficient_frames` | `required` 票据帧数不足；票据未消费，补帧后可用同一张票重试 |
| 400 | `invalid_image` | 某一帧不是合法 base64 图片；票据未消费 |
| 413 | `image_too_large` | 单帧超过 2 MB（每帧独立计算） |
| 400 | `ir_required` | `required` 模式缺 `irImage`；票据未消费，补齐后可重试 |
| 400 | `invalid_ir_image` | `irImage` 不是合法图片；票据未消费 |
| 413 | `ir_image_too_large` | IR 图超过单图上限 |
| 403 | `l2_identify_disabled` | L2 票据调用 `/v1/identify`（1:N 关闭） |
| 503 | `ir_liveness_unavailable` | `required` 且 provider 未配置/超时/不可达/5xx；**不降级为纯 RGB** |
| 200 | `receipt.irSkipped=true` | `optional` 下未使用 IR（无图/provider 不可用），审计可见 |
| 200 | `receipt.consensus=false` | 多帧不一致或分数不稳定；回执 `outcome=no_match`，不是 HTTP 错误 |

422 `liveness_failed` 也覆盖“IR 明确判攻击”的登记场景；`required` 的 provider 故障不签回执。浏览器/终端不要把这些错误当“通过”，也不要拿已消费的票据重试（重新换票）。

## 8. 加密与密钥

### 8.1 信封加密

```
FACE_MASTER_KEY（32 字节，只在人脸服务）
   └─HKDF─▶ KEK（AES-256-GCM）
              └─包裹每个 subject 的随机 DEK
                         └─AES-256-GCM 加密模板 JSON
```

- 一个 subject 一个 DEK；数据库里只有 `key_wrapped` 和 `template_ciphertext`；
- 拖库但没有主密钥，拿不到可用向量；
- 主密钥建议放 KMS/HSM，通过启动注入或 KMS 解密后注入环境变量；
- 轮换：新主密钥放 `FACE_MASTER_KEY`，旧主密钥放 `FACE_MASTER_KEY_PREVIOUS`（逗号分隔），旧模板仍可解密；再跑一次重加密/重新登记后移除旧密钥。
- 删除：`PRAGMA secure_delete=ON` + `wal_checkpoint(TRUNCATE)`；需要更强保证时设 `FACE_VACUUM_ON_DELETE=true`（会加锁、变慢）。备份/快照要单独设置保留期，删除回执只证明在线库已删。

### 8.2 密钥生成

```bash
pnpm face:keys
# 输出 data/face-keys.env（权限 600）
```

生成四把 Ed25519 密钥 + 一个模板主密钥，并拆成 `face-control.env` / `face-service.env`：

| 变量 | 控制面 | 人脸服务 |
| --- | --- | --- |
| `FACE_TICKET_PRIVATE_KEY` | ✅ 签票 | ❌ |
| `FACE_TICKET_PUBLIC_KEY` | ❌ | ✅ 验票 |
| `FACE_RESULT_PRIVATE_KEY` | ❌ | ✅ 签回执 |
| `FACE_RESULT_PUBLIC_KEY` | ✅ 验回执 | ❌ |
| `FACE_MASTER_KEY` | ❌ | ✅ |
| `FACE_IDENTIFY_ENABLED` | ✅（是否允许 1:N） | ✅（是否开放 /v1/identify） |
| `FACE_DEFAULT_GROUP` | ✅ | ✅ |
| `FACE_IDENTIFY_THRESHOLD` | ❌ | ✅ |
| `FACE_IDENTIFY_TOP_K` | ❌ | ✅ |
| `FACE_IDENTIFY_MAX_TEMPLATES` | ❌ | ✅ |
| `FACE_IDENTIFY_GROUPS` | ❌ | ✅（逗号分隔的分组白名单） |
| `FACE_IR_LIVENESS_URL` | ❌ | ✅（L2 IR 活体 provider 根地址；不配时 required 503） |
| `FACE_IR_LIVENESS_TOKEN` | ❌ | ✅（可选 Bearer token） |
| `FACE_IR_LIVENESS_TIMEOUT_MS` | ❌ | ✅（默认 3000ms） |
| `FACE_BURST_MIN_FRAMES` | ✅（默认 6，范围 2-12） | ✅（旧票据兜底，默认 6） |
| `FACE_BURST_MIN_CONSISTENT` | ✅（默认 4，不得大于 minFrames） | ✅（旧票据兜底，默认 4） |
| `FACE_BURST_MAX_FRAMES` | ❌ | ✅（单请求最多帧数，默认 12，范围 1-16） |
| `FACE_BURST_MAX_SCORE_STD` | ❌ | ✅（多帧分数标准差上限，默认 0.08） |
| `FACE_BURST_MIN_PAIRWISE` | ❌ | ✅（登记帧间平均余弦下限，默认 0.45；低于它的帧视为离群） |

L2/IR 参数：

- `FACE_IR_LIVENESS_URL` 指向独立的 IR 活体服务（`POST /v1/ir-liveness`），**不是** SeetaFace6 引擎；SeetaFace6 的活体是 RGB FAS，不能当 IR 用。
- 不配置 provider 时：`required` 返回 503（fail-closed），`optional` 标记 `irSkipped=true`；绝不 mock 成通过。
- `GET /health` 返回 `irLivenessConfigured`，可用于确认 provider 是否接上；IR 图不落盘，日志不打印 base64。
- 设备侧还需在控制面设置 `meta.securityLevel=L2` 与 `meta.irMode`，否则票据不会带 L2/IR 语义（旧票据按 `L1/off` 解释）。

多帧参数：

- 控制面签票时把 `FACE_BURST_MIN_FRAMES/FACE_BURST_MIN_CONSISTENT` 写进票据；人脸服务以票据为准，本地同名变量只用于没有这些 claim 的旧票据。
- `FACE_BURST_MAX_FRAMES` 是单请求硬上限；`required` 票据的 `minFrames` 若大于它，人脸服务会临时放宽到 `minFrames`，不会悄悄降低策略。
- `FACE_BURST_MAX_SCORE_STD` 只用于 verify/identify 的多帧稳定性判断；enroll 的“一致”由帧间两两余弦 `FACE_BURST_MIN_PAIRWISE` 判断，离群帧不参与模板。
- `minFrames/minConsistent` 随票据固定，改控制面配置只影响新签发的票据；`FACE_BURST_MAX_FRAMES/FACE_BURST_MAX_SCORE_STD` 是人脸服务运行时配置，改动后需重启人脸服务并对所有请求生效。

1:N 参数建议：

- `FACE_IDENTIFY_THRESHOLD` 高于 1:1 阈值（默认 0.55 vs 0.42），用真实数据调；
- `FACE_IDENTIFY_TOP_K` 默认 1，最多 5；控制面只用第一个候选；
- `FACE_IDENTIFY_MAX_TEMPLATES` 默认 2000；超过直接拒绝，强制改用 1:1，避免在超大库上做全量解密比对；
- `FACE_IDENTIFY_GROUPS` 可以再收紧白名单（例如只允许 `floor-3,floor-4`）；留空表示所有分组都允许，但仍受 `FACE_IDENTIFY_ENABLED` 控制。

**不要把整份 `face-keys.env` 同时注入两个服务。** 控制面只需要上半段，人脸服务只需要下半段。

## 9. 部署与网络

```
公网/门禁网                 DMZ / 内网
─────────                 ─────────────────────────────
终端 ──TLS──▶ 控制面       控制面 ──JWS/HTTPS──▶ 人脸服务
  │                          │                    │
  └────────TLS──────────────▶└───────────────────▶│
                          人脸服务只允许终端网段 + 控制面访问
```

建议：

1. 两个进程、两个数据库、两组密钥；不要在同一台机器上共用一个 DB 文件。
2. 人脸服务默认只监听 `127.0.0.1:3100`；需要终端直连时放内网/独立 VPC，前面加 mTLS 或网关，不要直接暴露公网。
3. 控制面到人脸服务的删除请求走内网；生产可用 mTLS。
4. 人脸服务不连外网；真实引擎如果在另一台机器，只放行到引擎端口。
5. 日志只记录 requestId、状态、耗时、错误码；**不要记录图片、base64、向量、票据全文**。
6. 数据库账号分离：控制面账号没有人脸库权限；人脸服务账号没有控制面库权限。
7. 监控：`/health`、5xx、活体失败率、`no_match` 率、引擎延迟、模板删除失败、`ticket_reused` 突增。

## 10. 合规对应

- **单独同意**：控制面 `face_subjects` 记录版本、时间、经办人、备注；生成登记码前必须勾选同意。
- **保存期限**：`retention_until` 到期后控制面拒绝新的验证；管理员可重新取得同意并续期。
- **删除/撤回**：删除请求 → 人脸服务删模板 → 删除回执 → 控制面审计；备份保留期要单独说明。
- **最小化**：图像不经过控制面、原图不落盘、日志脱敏、只存 subject_id。
- **影响评估**：上线前做个人信息保护影响评估（PIA），把 1:1/1:N、活体方式、保存期限、委托处理写清楚。
- **备案**：存储人脸信息达到 10 万人量级时，按《人脸识别技术应用安全管理办法》向网信部门备案。
- **默认设备内处理**：办法第八条要求人脸信息默认存储于设备内；上传服务器需要单独同意或法律依据。当前方案是“终端采集 + 服务端模板”，必须确保同意文本覆盖“上传至人脸服务处理”。如果终端有安全芯片，优先评估边缘方案（活体/比对在终端完成，服务器只收签名结果）。

## 11. 安全清单

- [ ] 活体：根据场景选 RGB 动作/深度/红外/结构光；高风险场景不要只靠单张 RGB。
- [ ] L2/IR：`irMode=required` 必须配真实 IR provider，缺图 400、无 provider 503，不降级为纯 RGB；`optional` 的 `irSkipped` 要进审计，不能对外宣称 IR 通过；`off` 只能定位 L2-Basic。
- [ ] 多帧：`required` 必须达到 `minFrames/minConsistent` 且 `consensus=true`；旧终端单帧遇到 `required` 会 400；`optional` 必须验证单帧兼容。多帧只是终端侧证据，不能替代活体/IR，帧数/一致性由终端采集质量决定。
- [ ] 防注入：虚拟摄像头、被 hook 的 SDK 比照片更常见；终端做完整性检测，高风险用有硬件证明的采集链路。
- [ ] 票据：短 TTL、一次性 `jti`、绑定设备/subject/nonce/用途；人脸服务验签后再处理，控制面消费时比对 `nonce` 和端点 purpose。
- [ ] 回执：控制面只信签名；同一回执只能消费一次；跨设备/跨 challenge 直接拒绝。
- [ ] 阈值：默认余弦 0.42，按场景用真实数据调 FAR/FRR；阈值只放服务端配置，不发终端。
- [ ] 1:N：默认关闭；只在小组内开启；按 `group` 强隔离；设置独立阈值、TopK 和最大模板数；记录每次 1:N 尝试。
- [ ] 限流：设备、subject、IP 三层；失败/异常触发备用验证（卡、PIN、人工）。
- [ ] 审计：同意、登记、验证、删除、管理员操作都留痕；审计日志不可被普通运维改。
- [ ] 密钥：私钥只在对应服务；定期轮换；HSM/KMS 托管主密钥；备份加密。
- [ ] 供应链：模型/引擎的商用授权、镜像签名、依赖漏洞扫描。
- [ ] 渗透：照片、视频、换脸、虚拟摄像头、重放、越权、拖库场景都要测。

## 11.1 残余风险

分离降低的是“单点被攻破就同时拿到人脸 + 身份”的风险，不是消灭风险：

- 同时拿到控制面库（`person_id ↔ subject_id`）和人脸服务库 + 主密钥，仍然可以重新关联；两边备份、日志、监控系统也要按同样等级保护。
- 人脸服务的管理员/运维能删除模板、看审计和分数，但不能在没有主密钥时解密模板；控制面管理员能发票据，但不能导出模板。
- `subject_id`、设备、时间、分数等元数据会暴露“谁在何时尝试过”，仍属于敏感信息，按最小化保留。
- 人脸服务被完全控制时，攻击者可以伪造“通过”的回执；所以人脸服务的镜像、主机、密钥、发布流程都要按高安全等级管理。
- 终端被完全控制时，攻击者可以注入图像/绕过活体；硬件证明、完整性检测和备用验证是必要的，不能只靠服务端。

## 12. 本地运行

```bash
# 1. 生成密钥：会写三个文件，按服务分别注入
pnpm face:keys
# → data/face-control.env  只给控制面
# → data/face-service.env  只给人脸服务
# → data/face-keys.env     完整参考，不要整份同时注入两个服务

# 2. 人脸服务（终端 1）
set -a; . data/face-service.env; set +a
FACE_DB_PATH=./data/face.db pnpm face:start

# 3. 控制面（终端 2）：把 data/face-control.env 合并进 .env 后重启
pnpm dev

# 4. 测试
pnpm face:test        # 人脸协议/加密/向量 + 独立服务 + 跨服务流程
pnpm test:unit        # 全部单元测试
pnpm test:e2e         # 全部端到端测试
```

默认 `FACE_PROVIDER=http`：把分析委托给独立 `face-engine`（SeetaFace6 ResNet50-1024），真实检测/对齐/活体/提特征。`FACE_PROVIDER=mock` 只用于单测和协议联调，**生产禁止使用**；mock 用 `MOCKFACE:<seed>` 生成确定性向量，`NOLIVE` 模拟活体失败。

## 13. 接入真实引擎

人脸服务通过 `FACE_PROVIDER=http` 把分析委托给独立引擎。本仓库的 [face-engine](../face-engine/README.md) 已实现真实 SeetaFace6（ResNet50-1024），启动后把 `FACE_ENGINE_URL` 指向它即可。

契约：

```http
POST {FACE_ENGINE_URL}/v1/analyze
Authorization: Bearer {FACE_ENGINE_TOKEN}
Content-Type: application/json

{
  "image": "<base64，不含 data URL 前缀>",
  "mime": "image/jpeg",
  "irImage": "<base64，L2 可选；与 image 同一终端/同一挑战>",
  "irMime": "image/jpeg",
  "purpose": "enroll | verify | identify",
  "want": ["embedding", "liveness", "quality", "landmarks", "irLiveness"]
}
```

`irImage/irMime` 与 `want` 里的 `irLiveness` 是 L2 的可选扩展；不带 `irImage` 时引擎按原有 RGB 逻辑工作（向后兼容）。

响应：

```json
{
  "embedding": [0.01, -0.02, "..."],
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "engineVersion": "6.1.0",
  "liveness": { "passed": true, "real": 1.0, "spoof": 0.0, "fuzzy": 0.0, "score": 1.0 },
  "irLiveness": { "passed": true, "score": 0.93, "reason": "real_face", "provider": "vendor-ir-v1" },
  "quality": { "passed": true, "score": 0.55, "blur": 0.30, "size": 117, "yaw": null, "pitch": null, "roll": null }
}
```

要求：

- `embedding` 维度 32–4096，有限数值；服务端会做 L2 归一化；
- `quality.passed=false` 时人脸服务返回 422 `quality_failed`，终端应重新采集；
- `model + dim` 必须与已登记模板一致，不一致返回 503 `engine_model_mismatch`，**不能静默按 no_match 处理**；
- 活体 `passed` 必须是引擎判定，不要用固定值；
- `irLiveness.passed/score/reason` 必须由真正消费 IR 的算法给出；**不能把 RGB FAS 的结论复制成 IR 结论**，IR 是第二光谱，不是 RGB 的别名；
- 引擎不落盘原图，日志不打印图像/向量/base64；
- 引擎单独限流、单独监控；超时/5xx 时人脸服务返回 `503 engine_unavailable`，终端应走备用验证。

**L2 策略（与 `/v1/analyze` 的分工）**：

- face-service 判断 L2/IR 的依据是**票据里的 `level/irMode`**，不是请求体里有没有 `irImage`；终端不能靠“自己声明 IR”获得放行。
- `irMode=required`：缺 `irImage` → `400 ir_required`（消费票据前）；未配置 IR provider → `503 ir_liveness_unavailable`（消费前）；provider 超时/不可达/5xx → `503 ir_liveness_unavailable`（票据已消费，需重新换票）；IR 明确不通过 → 拒绝。
- `irMode=optional`：没有 `irImage` 或 provider 不可用 → 回执 `irSkipped=true`，按 RGB 结果；provider 明确判攻击 → 拒绝（`irSkipped=false`）。
- `irMode=off`：完全忽略 `irImage`，回执不出现 `irLiveness/irSkipped`；只能定位为 L2-Basic，不能宣称 IR 防伪。
- 当前实现：本仓库 SeetaFace6 引擎只处理 RGB，**不消费 `irImage`**；face-service 的 L2 IR 活体走独立 provider（`POST {FACE_IR_LIVENESS_URL}/v1/ir-liveness`，见第 4.6/8 节）。因此 `required` 必须另配 provider，不能指望 SeetaFace6 返回 `irLiveness`。上面的 `irImage/irLiveness` 是为自带 IR 活体的商用引擎预留的契约；要让它参与放行，还需要在 face-service 增加“从引擎结果取 `irLiveness`”的适配（当前未实现，不要按已支持部署）。

参考实现：InsightFace（ArcFace）自建推理服务、CompreFace、或其他支持 1:1 embedding 的引擎。注意模型商用授权，以及“不要直接存公开模型的原始向量、至少做可撤销变换”的要求。

## 14. 终端伪代码

```text
# 验证
1. 读卡/输入工号 → personUid
2. 调 /api/device/face/verify-challenge（HMAC）
3. 取 ticket、faceServiceUrl
4. 按票据/设备 irMode 采集 RGB（required 必须同时采 IR；optional 有则采；off 不采）
5. 支持多帧时连续采集 6 帧 RGB；required 帧数不足会 400 insufficient_frames，补帧后可用同一张票重发
6. POST {faceServiceUrl}/v1/verify  { images: [...], irImage?, Authorization: Bearer ticket }
7. 拿 receipt → POST /api/device/face/verify-result
8. verified=true 才开门；required 的帧数/一致性/IR 由控制面按回执校验，不满足返回 403 frame_consensus_required / ir_liveness_required
9. verified=false、403、503、网络失败走 PIN/卡/人工；required 的 IR 故障、帧共识失败都要重新换票，不要改回执或无限重采
```

终端不要：

- 把图像发给控制面；
- 缓存票据或回执；
- 自己解码/修改 receipt；
- 用分数做本地判断；
- 在日志里打印 base64、ticket、receipt。

## 15. 后续演进

1. **边缘优先**：终端有安全芯片/算力时，活体+比对在终端完成，服务器只收设备签名的“验证通过”；中心人脸服务只用于找回/漫游。
2. **1:N 小库（已实现）**：票据带 `group`，人脸服务按 group 分区检索，只返回 subject_id；单独阈值与上限，默认关闭。下一步是把分组管理做成后台正式功能，并支持 pgvector/Milvus 索引。
3. **可撤销模板**：对向量做带密钥的随机变换，泄露后换密钥重新登记，而不是换脸。
4. **KMS/HSM**：主密钥不落环境变量，启动时从 KMS 解封；密钥轮换自动化。
5. **多引擎**：按租户/场景路由不同模型，模板记录 `model`，换模型时要求重新登记。
