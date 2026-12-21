# 人脸服务契约

本文是控制面与人脸服务之间、人脸服务与人脸引擎之间的**唯一接口权威**。第三方实现人脸服务或人脸引擎时，只需满足本文，不需要读控制面代码。

与 [face-service.md](face-service.md) 的分工：该文解释设计和部署；本文定义线上字节级的协议。两者冲突时以本文为准，并修正 face-service.md。

实现状态：当前参考实现在 `face-service/`，协议常量与校验在 `shared/face-protocol.ts`。未来拆分仓库时，协议包应整体发布，人脸服务不得直接引用控制面目录。

## 1. 信任边界

| 角色 | 持有 | 不持有 |
| --- | --- | --- |
| 控制面 | 票据私钥、回执公钥、人员/设备/同意/审计数据 | 模板、向量、主加密密钥 |
| 人脸服务 | 票据公钥、回执私钥、模板主密钥、加密模板 | 姓名、手机号、工号 |
| 人脸引擎 | 无业务密钥（可选共享 Bearer token） | 任何 subject 标识、模板 |
| 终端 | 只拿到票据和回执 JWS 字符串 | 任何私钥，不能自行判定通过 |

- 控制面与人脸服务之间只通过本文的 JWS 交换信息；禁止共享数据库。
- 人脸服务只知道 `subject_id`（UUID）。
- 人脸引擎只处理单张 RGB 图像；不知道 subject，不落盘、不记录图像/向量。

## 2. 版本与传输

- 协议版本：`v = 1`（`FACE_PROTOCOL_VERSION`）。所有 claims 必须带 `v`；未知 `v` 必须拒绝。
- 传输：HTTP/JSON。人脸服务应部署在 TLS 或内网中（`FACE_TLS_CERT/FACE_TLS_KEY` 可选）。
- 请求 `Content-Type` 必须是 `application/json`，否则 415。
- 响应统一格式：
  - 成功：`{ "ok": true, ... }`
  - 失败：`{ "ok": false, "error": { "code": "...", "message": "..." } }`
  - 每个响应带 `x-request-id`；可接收请求的 `x-request-id` 并原样回显。
  - 所有响应 `cache-control: no-store`。

## 3. JWS 格式与密钥

所有票据、回执、管理请求、删除回执都是 **Ed25519 签名的紧凑 JWS**：

- Header：`{"alg":"EdDSA","typ":"JWT"}`，可选 `kid`（密钥标识，用于轮换）。
- Payload：JSON claims，字节数不超过 4096。
- 验证方必须：
  1. 只接受 `alg=EdDSA`；
  2. 若 header 带 `kid` 且与配置的 kid 不同，拒绝（`bad_kid`）；
  3. token 长度 16–8192 字符；
  4. 校验 `iss`、`aud`（`aud` 可为字符串或数组）；
  5. 校验 `iat`、`exp`：`exp > iat`，`exp - iat ≤ maxTtlSec`，时钟容差默认 30 秒；
  6. 校验对应 claims 的业务规则（见第 4 节）。

密钥方向（不得反用）：

| 用途 | 签名方 | 验证方 | 环境变量（参考实现） |
| --- | --- | --- | --- |
| 票据（含管理请求） | 控制面 | 人脸服务 | `FACE_TICKET_PRIVATE_KEY` / `FACE_TICKET_PUBLIC_KEY` |
| 回执、删除回执 | 人脸服务 | 控制面 | `FACE_RESULT_PRIVATE_KEY` / `FACE_RESULT_PUBLIC_KEY` |

轮换：参考实现每个方向只配置一个 kid（`FACE_TICKET_KID` / `FACE_RESULT_KID`），不同时接受新旧公钥；轮换需要更新配置并重启。新实现若要求无停机轮换，应同时接受新旧 kid，直到旧 token 的 TTL 过期。

密钥以 DER 编码 base64url 传递（PKCS8 私钥、SPKI 公钥）。

## 4. Claims

### 4.1 票据（控制面 → 人脸服务）

`iss = "enevts-control-plane"`，`aud = "enevts-face-service"`，TTL ≤ 300 秒（控制面默认签 60 秒）。

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `sub` | ✅ | subject UUID；identify 时可为 `00000000-0000-0000-0000-000000000000` |
| `jti` | ✅ | 16–128 字符，一次性 |
| `purpose` | ✅ | `enroll` \| `verify` \| `identify` |
| `challenge` | ✅ | 控制面挑战 id，回执原样带回 |
| `dev` | ✅ | 设备 publicId |
| `nonce` | ✅ | 控制面一次性随机值，回执原样带回 |
| `group` | 可选 | 分组名，匹配 `^[A-Za-z0-9_.:-]{1,64}$` |
| `level` | 可选 | `L1` \| `L2`；缺省按 `L1` |
| `frameMode` | 可选 | `off` \| `optional` \| `required`；缺省按 `off` |
| `minFrames` | 可选 | 2–12；仅 `required` 强制；缺省按 6 |
| `minConsistent` | 可选 | 不得大于 `minFrames`；缺省按 4 |
| `iat`, `exp`, `v` | ✅ | 见第 3 节 |

- 票据只含 subject_id，不含姓名、手机号、工号。
- 人脸服务在验票后、读完请求体并计算请求指纹后**消费 jti**（一次性）。
- 旧票据不带 `level/frameMode/minFrames/minConsistent` 时，分别按 `L1` / `off` / 服务本地默认值解释。

### 4.2 回执（人脸服务 → 控制面）

`iss = "enevts-face-service"`，`aud = "enevts-control-plane"`，TTL ≤ 120 秒（服务签 60 秒）。

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `sub` | ✅ | 与票据一致（identify 为 nil UUID） |
| `jti` | ✅ | 对应票据 jti |
| `challenge`, `purpose`, `dev`, `nonce` | ✅ | 与票据一致 |
| `group` | 可选 | 与票据一致 |
| `outcome` | ✅ | `enrolled` \| `match` \| `no_match` \| `identified` |
| `liveness` | ✅ | boolean |
| `level` | 可选 | 回执沿用票据；缺省 `L1` |
| `frameCount` | 可选 | 本次总帧数；缺省视为 0 |
| `consistentFrames` | 可选 | 不得大于 `frameCount`；缺省 0 |
| `consensus` | 可选 | boolean；缺省 false |
| `matches` | 1:N 必填 | `[{ "sub": "uuid" }]`，最多 5 个；1:1 不带 |
| `templateVersion` | 可选 | 模板版本号 |
| `model` | 可选 | 模板所用模型标识 |

约束：

- **回执不含分数**。`score` 只允许在人脸服务的审计表里。
- 1:N 回执只带命中候选的 `sub`。
- `outcome=enrolled` 只用于 enroll；`match`/`no_match` 只用于 verify；`identified`/`no_match` 只用于 identify。
- 活体失败时，verify/identify 仍签回执：`outcome=no_match` 且 `liveness=false`。

### 4.3 管理请求（控制面 → 人脸服务）

`iss = "enevts-control-plane"`，`aud = "enevts-face-admin"`，TTL ≤ 120 秒，使用票据私钥签名。

| `purpose` | `sub` | 额外字段 | 人脸服务是否消费 jti |
| --- | --- | --- | --- |
| `admin_delete` | subject UUID | 无 | 是（一次性） |
| `admin_stats` | 固定 `"stats"` | 无 | 否（窗口内可重放，只读） |
| `admin_config` | 固定 `"config"` | `identify: { enabled: boolean, groups: string[] }` | 是（一次性） |

- `groups` 最多 32 个，每个匹配分组正则，不得重复。
- `identify` 字段只允许出现在 `admin_config` 中。
- 请求通过 `Authorization: Bearer <jws>` 发送。缺失返回 401 `missing_admin_token`；验签失败返回 401 `invalid_admin_token`；purpose 不匹配返回 403 `forbidden`。

### 4.4 删除回执（人脸服务 → 控制面）

`iss = "enevts-face-service"`，`aud = "enevts-control-plane"`，TTL ≤ 120 秒（服务签 60 秒）。

| 字段 | 规则 |
| --- | --- |
| `sub` | 被删除的 subject UUID |
| `jti` | 对应 `admin_delete` 请求的 jti，防止回执被挪用 |
| `outcome` | 固定 `"deleted"` |

删除回执只证明**在线库已删**，不证明备份/快照已删（见第 6 节）。

## 5. 端点

| 方法 | 路径 | 认证 | 成功状态 | 说明 |
| --- | --- | --- | --- | --- |
| GET | `/health` | 无 | 200 | 服务名、版本、引擎名、1:N 开关、分组白名单 |
| POST | `/v1/enroll` | 票据 `purpose=enroll` | 201 | 采集、活体、质量、多帧一致性、加密存储模板 |
| POST | `/v1/verify` | 票据 `purpose=verify` | 200 | 活体、质量、解密模板、1:1 比对，返回回执 |
| POST | `/v1/identify` | 票据 `purpose=identify` | 200 | 组内 1:N 检索，只返回候选 `sub` |
| POST | `/v1/admin/delete` | 管理请求 `admin_delete` | 200 | 删除模板，返回删除回执 |
| GET | `/v1/admin/stats` | 管理请求 `admin_stats` | 200 | 模板数量等运维指标 |
| POST | `/v1/admin/identify-config` | 管理请求 `admin_config` | 200 | 运行时开关 1:N、更新分组白名单并持久化 |
| 其它 | — | — | 404 `not_found` | |

票据认证：`Authorization: Bearer <ticket>`。

### 5.1 `/health`

```json
{ "ok": true, "service": "enevts-face-service", "version": "...", "provider": "http", "identifyEnabled": false, "identifyGroups": [], "time": "2026-..." }
```

### 5.2 `POST /v1/enroll`、`POST /v1/verify`、`POST /v1/identify`

请求体：

```json
{ "images": ["data:image/jpeg;base64,...", "data:image/jpeg;base64,..."] }
```

- `images` 与旧版单帧 `image` 二选一；同时出现时只按 `images` 处理。
- 支持 `image/jpeg`、`image/png`、`image/webp`，通过文件头（magic bytes）判断，不信任 data URL 的 mime。
- 单帧上限默认 2 MB（`FACE_MAX_IMAGE_BYTES`）；帧数上限默认 12（`FACE_BURST_MAX_FRAMES`，范围 1–16）。
- `frameMode=off` 只允许单帧；非 `off` 模式拒绝重复帧（按图像 sha256 判断）。

响应：

```json
{ "ok": true, "receipt": "<回执 JWS>" }
```

响应只返回 `receipt`，不返回向量、分数或模板。

- `enroll`：`frameMode=required` 时 `frameCount` 必须 ≥ `minFrames`，且每帧与其它帧的平均余弦（登记一致性）达到阈值的帧数须 ≥ `minConsistent`；离群帧不参与模板。
- `verify`/`identify`：多帧之间分数标准差超过 `FACE_BURST_MAX_SCORE_STD` 时，`consensus=false`，回执 `outcome=no_match`，HTTP 仍是 200。

### 5.3 `POST /v1/admin/delete`

```json
{ "ok": true, "deleted": true, "receipt": "<删除回执 JWS>" }
```

- `deleted=false` 表示 subject 本来就不存在；仍返回删除回执（幂等）。

### 5.4 `GET /v1/admin/stats`

```json
{ "ok": true, "service": "enevts-face-service", "version": "...", "provider": "http", "uptimeSec": 0, "stats": { } }
```

`stats` 的字段不属于契约稳定面，控制面不得依赖其中的具体键。

### 5.5 `POST /v1/admin/identify-config`

请求：管理请求（`admin_config`）。响应：

```json
{ "ok": true, "identifyEnabled": true, "identifyGroups": ["floor-3"] }
```

服务必须：立即在内存生效；写入自身持久化存储（重启后仍生效）；记审计。

## 6. 删除语义

- 删除 = 删除该 subject 的模板行，并让其密文不可解。
- 应使用安全删除（参考实现：`PRAGMA secure_delete=ON` + `wal_checkpoint(TRUNCATE)`；`FACE_VACUUM_ON_DELETE=true` 时加强但会加锁）。
- **备份与快照不在删除保证内**。提供方必须单独声明备份保留期。
- 删除回执只证明在线库已删；控制面据此把人员状态标为已删除。
- 删除请求必须幂等；重复的 `admin_delete` 请求因 jti 已消费返回 409 `request_reused`（见第 7 节），控制面应视为已由先前请求完成，或换新 jti 重发。

## 7. 错误码

HTTP 状态与 `error.code` 的组合是契约的一部分。`message` 为人读文本，不得作为判断依据。

### 7.1 通用

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 400 | `invalid_json` | 请求体不是合法 JSON |
| 400 | `invalid_body` | 请求体不是 JSON 对象 |
| 400 | `empty_body` | 请求体为空 |
| 404 | `not_found` | 路径不存在 |
| 413 | `body_too_large` | 请求体超过上限 |
| 415 | `unsupported_media_type` | Content-Type 不是 application/json |
| 429 | `rate_limited` | 限流，带 `Retry-After` 头 |

### 7.2 票据与管理请求

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 401 | `missing_ticket` | 缺少票据 |
| 401 | `invalid_ticket` | 票据验签、iss/aud、TTL、时间或 claims 校验失败 |
| 401 | `missing_admin_token` | 缺少管理请求 |
| 401 | `invalid_admin_token` | 管理请求验签或校验失败 |
| 403 | `forbidden` | 管理请求 purpose 与端点不匹配 |
| 409 | `ticket_reused` | 票据 jti 已消费，或同 jti 换了不同图像 |
| 409 | `request_reused` | 管理请求 jti 已消费 |
| 409 | `subject_not_enrolled` | verify 时 subject 没有模板 |

### 7.3 请求帧

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 400 | `missing_image` | `image`/`images` 缺失或为空 |
| 400 | `invalid_images` | `images` 不是字符串数组 |
| 400 | `too_many_frames` | 帧数超过上限 |
| 400 | `insufficient_frames` | `required` 票据帧数不足；票据未消费，补帧后可用同一张票重试 |
| 400 | `multi_frame_not_allowed` | `frameMode=off` 却提交多帧 |
| 400 | `duplicate_frames` | 非 off 模式多帧包含重复帧 |
| 400 | `invalid_image` | 某帧 base64 无法解码或为空，票据未消费；解码后魔数不是 JPEG/PNG/WebP，票据已消费（引擎调用前拒绝） |
| 413 | `image_too_large` | 单帧超过上限 |

### 7.4 分析结果

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 422 | `no_face` | 引擎没检测到人脸；票据已消费 |
| 422 | `quality_failed` | 引擎质量门不通过；票据已消费 |
| 422 | `liveness_failed` | enroll 活体失败；票据已消费 |
| 422 | `inconsistent_frames` | enroll 多帧之间不是同一个人；票据已消费 |
| 422 | `bad_embedding` | 比对层的向量错误（如样本与模板维度不一致）；引擎返回的非法向量见第 7.6 节，映射为 502 `engine_error` |
| 200 | （receipt） | verify/identify 活体失败、多帧不一致、no_match 都以回执表达，不是 HTTP 错误 |

**票据消费规则**：前置校验（第 7.3 节中标为“票据未消费”的错误，以及 401/409 之前的错误）不消费票据；其余错误发生在消费之后，票据作废，终端必须重新换票。

### 7.5 1:N 与分组

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 403 | `identify_disabled` | 服务未开启 1:N |
| 403 | `identify_group_disabled` | 该分组不在白名单 |
| 403 | `l2_identify_disabled` | L2 票据调用 identify |
| 503 | `group_too_large` | 分组模板数超过 `FACE_IDENTIFY_MAX_TEMPLATES`，改用 1:1 |

### 7.6 引擎相关

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 503 | `engine_unavailable` | 引擎不可达、超时、429、5xx、`overloaded`；`Retry-After: 5` |
| 500 | `engine_auth_failed` | 引擎 401/403 |
| 502 | `engine_error` | 引擎返回其它错误、非 JSON、向量或 dim 不合法 |
| 503 | `engine_model_mismatch` | 引擎 `model`/`dim` 与已登记模板不一致；**不得静默当作 no_match** |
| 503 | `liveness_disabled_for_l2` | L2 设备要求活体，但服务关闭了活体检测 |
| 500 | `template_unavailable` | 模板解密失败（密钥不匹配等） |
| 500 | `internal_error` | 未归类的内部错误，不透传细节 |

## 8. 人脸引擎接口（`POST /v1/analyze`）

人脸服务通过 `FACE_PROVIDER=http` 调用引擎。引擎可以是任何实现本节的服务。

```http
POST {FACE_ENGINE_URL}/v1/analyze
Authorization: Bearer {FACE_ENGINE_TOKEN}   ← 仅当配置了 token 时发送
Content-Type: application/json

{
  "image": "<base64，不含 data URL 前缀>",
  "mime": "image/jpeg | image/png | image/webp",
  "purpose": "enroll | verify | identify"
}
```

当前人脸服务只发送以上三个字段；引擎不得依赖其它请求字段。

成功响应（HTTP 200，JSON）：

```json
{
  "embedding": [0.01, -0.02, "..."],
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "liveness": { "passed": true, "score": 1.0 },
  "quality": { "passed": true, "score": 0.55 }
}
```

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `embedding` | ✅ | 数组，长度 32–4096，每个元素为有限数值；人脸服务会做 L2 归一化 |
| `dim` | 可选 | 若给出，必须等于 `embedding.length` |
| `model` | 可选 | 字符串，最长 64；缺省为 `external-engine`。必须稳定：同一引擎版本的模型标识不变 |
| `modelFamily` | 可选 | 字符串，最长 64 |
| `liveness.passed` | 推荐 | boolean；缺省时按 `score ≥ FACE_LIVENESS_THRESHOLD` 判断 |
| `liveness.score` | ✅ | 0–1 之间的数值；越界会被截断 |
| `quality` | 可选 | 对象。只有给出布尔 `passed` 时才参与质量门；只给分数或缺省视为旧引擎，跳过质量门 |

错误响应（非 200）：

```json
{ "error": { "code": "no_face | bad_image | analyze_timeout | engine_unavailable | overloaded | ...", "message": "..." } }
```

人脸服务对引擎错误的映射：

| 引擎 | 人脸服务结果 |
| --- | --- |
| 401 / 403 | 500 `engine_auth_failed` |
| 400 / 413 / `bad_image` | 400 `invalid_image` |
| `no_face` | 422 `no_face` |
| 504 / `analyze_timeout` | 503 `engine_unavailable` |
| 429 / 5xx / `engine_unavailable` / `overloaded` | 503 `engine_unavailable` |
| 网络不可达 | 503 `engine_unavailable` |
| 其它 | 502 `engine_error` |

引擎要求：

- 引擎只处理单张 RGB 图像；不做 IR。
- 不落盘原图，日志不打印图像、base64 或向量。
- 活体 `passed` 必须由引擎判定，不得返回固定值。
- 引擎超时须小于人脸服务的 `FACE_ENGINE_TIMEOUT_MS`，否则人脸服务会先超时。
- 同一设备在同一 burst 中的多帧必须返回相同的 `model` 与 `dim`，否则人脸服务返回 503 `engine_model_mismatch`。

## 9. 一致性测试清单

以下为黑盒测试用例，任何实现都应能通过。测试应只通过 HTTP 与 JWS 交互，不读取实现内部。

**票据与回执**
1. 签名被篡改的票据返回 401 `invalid_ticket`。
2. `iss`/`aud` 不匹配返回 401 `invalid_ticket`。
3. `exp - iat` 超过 300 秒的票据被拒绝。
4. 同一票据第二次使用：图像与首次相同返回首次的回执（幂等）；图像不同返回 409 `ticket_reused`。
5. `required` 票据帧数不足返回 400 `insufficient_frames`，且票据仍可用于补帧后的请求。
6. 回执中不出现 `score` 字段。
7. 1:N 回执只包含 `matches[].sub`，不含分数。

**管理请求**
8. `admin_delete` 请求被 `admin_stats` 端点使用时返回 403 `forbidden`。
9. 同一 `admin_delete` 请求重放返回 409 `request_reused`。
10. `admin_config` 的 `groups` 含重复项或非法字符时返回 401 `invalid_admin_token`，且运行配置不变。
11. 删除回执的 `jti` 与管理请求一致，`outcome=deleted`。

**引擎映射**
12. 引擎返回 `no_face` 时，人脸服务返回 422 `no_face`。
13. 引擎超时返回 503 `engine_unavailable`，带 `Retry-After`。
14. 引擎 `dim` 与向量长度不一致时返回 502 `engine_error`。
15. 已登记模板 `model` 与引擎不同，返回 503 `engine_model_mismatch`，不返回 no_match。

**帧与一致性**
16. `frameMode=off` 提交两帧返回 400 `multi_frame_not_allowed`。
17. 非 off 模式提交两帧相同图像返回 400 `duplicate_frames`。
18. 图像魔数不是 JPEG/PNG/WebP 返回 400 `invalid_image`，且引擎不被调用。魔数检查在票据消费之后执行，因此同一票据重试返回 409 `ticket_reused`。

**隔离**
19. 回执不含 subject 姓名、手机号、工号、模板内容。
20. `admin_config` 缺少 `identify` 对象返回 401 `invalid_admin_token`（在声明校验阶段拒绝，早于票据消费），且运行配置不变。

## 10. 变更规则

- 新增可选 claim 或可选响应字段：不增加 `v`，两侧都应忽略未知字段。
- 修改字段含义、删除字段、改变必填性或错误码含义：必须增加 `v`，并维持至少一个版本的双读期。
- 新增错误码：允许，但调用方必须把未知 `error.code` 当作失败处理。
- 本文的错误码表与 `shared/face-protocol.ts`、`face-service/src/app.ts` 必须同时修改。
