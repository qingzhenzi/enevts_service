# 独立人脸服务器：完整设计（v1.0）

> 范围：在现有 Enevts 控制面、设备接入、人脸票据/回执、加密模板、1:1 与分组 1:N 的基础上，把“人脸分析”落到一台**独立的人脸服务器**上。
>
> 引擎选型：**SeetaFace6**（BSD-2，官方开放版可免费商用，内置 RGB 静默活体、质量评估、口罩模型，C++ x86/ARM）。
>
> 本文是设计文档，不代表所有条目都已实现；与现有代码的差距在“实施项”中单独标出。

---

## 0. 一页结论

| 决策 | 结论 |
| --- | --- |
| 处理位置 | **服务器优先**：终端采集，独立人脸服务器比对；终端侧边缘比对放到 Phase 3 |
| 引擎 | **SeetaFace6 + 独立 sidecar**，不嵌入 Node 进程；服务端统一 ResNet50-1024 |
| 首期能力 | **1:1 + 卡/工号/PIN**；1:N 默认关闭，只作为 Phase 2 试点 |
| 1:N 边界 | 单组 ≤2000，超限 fail-soft 到 1:1 + 告警；本期不做 HNSW/十万级 |
| 人脸服务器 | 单机、单实例、加密 SQLite；需要 HA 时再上 PG/共享票据表，**不要 SQLite ×2** |
| 原图 | 不落盘、不进日志、不进对象存储；只存加密模板 |
| 活体 | RGB 静默活体定位为“防翻拍”，不是高安全防攻击；高安全点位加卡/PIN 或 3D/IR |
| 断网 | 人脸不可用；卡/PIN 走终端本地权限表，fail-safe/消防/出门按钮单独设计 |
| 密钥 | KMS 启动解封到内存，**不按请求调 KMS**；无 KMS 时用 systemd credentials/0600 文件 |
| 部署 | 人脸服务器一台 4C/8G 起步、256G NVMe，无 GPU；1:N/扩容再升 8C/16G；控制面独立；Docker Compose 一键起 |
| 首期周期 | 3 个大门试点 6–8 周；1:N 试点再 4–6 周；边缘化 6–8 周 |

一句话：**先把“一台人脸服务器 + 1:1 + 卡/PIN 兜底 + 可离线降级”做成能交付的产品，再谈 1:N 和终端边缘化。**

---

## 1. 目标、非目标与假设

### 1.1 目标

1. 人脸图像只进入独立人脸服务器，控制面永远不接触图像/向量。
2. 终端接入简单：沿用现有设备令牌 + HMAC；换票、交回执，不学新协议。
3. 人脸服务器可独立部署、独立备份、独立扩容，不和控制面抢数据库。
4. 完全免费商用：SeetaFace6，不引入按路/按人收费的算法授权。
5. 运维方便：一台机器、一个 compose、一个健康检查、一个备份脚本。
6. 合规可落地：单独同意、保存期限、删除回执、审计、PIA、10 万人备案路径齐全。

### 1.2 非目标（本期不做）

- 不做全员大库 1:N（>2000/组）。
- 不做终端侧人脸比对（Phase 3 预留）。
- 不做原图留存/抓拍库。
- 不做多租户混库；多客户用独立实例。
- 不做 Kubernetes/Service Mesh；单机 Compose 优先。
- 不把 1:N 作为门禁的唯一开门依据。

### 1.3 假设

- 终端能采集 JPEG/PNG、能联网、能存设备密钥、能校时。
- 终端可以是 Linux/Android 一体机；芯片未定，本文只给要求，不锁型号。
- 人脸服务器部署在客户内网，终端与控制面可达；跨公网时必须走网关 + 单独同意。
- SeetaFace6 开放版许可覆盖商用；模型文件随交付物固定哈希。
- 首期 3 个大门；先按 2 台人脸终端（1 室外 + 1 室内）设计，第 3 个门用卡/PIN 或后续补终端；**一台人脸终端只控一道门**，不要一台机管两道门。
- 峰值 <1 QPS；1:1 默认开启，1:N 只按门/分组开启。
- 首期摄像头以 RGB 为主；室外门建议 RGB+IR 双目或遮光/补光，纯 RGB 室外只做低安全/卡+PIN 兜底。
- 首期不做 1:N；后续如做，单组 ≤2000，不做全公司大库。

---

## 2. 设计原则

1. **Server-first，edge-ready**：本期中心比对；协议保留 `mode/engine`，以后可加边缘模式。
2. **1:1 优先**：门禁先用卡/工号/PIN 定位，再做人脸；1:N 只做补充。
3. **一个信任协议**：票据/回执 Ed25519，不引入共享数据库、共享 HMAC 密钥。
4. **控制面不知道人脸，人脸服务不知道身份**：subject_id 是唯一交叉点。
5. **失败可降级，但不 fail-open**：人脸不可用走卡/PIN；绝不因为人脸服务挂了就自动开门。
6. **少组件**：一台人脸服务器 + 一个 sidecar + 一个加密库；不为了“架构好看”增加中间件。
7. **可运营**：每个决策都要能回答“怎么部署、怎么备份、怎么排障、怎么换模型”。

---

## 3. 总体架构

### 3.1 组件职责

| 组件 | 职责 | 明确不做 |
| --- | --- | --- |
| 门禁终端 | 采集、质量预检、可选本地活体预检、HMAC 取票、凭票直传图像、交回执、驱动/转发开门 | 不存模板、不看分数、不判阈值、不伪造“通过” |
| 控制面（Nuxt） | 人员、设备、同意、subject 映射、challenge、审计、1:N 开关/分组、管理后台 | 不接图像、不存向量、不存模板密钥 |
| 人脸服务器 face-service | 验票、jti 一次性消费、限流、调用引擎、模板加密 CRUD、1:1、组内 1:N、签回执/删除回执、审计 | 不存姓名/手机号/工号/设备令牌 |
| 引擎 sidecar face-engine | SeetaFace6 检测、对齐、质量、RGB 静默活体、特征提取；无状态 | 不落盘、不比对、不存模板、不连外网 |
| 控制面 DB | 人、设备、同意、subject、challenge、审计 | 不存图像/向量 |
| 人脸 DB | 密文模板、包裹 DEK、jti 消费、回执缓存、审计 | 不存身份字段 |
| KMS/凭据 | 主密钥、Ed25519 私钥解封 | 不存模板明文 |

### 3.2 组件图

```
                         ① HMAC 取票 / 交回执（TLS）
         ┌──────────────────────────────────────────────┐
         │                                              ▼
   ┌──────────┐       ② 图像 + ticket（TLS 直连）   ┌──────────────┐
   │ 门禁终端 │ ───────────────────────────────────▶ │ 人脸服务器    │
   │ 采集/显示 │ ◀─────────────────────────────────── │ face-service │
   └────┬─────┘        回执 / 结果                    └───┬──────┬───┘
        │                                                  │      │
        │ ③ 设备签名结果 / 打卡                              │      │ ④ 127.0.0.1
        ▼                                                  │      ▼
   ┌──────────────┐   ⑤ 签票 / 验回执                     │  ┌─────────────┐
   │ 控制面 Nuxt  │ ◀─────────────────────────────────────┘  │ face-engine │
   │ 人员/设备/同意│                                          │ SeetaFace6  │
   └──────┬───────┘                                          └─────────────┘
          │
          ▼
   控制面 DB（人/设备/同意/subject/审计）        人脸 DB（密文模板/jti/审计）
```

### 3.3 信任边界

- **TB1 终端 ↔ 人脸服务器**：终端不可信；票据 JWS + TLS；可选终端证书 mTLS。
- **TB2 控制面 ↔ 人脸服务器**：服务间 mTLS；票据私钥只在控制面，回执私钥只在人脸服务。
- **TB3 人脸服务器 ↔ 引擎**：只走 loopback/UDS；引擎无外网、无持久化。
- **TB4 运维/DBA ↔ 数据**：DBA 只能看密文；KMS 权限与 DB 权限分离。
- **TB5 供应链**：模型/二进制固定哈希、SBOM、离线构建。

---

## 4. 部署设计

### 4.1 试点（推荐先做）

```
客户内网
├── 控制面主机（已有）：Nuxt + PG/SQLite + 管理后台
├── 人脸服务器（新增）：4C/8G/256G NVMe（3 门试点），Ubuntu 22.04
│   （1:N 或扩到 50 门时升 8C/16G）
│   ├── face-service（Docker，443/8443）
│   ├── face-engine（Docker，仅 127.0.0.1:3200）
│   └── 加密卷 /data/face（0600）
├── 备份 NAS：每日加密快照
└── 终端 VLAN：门禁一体机，仅放行到人脸服务器 443 和控制面 443
```

- 人脸服务器**不暴露公网**；终端跨网段时通过内网 LB/网关。
- 控制面到人脸服务器走管理网/内网，使用 `FACE_SERVICE_URL`；终端使用 `FACE_DEVICE_URL`。
- 引擎只监听 loopback；不映射端口到宿主机外。
- 单机单实例；**不要**在同一 SQLite 上跑两个 face-service 副本。

### 4.2 端口与网络

| 端口 | 来源 | 用途 | 暴露 |
| --- | --- | --- | --- |
| 443 | 终端网段 | 设备侧 enroll/verify/identify/delete 回执 | 内网 LB |
| 8443 | 控制面网段 | 控制面删除/健康检查 | 内网 |
| 3200 | 127.0.0.1 | face-service → engine | 仅 loopback |
| 5432 | 控制面 | 控制面 PG | 仅控制面 |
| 22 | 管理 VPN | 运维 | 不暴露公网 |

### 4.3 生产（规模更大时）

- 控制面无状态，可多实例；人脸服务按 `group` 分片，**同一 group 只归一个实例**。
- 需要 HA 时：人脸库换 PG/共享存储，`ticket_uses`/回执缓存放共享存储；否则不要双活。
- 1:N 大库（>1 万）另做向量索引服务，不混入事务库。
- KMS/HSM、私有 CA、日志平台、监控告警按客户安全等级接入。

### 4.4 “方便”的具体含义

- 人脸服务器提供 `docker compose up -d`，一条命令起 face-service + face-engine。
- `/healthz` 同时检查 DB、KMS 解封状态、引擎模型加载状态。
- 提供 `backup.sh` / `restore.sh`，备份加密快照与配置；恢复后自动重放删除墓碑。
- 提供 `face:keys` 生成密钥；`face:doctor` 自检（端口、权限、模型哈希、NTP、磁盘）。
- 管理后台显示：服务可达、引擎版本、模型、1:N 开关、组容量、最近错误。

---

## 5. 端到端流程

### 5.1 登记

```
管理员：勾选单独同意 → 生成一次性登记码（group、留存期）
终端：POST /api/device/face/enroll-ticket {personUid, code}  （HMAC）
控制面：校验码 → 建 challenge → 签 enroll 票据（sub/group/dev/jti/nonce，60s）
终端：采集 → POST {faceServiceUrl}/v1/enroll {image}（Bearer ticket）
人脸服务：验票 → 消费 jti → 引擎分析 → 活体/质量 → 加密模板 → 签回执
终端：POST /api/device/face/enroll-result {receipt}（HMAC）
控制面：验签 → 匹配 challenge → 原子消费 → 置 active → 审计
```

失败处理：活体失败/质量不合格**不签回执**；终端可凭同一登记码重新换票（登记码 600s 内最多 3 次），超过则管理员重发。

### 5.2 1:1 验证（首期主路径）

```
终端：读卡/工号/PIN → personUid
终端：POST /api/device/face/verify-challenge {personUid}（HMAC）
控制面：校验人员/模板/同意 → 签 verify 票据（60s）
终端：采集 → POST {faceServiceUrl}/v1/verify {image}（Bearer ticket）
人脸服务：验票 → 消费 jti → 引擎 → 解密模板 → 余弦 ≥ 阈值且活体通过 → 签回执
终端：POST /api/device/face/verify-result {receipt}（HMAC）
控制面：验签 → 校验绑定/人员/同意 → verified=true/false
终端/控制器：verified=true → 开门；false → 卡/PIN/人工
```

- 回执**不含分数**；分数只在人脸服务审计。
- 同一回执只能消费一次；重放 409。
- 人脸服务不可用 → 503；终端走卡/PIN，不自动开门。

### 5.3 1:N 识别（Phase 2 试点，默认关闭）

```
终端：POST /api/device/face/identify-challenge（无 personUid，HMAC）
控制面：按 device.meta.faceGroup 签发 identify 票据（sub=全零，group，60s）
终端：POST {faceServiceUrl}/v1/identify {image}
人脸服务：组内检索（≤2000）→ 只返回候选 sub → 签回执
终端：POST /api/device/face/identify-result {receipt}
控制面：映射 subject→person → 校验同组/状态/留存期 → 返回 verified
```

**1:N 不作为唯一开门依据**：首期只出候选，要求卡/PIN 或人工确认；高安全点位关闭 1:N。

### 5.4 删除/撤回

```
管理员：DELETE /api/admin/persons/:id/face
控制面：置 delete_pending → 签 admin_delete（60s）
控制面：POST {faceServiceUrl}/v1/admin/delete（mTLS）
人脸服务：消费 jti → 删模板（secure_delete + WAL truncate + 清缓存）→ 签删除回执
控制面：验签 → 置 deleted → 审计
```

- 网络失败保留 `delete_pending`，可重试；删除幂等。
- 留存期到期由定时任务触发删除；备份中的旧模板按备份保留期处理，恢复后重放删除墓碑。

### 5.5 断网/服务不可用

| 场景 | 行为 |
| --- | --- |
| 控制面不可达 | 终端无法取票；人脸不可用；卡/PIN 走本地权限表 |
| 人脸服务不可达 | 终端 503；卡/PIN；不上传图像重试风暴 |
| 引擎不可达 | 人脸服务 503；**禁止回落 mock**；卡/PIN |
| 门禁控制器断网 | 本地权限表 + 离线审计缓存；超过离线有效期按站点策略 fail-safe/fail-secure |
| KMS 启动不可用 | 人脸服务启动失败（fail-closed）；已运行进程用内存密钥继续 |

**断网开门不是人脸兜底，而是门禁兜底**：本地卡/PIN 权限表、有效期、吊销同步、离线审计补传必须由终端/控制器实现；人脸服务器不参与离线开门。

### 5.6 门禁“最后一公里”

人脸服务器只输出“verified”，**不直接驱动锁**。门禁控制器负责：

- 继电器/OSDP/Wiegand 接口
- fail-safe（断电开）还是 fail-secure（断电关），按消防规范选
- 消防联动强制断电开锁
- 紧急出门按钮（不依赖人脸）
- 门磁/尾随检测/防反传
- 胁迫码/双人规则（高安全点位）
- 离线权限表与有效期

---

## 6. 引擎设计（SeetaFace6）

### 6.1 为什么是 SeetaFace6

- BSD-2，官方开放版明确可免费商用；不按路/按人收费。
- 全栈：检测、5 点/68 点、识别、活体、质量、口罩、年龄性别。
- C++ x86/ARM，Linux/Android/iOS，无第三方依赖；适合一体机和 x86 服务器。
- 中文团队、中文人脸数据、门禁/考勤场景多。
- 模型档位：ResNet50-1024、MobileFaceNet-512、口罩模型。

官方：[SeetaFace6](https://github.com/seetafaceengine/SeetaFace6)、[LICENSE](https://github.com/seetafaceengine/SeetaFace6/blob/master/LICENSE)。

### 6.2 模型策略

| 档位 | 用途 | 说明 |
| --- | --- | --- |
| ResNet50-1024 | **服务端唯一模型** | 1:1 和 1:N 都用它；精度优先，CPU 可接受 |
| MobileFaceNet-512 | Phase 3 终端边缘 1:1 | 不建第二套 1:N 库；与 1024 模板不兼容 |
| 口罩模型 | 可选 | 独立 `modelFamily`，不与通用模型混库 |

**禁止模型混用**：`face_templates.model` + `dim` 必须匹配；不匹配时返回 `503 engine_model_mismatch` 并告警，**不能静默 `no_match`**。换模型族 = 重新登记，不存原图意味着无法自动迁移。

### 6.3 face-engine sidecar 契约

在现有 `POST /v1/analyze` 上扩展，保持向后兼容：

```http
POST /v1/analyze
Authorization: Bearer {FACE_ENGINE_TOKEN}
Content-Type: application/json

{
  "image": "<base64，不含 data URL 前缀>",
  "mime": "image/jpeg",
  "purpose": "enroll | verify | identify",
  "want": ["embedding", "liveness", "quality", "landmarks"]
}
```

响应：

```json
{
  "embedding": [0.01, -0.02, "..."],
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "engineVersion": "6.x",
  "liveness": {
    "passed": true,
    "real": 0.97,
    "spoof": 0.02,
    "fuzzy": 0.01,
    "score": 0.97
  },
  "quality": {
    "passed": true,
    "score": 0.91,
    "blur": 0.05,
    "yaw": 3.2,
    "pitch": 1.8,
    "roll": 0.6,
    "size": 180
  },
  "bbox": [x, y, w, h],
  "landmarks5": [[x, y], "..."],
  "elapsedMs": 42
}
```

要求：

- 单图，body ≤2MB；**Phase 1 不做多帧/时序活体**，不声称能挡视频重放。
- `quality.passed=false` 或 `liveness.fuzzy` 高 → 让人重试，不直接判攻击。
- `liveness.passed` 由引擎判定；`real/spoof/fuzzy` 三个分数都保留，便于调阈值和排障。
- 引擎无状态、不落盘、不记录图像；只读模型目录。
- 引擎 5xx/超时 → 人脸服务 503；**禁止 mock 回落**。

### 6.4 并发、超时、降级

- 固定 worker 池（≈CPU 核数-1），每 worker 独占 SeetaFace 对象；有界队列 2×worker，满则 503 + `Retry-After`。
- 超时默认 1500ms；1:N 可 3000ms；超时直接 503。
- 不做“引擎失败自动换模型/换 mock”；门禁宁可拒绝，不可误开。
- 1:N 超时可降级为 1:1（终端有卡/PIN 时），并在审计标记。

### 6.5 幂等与票据消费

现实现是“先消费 jti，再分析”；引擎失败时票据已废。**不要退 jti**（会制造重放窗口）。正确做法：

- `ticket_uses` 保证 jti 一次性；
- 增加 `receipt_cache(jti, request_hash, receipt, expires_at)`；
- 同一 jti + 同一 request_hash 重试，直接返回缓存回执；
- 同一 jti + 不同 request_hash → 409；
- 引擎失败不回退票据，终端重新申请 challenge。

### 6.6 阈值

- 不要直接沿用 0.42/0.55；SeetaFace6 的分数分布不同。
- 1:1 初始参考约 0.62（以官方/实测为准），1:N 更高；必须用现场数据调 FAR/FRR。
- 阈值变更走审批 + 回归集 + 审计；不允许运维在请求里传阈值。
- 1:N 阈值随库大小上调；扩容后必须重标。

### 6.7 1:N 容量（本期边界）

- 单组 ≤2000；默认关闭；`FACE_IDENTIFY_GROUPS` 白名单。
- 现状是逐条解密 + JSON 解析，O(N)；Phase 2 改为**启动/登记时解密进内存**（L2 归一化 float32），请求只做点积。
- 2000×1024 float32 ≈ 8MB；内存点积毫秒级；不要在本期上 HNSW。
- 组容量 80% 告警；超限 fail-soft 到 1:1，并提示拆组；不要直接 503 整组不可用。
- >1 万再评估 pgvector/HNSW，且必须同模型、同 group、可撤销变换。

---

## 7. 终端设计

### 7.1 终端职责

- 采集：RGB 全局快门 2MP；可选 IR 850nm 黑白；补光以红外为主。
- 质量预检：人脸大小、角度、模糊、遮挡；不合格直接提示，不浪费票据。
- 可选本地活体预检：只作为“减少无效上传”，最终仍以服务端引擎为准。
- 安全：设备密钥放安全区（TEE/SE/加密分区）；TLS 证书校验；NTP。
- 协议：现有 HMAC + ticket/receipt；不缓存票据/回执；不打印图像/base64。
- 门禁：继电器/OSDP/Wiegand、门磁、出门按钮、消防联动由控制器负责。

### 7.2 芯片建议（不锁定）

- **Phase 1 不做终端比对**：终端只需能采集、联网、跑 TLS/HMAC；现有 Linux/Android 一体机即可。
- **Phase 3 边缘化**：推荐 RK3568（4×A55，成本/功耗/供货均衡）或 RK3588（A76，跑 ResNet50/多路）；RK3399 只做存量；RV1109 不建议做主控（A7、内存紧、SeetaFace6 用 CPU 不走 NPU）。
- 边缘模型用 MobileFaceNet-512，**不与服务端 1024 混库**；边缘模板单独 `modelFamily`。

### 7.3 摄像头与活体

**3 个门的具体建议：**

| 门 | 建议 | 说明 |
| --- | --- | --- |
| 室内门 1 | RGB 2MP 全局快门 | 光线稳定，RGB 足够；补光用柔光，避免顶光阴影 |
| 室外门 1 | RGB + IR 850nm 双目（优先） | 阳光/逆光/夜间更稳；IR 也能辅助挡屏幕/照片 |
| 第 3 个门 | 现场勘察后定 | 有阳光直射/夜间需求就上 IR；否则 RGB + 遮光罩 |

- **IR 双目**：一个 RGB 镜头 + 一个红外镜头（通常 850nm）+ 红外补光。它不是“3D 结构光”，主要提供第二光谱图像/反照率/视差信息，用于暗光、逆光、屏幕和照片翻拍检测；真正深度要上结构光/ToF。
- 纯 RGB 单目只做低安全场景；室外纯 RGB 容易受逆光、强光、夜间影响，建议至少加遮光罩/补光，并保留卡/PIN。
- 高安全点位加卡/PIN 或 3D 结构光；不要用单帧 RGB 静默活体承诺“防所有攻击”。
- 攻击集：打印照片、屏幕翻拍、视频回放、纸/硅胶面具、换脸/Deepfake 注入、虚拟摄像头、旧票据重放。
- RGB 静默活体的边界要写进产品说明：能挡常见翻拍，不保证挡高仿面具/专业攻击。

### 7.4 每门模式策略（1:1 / 1:N）

| 门 | 默认模式 | 说明 |
| --- | --- | --- |
| 室外门 | **1:1 + 卡/PIN** | 阳光/逆光/夜间/攻击面大；人脸只作第二因子；1:N 默认关闭 |
| 室内大厅门 | **1:N（小分组）+ 1:1 兜底** | 方便“刷脸即开”；分组 ≤500–2000；失败/异常转卡/PIN |
| 第 3 个门 | **1:1 + 卡/PIN** | 先按低风险门处理；要 1:N 再单独评估 |

设备通过 `meta.faceMode` 控制：

- `verify`：只允许 1:1；`identify-challenge` 返回 403。
- `identify`：优先 1:N；1:1 仍保留作为兜底。
- `both`：两种都可（默认建议室内大厅用这个）。
- 未配置：按全局 `FACE_IDENTIFY_ENABLED` 继续（兼容老设备）；建议现场显式设置。
- 非法值：按 `verify` 处理（最小权限）。

控制面在发 identify 票据前检查设备 `faceMode` 和 `group`；人脸服务仍做组隔离和人数上限。**1:N 永远不能绕过卡/PIN 兜底和人工确认策略。**

### 7.5 为什么 1:N 口碑不好

不是 1:N 本身“错”，而是它把“验证”变成了“检索”：

- 库越大，误识概率越高；阈值调高会拒识，调低会误开。
- 双胞胎、戴口罩、逆光、相似脸，1:N 比 1:1 更容易出错。
- 活体要求更高：一张被攻破的照片，在 1:N 里可能匹配到别人。
- 室外/逆光/夜间会显著拉低准确率。
- 大库需要向量索引、更高算力、阈值重标和更严格的审计。

所以：**小库、室内、可控人群，1:N 很好用；大门/室外/高安全，1:1 更稳。**

### 7.6 一人多模板（Phase 2）

当前实现是 **一人一模板**：`face_templates.subject_id` 是主键，重新登记会覆盖旧模板。对戴眼镜、留胡子、换发型、安全帽等场景，建议 Phase 2 支持 1–3 张：

- 主键改为 `(subject_id, slot)`，`slot=0..2`；
- 登记时选择“追加一张”或“替换某一张”，最多 3 张；
- 1:1 验证：probe 与该 subject 所有 slot 比对，取最高分；
- 1:N：先按 subject 聚合最高分，再排序；
- 删除：删该 subject 全部 slot，或单 slot 删除；
- 管理后台显示“已录 2 张”，支持删除单张/全部；
- 换模型族仍必须全部重新登记。

代价：模板存储/解密计算增加，阈值要按“多张取最高”重新标定，删除语义变复杂。3 个门、几百人的场景可先一人一张，现场反馈误拒明显再上。

### 7.7 高安全模式

| 等级 | 适用 | 采集/活体 | 通行因子 | 服务端 |
| --- | --- | --- | --- | --- |
| L1 标准 | 室内办公门 | RGB + RGB 静默活体 | 人脸 + 卡/PIN 兜底 | 1:1、加密模板、审计 |
| L2 加强 | 室外/园区门 | RGB+IR 双目、IR 补光、反照率/翻拍检测 | 人脸 + 卡/PIN，1:N 关闭 | mTLS、设备证书、失败锁定 |
| L3 高安全 | 机房/金库/高价值区域 | 3D 结构光/ToF + 商用活体 SDK，多帧/深度证据 | 人脸 + 卡/PIN + 双人/胁迫码，1:1 only | HSM、WORM 审计、双人审批删除、等保三级 |

关键点：

- **3D 相机不等于 3D 活体**：必须有能消费深度/IR 的活体算法或商业 SDK；SeetaFace6 开源 FAS 是 RGB 的。
- 单帧 RGB 不能承诺防高仿面具/专业视频；高安全点位不要用人脸作为唯一因子。
- 高安全协议需要扩展：多帧/多模态采集、设备证明（TPM/Key Attestation）、签名帧、mTLS、一次一密 challenge；当前单图 `/v1/analyze` 是 L1/L2 的基础。
- 门禁“最后一公里”同样重要：fail-safe/消防、出门按钮、门磁、尾随、防反传、胁迫码、防拆开关。
- 建议直接选商用 3D/IR 活体 SDK（商汤/旷视/云从/ArcSoft 等）做 L3，不要在自研 RGB 模型上赌高安全。

L2 的硬件、协议、终端和测试详见 [face-l2-design.md](face-l2-design.md)。

---

## 8. 数据模型

### 8.1 控制面

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `face_subjects` | person_id, subject_id, group_id, status, consent_version, consent_at, consent_by, retention_until, enrolled_at, last_verified_at, template_version, model | 身份映射、同意、状态 |
| `face_challenges` | challenge_id, person_id?, subject_id?, group_id, device_id, purpose, nonce, ticket_jti, status, expires_at, decision | 一次性挑战；identify 时 person/subject 可空 |
| `face_enroll_codes` | person_id, code_hash, code_prefix, expires_at, used_at, attempts | 只存 HMAC；限制尝试次数 |
| `face_audit_events` | person_id, subject_id, device_id, actor_id, action, outcome, meta | 同意、登记、验证、1:N、删除 |
| `face_groups`（Phase 2） | group_id, name, enabled, max_templates | 分组配额/白名单 |

### 8.2 人脸服务

| 表 | 关键字段 | 说明 |
| --- | --- | --- |
| `face_templates` | subject_id, group_id, model, model_family, dim, template_version, key_wrapped, template_ciphertext, enrolled_at, last_verified_at | 密文模板；无身份 |
| `ticket_uses` | jti, purpose, expires_at, used_at | 防重放 |
| `receipt_cache` | jti, request_hash, receipt, expires_at | 同请求幂等回执 |
| `audit_events` | subject_id, action, outcome, device_ref, ticket_jti, meta | 分数只在这里 |

### 8.3 引擎

无数据库、无持久化；只读模型目录，`/healthz` 报模型/版本/队列。

### 8.4 删除与墓碑

- 删除先写控制面 `delete_pending`，人脸服务删模板并签回执，控制面再置 `deleted`。
- 人脸服务保留 `tombstone(subject_id, deleted_at, receipt_jti)` 短期记录，防止恢复旧备份后“复活”。
- 备份恢复后必须重放 tombstone 删除；删除回执写入审计。
- 主密钥丢失 = 模板永久不可用；只能重新采集；这是备份/密钥托管必须演练的场景。

---

## 9. 安全设计

### 9.1 威胁表（摘要）

| # | 威胁 | 影响 | 缓解 |
| --- | --- | --- | --- |
| 1 | 终端伪造/票据盗用 | 冒用他人 | 60s TTL、jti 一次性、dev/challenge/group 绑定、TLS/mTLS、限流 |
| 2 | 回执篡改 | 伪造通过 | 只信 Ed25519 回执；TLS1.3；nonce/jti 复核 |
| 3 | 拖库 | 向量泄露 | 信封加密；主密钥 KMS/HSM；DBA 无解密权 |
| 4 | 日志/内存泄露 | 原图外泄 | 不落盘、不记 body；禁用 core dump；swap 加密；内存清零 |
| 5 | 1:N 放大 | DoS/探测 | 2000 上限、组白名单、topK≤5、组级限流 |
| 6 | 管理请求重放 | 批量删除 | 独立 aud、120s TTL、jti 消费、双人审批 |
| 7 | 多实例重放 | 票据二次使用 | 单实例；HA 时共享 ticket_uses；不要 SQLite ×2 |
| 8 | 供应链 | 恶意模型/二进制 | 固定哈希、SBOM、离线构建、无外网 |
| 9 | 内部人 | 导出/改阈值 | KMS 审计、变更审批、无批量导出、break-glass 双人 |
| 10 | 成员推断 | 判断某人是否在库 | 统一错误码/时延抖动、失败锁定、1:N 只出候选 |

### 9.2 密钥

| 密钥 | 持有方 | 轮换 |
| --- | --- | --- |
| 票据签名私钥 Ed25519 | 控制面 | kid 双钥并行 90 天 |
| 验票公钥 | 人脸服务 | 随票据密钥 |
| 回执签名私钥 | 人脸服务 | 控制面同时信新旧公钥 |
| 回执验签公钥 | 控制面 | 随回执密钥 |
| 模板主密钥 32B | 人脸服务/KMS | 年度；`FACE_MASTER_KEY_PREVIOUS` 惰性重加密 |
| 设备 HMAC | 控制面 | 年度；吊销立即失效 |
| mTLS CA | 私有 CA | 证书 1 年；CRL/OCSP |

**密钥模型（二选一，本文选 A）**：

- **A. 启动解封到内存**：KMS 只在启动/轮换时调用，进程内缓存；KMS 挂了已运行进程不受影响；启动失败 fail-closed。
- B. 每次签名调 KMS：安全更高，但 P95 增加网络 RTT，KMS 故障即全站不可用；不推荐门禁。

实现上把 `kid → key` 做成映射，支持双钥并行；当前只支持单 kid，是实施项。

### 9.3 网络与权限

- 三平面：终端接入、控制面/管理、引擎 loopback。
- 人脸服务不监听 `0.0.0.0`；只允许终端网段 + 控制面网段。
- 服务间 mTLS；终端可选证书 mTLS；证书 CN 绑定 `dev`。
- 容器：非 root、只读根文件系统、seccomp/AppArmor、无 shell、无外网（除 KMS/引擎）。
- DB 文件 0600；备份加密；密钥与备份分开。

### 9.4 日志与审计

**记录**：requestId、purpose、sub、jti、dev、group、outcome、liveness 状态、templateVersion、model、IP、kid、管理员操作、同意版本、删除回执。

**绝不记录**：图像/base64、embedding/模板明文/DEK/主密钥/私钥、完整票据/回执、姓名/手机号/身份证、返回给终端的分数。

- 审计库单独授权、只读；导出脱敏。
- 网络日志 ≥6 个月；处理记录/PIA ≥3 年；哈希链 + 异地副本，可选 WORM。

---

## 10. 合规设计

1. **单独同意**：控制面记录版本、时间、经办人、留存期；文案明确“图像上传至内网人脸服务器、提取特征后丢弃原图、存储加密模板、可撤回删除”。
2. **员工场景的自愿性**：必须提供非人脸通道（卡/PIN/人工），不能“不刷脸不能上班”；同意不能捆绑劳动合同。
3. **PIA**：上线前完成，覆盖目的、必要性、数据流、保存期限、委托处理、攻击面、残余风险；变更/事件后重做；保存 ≥3 年。
4. **10 万人备案**：按处理者累计存储数量计算，不是单实例；达到门槛 30 个工作日内向省级网信部门备案；`/v1/admin/stats` 做 8 万预警。
5. **第八条**：人脸信息原则上存储于设备内；确有需要上传服务器的，应取得单独同意或具备其他合法基础。内网部署 + 单独同意是当前路径；跨公网/多站点时必须重新评估。
6. **最小必要/留存**：离职/目的完成后最短时间删除（建议 30 天内）；`retention_until` 到期拒绝新验证并触发删除；备份保留 ≤90 天，恢复后重放删除。
7. **数据主体权利**：查阅、复制、更正、撤回、删除的工单与时限；不同意者的替代通道。
8. **公共场所/私密空间**：显著标识；浴室、更衣、宿舍等私密空间禁止安装。
9. **等保/测评**：先定级备案再测评；至少二级起步，按客户行业要求。
10. **攻防数据本身**：测试图片/视频也是个人信息，需同意、脱敏、保管、销毁。

---

## 11. 运维与可观测性

### 11.1 健康检查

- `/healthz`：DB 可写、KMS 解封状态、引擎模型加载、磁盘余量、NTP 偏差。
- `/v1/admin/stats`：模板数、组容量、引擎版本、1:N 开关、最近错误（管理员 JWS）。
- 启动自检：密钥/证书/模型哈希/端口/权限；失败 fail-closed。

### 11.2 指标与告警

- 请求量、P50/P95/P99、5xx、429、queue depth、engine errors、liveness fail rate、no_match rate、1:N 组容量、ticket_reused、challenge_expired、delete_pending 时长。
- 告警：5xx >1%、P95 >1s、引擎不可达、组容量 >80%、KMS 解封失败、磁盘 >80%、NTP 偏差 >5s、删除失败。
- 日志聚合：face-service/engine/控制面分开索引；requestId 贯穿。

### 11.3 备份/恢复

- 人脸库每日加密快照 + 删除前快照；控制面 PG 每日全量 + WAL。
- 备份与主密钥分开；每季度恢复演练（含 tombstone 重放、主密钥丢失场景）。
- 恢复后校验：模板数、组分布、删除墓碑、最近审计。

### 11.4 升级/回滚

- 模型/引擎/阈值变更：灰度一台 → 观察 1 周 → 全量；保留上一版本二进制/模型。
- 模型升级不兼容旧模板：新 `modelFamily` 双写过渡，旧模板只读；强制重新登记。
- 回滚：保留上一版 face-service/engine 镜像与配置；数据库迁移向前兼容。

---

## 12. 实施路线

### Phase 0：可行性（1–2 周）

- SeetaFace6 x86 编译/预编译包验证；模型哈希固定。
- sidecar `/v1/analyze` 契约、健康检查、worker 池、超时。
- 用现有 face-service + mock 对照，跑通 1:1。
- 输出：引擎基准、许可清单、风险清单。
- 退出：x86 单机 1:1 P95 ≤300ms（引擎）。

### Phase 1：3 个大门试点（4–6 周）

- 用 `terminal-sim/` 模拟 3 台门禁机（浏览器摄像头 / scrcpy 屏幕捕获），真实走 HMAC、取票、图像直传 face-service、回执交回控制面；页面显示通过/拒绝。详见 [terminal-sim/README.md](../terminal-sim/README.md)。
- 服务端 1:1 + 卡/PIN；登记码/同意/审计；删除闭环。
- 真实终端 2–3 台；阈值现场标定；活体攻击集首轮。
- 断网/卡/PIN 本地权限表；消防/出门按钮/门磁联调。
- PIA、同意文本、等保定级准备。
- 退出：3 个门连续 2 周；室内/室外分别统计误拒率/误识率；删除/恢复演练通过；无高危漏洞。

### Phase 2：1:N 试点 + 加固（4–6 周）

- 单组 ≤2000；内存向量缓存；80% 告警；fail-soft 到 1:1。
- 备份/恢复、密钥轮换、mTLS、监控告警。
- 1:N 只出候选，不作为唯一开门依据。
- 退出：1:N P95 ≤1.5s；跨组隔离；扩容重标流程；渗透/攻防报告。

### Phase 3：终端边缘化（6–8 周，可选）

- RK3568/RK3588 + MobileFaceNet-512；终端本地 1:1；断网开门。
- 设备证明/公钥、模板包、边缘回执、OTA、模型签名。
- 与服务端 1024 模型分族，不混库。
- 退出：现场试点、断网 7 天、OTA 回滚、攻防测试。

### 团队分工（多 agent/角色）

| 角色 | 职责 |
| --- | --- |
| 架构 | 协议/边界/ADR；冻结 `/v1/analyze` 与票据契约 |
| 引擎 | SeetaFace6 构建、封装、性能、模型哈希、许可 |
| 后端 | face-service、控制面、缓存/幂等/审计 |
| 终端 | 采集、SDK、HMAC、离线权限、门禁联动 |
| 安全合规 | 密钥、mTLS、PIA、备案、渗透 |
| 测试/运维 | 协议一致性、性能、攻防、备份恢复、监控 |

---

## 13. 验收与测试

### 13.1 功能矩阵

| 场景 | 期望 |
| --- | --- |
| 登记成功 / 重复码 / 过期码 | active / 409 / 410 |
| 活体失败 / 质量不合格 | 不签回执；可重试（≤3 次换票） |
| 1:1 匹配 / 阈下 / 同意过期 | match / no_match / 403 |
| 1:N 命中 / 未命中 / 跨组 | 候选 / no_match / 空或 403 |
| 票据重放 / 跨设备 / 跨 challenge | 409 / 403 / 403 |
| 回执重放 / 同 jti 幂等重试 | 409 / 返回缓存回执 |
| 删除幂等 / 服务不可达 | 回执验签 / delete_pending 可重试 |
| 引擎宕机/超时/模型不匹配 | 503 / 503 / 503+告警 |
| 断网 | 卡/PIN 本地开门；人脸不可用；审计补传 |
| 备份恢复 | 模板可解；删除墓碑重放；无“复活” |

### 13.2 性能

- 1:1 端到端 P95 ≤800ms（含网络）；引擎 P95 ≤300ms。
- 1:N 2000/组 P95 ≤1.5s；超时 503。
- 3 门峰值 <1 QPS；4C/8G 单机起步；50 门/1:N 再升 8C/16G。
- 引擎队列满 503 <50ms；不无限排队。

### 13.3 安全/活体

- 攻击集每类 ≥200 样本：打印、屏幕、视频、面具、换脸、注入、重放。
- 报告 APCER/BPCER、@FAR=1e-3/1e-4；按逆光/暗光/戴镜/年龄分层。
- 渗透：票据伪造、越权、SSRF、注入、路径穿越、拒绝服务、日志泄露。
- 供应链：镜像/模型哈希、SBOM、依赖漏洞扫描。

### 13.4 上线检查清单

- [ ] 四把 Ed25519 + 主密钥分域注入；无密钥进镜像。
- [ ] 人脸服务不监听 0.0.0.0；防火墙只放行终端/控制面。
- [ ] mTLS/证书/CRL 演练；NTP 偏差监控。
- [ ] 引擎模型哈希/版本固定；mock 关闭；liveness=true。
- [ ] 删除闭环 + 备份恢复 + 主密钥丢失演练。
- [ ] 日志脱敏断言：无图像/向量/票据/密钥。
- [ ] PIA 签署；同意文本覆盖上传/服务器存储；非人脸通道可用。
- [ ] 10 万人备案阈值监控（8 万预警）。
- [ ] 性能/攻防/渗透报告；灰度/回滚预案。
- [ ] 门禁最后一公里：fail-safe、消防、出门按钮、门磁、离线权限演练。

---

## 14. 风险与开放问题

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| SeetaFace6 上游 2021 年后更新少 | 长期维护/ARM 适配 | 固定二进制/模型；接口可替换；Phase 0 并行评估备选引擎 |
| TenniS 闭源二进制、模型网盘分发 | 供应链不可验证 | 哈希/SBOM/离线构建；向厂商索取校验和/授权文件 |
| RGB 静默活体边界 | 高仿攻击 | 卡/PIN、IR 反照率、3D/商用活体选配；不承诺高安全 |
| SQLite 单机 | HA 缺口 | Phase 1 单实例；HA 时换 PG/共享票据表 |
| 1:N 规模 | 延迟/误识 | ≤2000/组；内存缓存；扩容重标；HNSW 二期 |
| 终端芯片未定 | 边缘化延期 | 本期只要求采集；Phase 3 再选 RK3568/RK3588 |
| 成本被低估 | 预算超支 | 3 门试点先跑真实 BOM/实施/合规成本 |
| 员工同意自愿性 | 合规风险 | 非人脸通道、工会/HR 流程、PIA 法务复核 |

**开放问题**：

1. 首期门数、点位环境（室内/室外/逆光）、是否需要离线开门？
2. 摄像头是否 RGB+IR，还是纯 RGB？
3. 1:N 是否真的需要？库大小、分组维度？
4. 客户是否有 KMS/HSM、私有 CA、等保要求？
5. 谁承担 PIA/备案/渗透/攻防数据集？
6. 终端芯片/OS/安全区能力（TEE/SE）？

---

## 附录 A：关键决策记录（ADR 摘要）

| 决策 | 选择 | 被否决 | 理由 |
| --- | --- | --- | --- |
| 处理位置 | Server-first | 立即边缘化 | 芯片未定、集中管理、模板可撤销；边缘 Phase 3 |
| 引擎 | SeetaFace6 + sidecar | 嵌入 Node / InsightFace | 免费商用、C++ 隔离、可替换；InsightFace 模型需授权 |
| 1:N | 默认关闭、≤2000/组 | 全库 1:N | 误识/延迟/合规风险；先 1:1 |
| 部署 | 单机 + 加密 SQLite | K8s/多实例 | 方便、成本低；HA 需求明确后再上 PG |
| 密钥 | 启动解封到内存 | 每次请求 KMS | 门禁 P95 不能加 RTT；KMS 故障不阻断已运行进程 |
| 活体 | RGB 静默 + 卡/PIN | 单帧 RGB 当高安全 | RGB 边界明确；高安全加 IR/3D/双因子 |
| 离线 | 卡/PIN 本地权限 | 人脸离线缓存 | 模板不能下发到不可信终端；卡/PIN 更可控 |

## 附录 B：关键配置

```env
# 控制面
FACE_ENABLED=true
FACE_SERVICE_URL=https://face.internal:8443
FACE_DEVICE_URL=https://face.device.internal
FACE_TICKET_PRIVATE_KEY=...
FACE_RESULT_PUBLIC_KEY=...
FACE_TICKET_TTL_SEC=60
FACE_ENROLL_CODE_TTL_SEC=600
FACE_IDENTIFY_ENABLED=false
FACE_DEFAULT_GROUP=default
# 每台设备在 devices.meta.faceMode 里配置：verify | identify | both
# 室外门建议 verify，室内大厅建议 both，第 3 门建议 verify

# 人脸服务
FACE_HOST=127.0.0.1
FACE_PORT=8443
FACE_DB_PATH=/data/face/face.db
FACE_PROVIDER=http
FACE_ENGINE_URL=http://127.0.0.1:3200
FACE_ENGINE_TOKEN=...
FACE_ENGINE_TIMEOUT_MS=1500
FACE_MATCH_THRESHOLD=0.62
FACE_IDENTIFY_ENABLED=false
FACE_IDENTIFY_THRESHOLD=0.72
FACE_IDENTIFY_MAX_TEMPLATES=2000
FACE_IDENTIFY_GROUPS=floor-3
FACE_LIVENESS_REQUIRED=true
FACE_MASTER_KEY=...
FACE_TICKET_PUBLIC_KEY=...
FACE_RESULT_PRIVATE_KEY=...
```

> 阈值仅为起点，必须用现场数据重标；`0.62/0.72` 不是验收结论。

## 13.5 Phase 0 实现状态（2026-12-09）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| SeetaFace6 真实适配 | ✅ 已完成（x86_64） | ctypes 调 `libFaceAPI.so` + ResNet50-1024；真实图 1:1 匹配、crop2 活体拒绝；引擎 P95≈145ms |
| 模型/库来源 | ✅ 可用，待法务复核 | 模型来自 NuGet ViewFaceCore 6.0.7；lib 为预编译 x86_64；SHA256 已写入 face-engine/README |
| face-service 质量/模型双校验 | ✅ 已完成 | `model+dim` 不一致 503 `engine_model_mismatch`；quality 不通过 422 |
| 回执幂等缓存 | ✅ 已完成 | 同 jti+同图返回缓存回执；同 jti 换图 409；不退票 |
| 真实引擎 Docker | ✅ 已验证 | `enevts-face-engine:0.2.0`，挂载库/模型后可跑 |
| 设备级 faceMode | ✅ 已完成 | 显式 verify 拒绝 1:N；identify/both 允许；未配置按全局开关（兼容旧设备）；非法值按 verify |
| 1:N 内存向量缓存/80% 告警 | ❌ 未做 | 当前仍逐条解密；Phase 2 |
| ARM 交叉编译 | ❌ 未做 | 当前预编译库只支持 x86_64 |
| KMS/mTLS/证书生命周期 | ❌ 未做 | Phase 2 |
| 真实 1:N 验收/阈值标定 | ❌ 未做 | 需要现场图和库 |

**Phase 0 结论**：真实 SeetaFace6 已能通过 face-service 完成“登记 → 1:1 比对 → 活体拒绝”闭环，可以进入 3 门试点准备；1:N 和 ARM 仍按原路线后置。

### 13.6 真实引擎验证记录（2026-12-09）

- 引擎：SeetaFace6 `libFaceAPI.so` + ResNet50-1024，ctypes 直连；模型来自 NuGet ViewFaceCore 6.0.7，SHA256 见 [face-engine/README.md](../face-engine/README.md)。
- `/v1/analyze` 真实图片：1024 维、L2≈1；1.jpg 活体 `real`，crop2 活体 `spoof`。
- face-service 真机链路：
  - `/v1/enroll` 201，回执 `outcome=enrolled, model=seetaface6-resnet50-1024`
  - `/v1/verify` 200，回执 `outcome=match, liveness=true`
  - crop2 攻击样本：`outcome=no_match, liveness=false`
- 性能：引擎 P95≈145ms（x86_64、1 worker、552×348），face-service 端到端约 200–250ms。
- Docker：`enevts-face-engine:0.2.0` 挂载库/模型后可跑。
- 回归测试：
  - `python3 -m unittest tests.test_seeta_real -v`（face-engine 内，4 tests OK）
  - `SEETA_LIB_DIR=... SEETA_MODEL_DIR=... SEETA_TEST_IMAGE=... SEETA_ATTACK_IMAGE=... pnpm exec vitest run tests/e2e/real-engine.test.ts`（1 test OK；缺资产则 skip）
- 仍待法务：模型分发条款/商用授权；仍待工程：启动时模型哈希校验、ARM 编译、KMS/mTLS。

## 附录 C：与现有代码的差距（实施项）

1. ~~`provider.ts` 目前只取 `embedding/liveness/model/dim`；需扩展 `quality/real/spoof/fuzzy/engineVersion`。~~ **已完成（Phase 0）**
2. ~~`app.ts` 先消费 jti 再分析；需加 `receipt_cache` 实现同 jti 幂等回执。~~ **已完成（Phase 0）**
3. ~~模型不匹配目前只比 `dim`；需 `model + dim` 双校验。~~ **已完成（Phase 0）**
4. 1:N 目前逐条解密；需内存向量缓存、80% 告警、fail-soft。
5. `face-config.ts` 单 URL；本期单服务器够用，分片时再做 group→URL 映射。
6. `ticket_uses` 在 SQLite；HA 前必须换共享存储。
7. 终端 mTLS/证书生命周期未实现；Phase 2 补。
8. 删除墓碑/备份重放未实现；Phase 2 补。
9. 阈值/模型版本审计/变更审批未实现；Phase 2 补。
10. 门禁最后一公里/离线权限不在人脸服务内，需终端/控制器实现。
11. ~~`devices.meta.faceMode` 尚未实现~~ **已完成**：verify/identify/both，默认 verify；`identify-challenge` 对 verify 设备返回 403。

---

**设计结论**：用一台独立人脸服务器 + SeetaFace6 sidecar，把 1:1 和卡/PIN 兜底做成 3 个大门试点（室内 RGB、室外优先 RGB+IR；首期 2 台人脸终端，一台只控一道门）；1:N 只在室内大厅做小分组试点；边缘化放到 Phase 3。这样既满足“单独服务器处理人脸”，又不会把项目拖进大库 1:N、HA、ARM 移植和合规测评同时开工的泥潭。

## 附录 D：术语

- **RGB**：普通彩色摄像头。室内可用；室外逆光/强光/夜间需要遮光、补光或 IR。
- **IR 双目**：一个 RGB 镜头 + 一个红外镜头（850nm 左右）+ 红外补光。用于暗光/逆光成像和屏幕、照片翻拍辅助检测，不等于 3D 深度。
- **3D 结构光/ToF**：主动投射光斑或飞行时间，得到深度图；防面具/头模更强，成本更高。
- **1:1**：先有卡/工号/PIN 确定“是谁”，再比“这张脸是不是这个人”。首期主路径。
- **1:N**：不先定位人员，直接用脸在库里找最像的人。适合“刷脸即开”，但误识随库增大，必须分组、限额、单独评估。
- **高级 1:N**：通常指万级/十万级库、毫秒级检索、强活体、独立向量索引和更严格的合规/运维；不是简单把 `FACE_IDENTIFY_ENABLED` 打开。3 个门/几百人的场景不需要它。
