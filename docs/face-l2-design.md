# L2 人脸门禁设计（RGB + IR 双目）

> 目标：在现有 L1（RGB + 静默活体 + 卡/PIN 兜底）基础上升级到 **L2**：
> 室外/园区门、防打印照片/手机屏幕/普通翻拍、人脸 + 卡/PIN、关闭 1:N、设备证书/mTLS。
>
> 前提：**L2 不是纯软件升级**。必须有 RGB+IR 双目摄像头、IR 补光，以及能消费 IR 图像的活体算法/SDK。SeetaFace6 开源 FAS 是 RGB 的，**加 IR 镜头不会自动变成 IR 活体**。

---

## 1. L2 与 L1 的差别

| 项 | L1（当前） | L2 |
| --- | --- | --- |
| 摄像头 | 单目 RGB | RGB + IR 双目，IR 850nm 补光 |
| 活体 | SeetaFace6 RGB 静默 FAS | RGB FAS + **IR 反照率/翻拍检测**，或商用 IR 活体 SDK |

**IR 活体是什么**：用 850nm 红外摄像头 + 红外补光拍一张人眼看不到的红外图。真人皮肤、打印照片、手机屏幕在红外下的反射率/纹理/发光特性不同；算法据此判断“这是不是一张立体的真人脸”。IR 活体通常比 RGB 静默活体更能挡照片/屏幕，但它仍是 2D 红外，不是 3D 深度；高仿面具/头模要靠 3D 结构光/ToF 或商用 SDK。
| 通行因子 | 人脸 + 卡/PIN 兜底 | **卡/PIN 必选 + 人脸第二因子** |
| 1:N | 可选小分组 | **关闭**，只做 1:1 |
| 网络 | TLS | **mTLS / 设备证书** |
| 终端 | 普通 Linux/Android | 安全区/SE/TPM、防拆、签名帧 |
| 适用 | 室内办公门 | 室外/园区/一般高安全门 |

### 1.1 IR 可选时的 L2 分级

IR 可以按设备配置，不要求所有门一次性上 IR：

| `securityLevel` | `irMode` | 行为 | 定位 |
| --- | --- | --- | --- |
| `L1` | `off` | 现有 RGB + 卡/PIN | 室内低风险 |
| `L2` | `off` | 卡/PIN 必选 + 人脸 1:1 + RGB 活体；1:N 关闭 | **L2-Basic**，防普通翻拍，不等于 IR L2 |
| `L2` | `optional` | 有 IR 就做 IR 活体；IR 不可用时标记 `irSkipped`，仍按 RGB 活体 | 过渡期，审计会记录“未用 IR” |
| `L2` | `required` | 必须有 IR 且 IR 活体通过；缺失/不可用直接拒绝 | 真正的 L2-IR |

关键：**`L2 + irMode=off` 不能宣称“已具备 IR 防伪”**。它只是把卡+人脸、1:1、关闭 1:N 做严；要防照片/屏幕升级，必须上 `required`。

### 1.2 IR 可选实现（off / optional / required）

IR 是设备配置，不是 `securityLevel=L2` 的自动产物：`level` 管“卡/PIN 必选、1:N 关闭”，`irMode` 管“这次请求是否要 IR 活体”。两者都由控制面按设备 `meta.securityLevel` / `meta.irMode` 签进票据，face-service 只按票据执行。

**三种模式**

| `irMode` | 终端 | face-service | 回执 | 控制面 L2 判定 |
| --- | --- | --- | --- | --- |
| `off` | 不采集、不发送 `irImage` | 完全忽略 `irImage`（连格式都不校验） | 只有 `level/irMode`，不出现 `irLiveness/irSkipped` | 只查 `liveness=true`；不宣称 IR |
| `optional` | 有 IR 就发，没有也允许 | 有图且有 provider 才调；未配置/超时/5xx → `irSkipped` | 跳过时 `irLiveness=false, irSkipped=true`；provider 明确判失败则 `irLiveness=false, irSkipped=false` | 允许 `irSkipped=true`，`verified` 仍由 RGB 结果决定；审计记录“未用 IR” |
| `required` | 必须采集并发送 | 缺图 400；无 provider 503；provider 不可用 503；IR 不通过 → 拒绝 | 通过时必须 `irLiveness=true, irSkipped=false` | 必须 `irLiveness=true` 且 `irSkipped≠true`，否则 403 |

**L2-Basic 不是 L2-IR**：`L2 + irMode=off` 只完成“卡/PIN + 人脸 1:1 + 关闭 1:N + RGB 活体”，防的是普通翻拍；照片/屏幕/面具的 IR 证据没有，产品文案和验收报告不能写“已具备 IR 防伪”。要对外说 L2-IR，必须用 `required` 并在真实 IR 攻击集上通过。

**票据/回执字段**

- 票据：`level`（`L1|L2`，缺省 `L1`）、`irMode`（`off|optional|required`，缺省 `off`）；旧票据不带时按 L1/off 解释。
- 回执：`level`、`irMode` 总是带；`irLiveness`、`irSkipped` 仅在 `irMode != off` 时出现。`off` 时两个字段都不出现，避免把“没做 IR”写成“IR 通过/跳过”。
- 控制面消费回执：回执 `level/irMode` 必须等于设备**当前** meta，否则 403 `face_security_mismatch`（防 L1 回执挪到 L2 设备，或设备降级后继续用旧回执）；L2 且 `liveness≠true` → 403 `liveness_required`；L2+required 且 `irLiveness≠true` 或 `irSkipped=true` → 403 `ir_liveness_required`。
- 幂等：IR 图参与请求指纹；同一 `jti` 换一张 IR 图重放返回 409 `ticket_reused`。

**face-service 的 400/503**

| 条件 | HTTP | `code` | 票据/jti |
| --- | --- | --- | --- |
| `required` 缺 `irImage` 或为空 | 400 | `ir_required` | 验票后、消费前拒绝，票据仍可用 |
| `irImage` 不是合法图片 | 400 | `invalid_ir_image` | 消费前拒绝 |
| IR 图超过单图上限 | 413 | `ir_image_too_large` | 消费前拒绝 |
| `required` 且未配置 IR provider | 503 | `ir_liveness_unavailable` | 消费前拒绝 |
| `required` 且 provider 超时/不可达/5xx/鉴权失败 | 503 | `ir_liveness_unavailable` | jti 已消费，不退票；终端需重新换票 |
| `optional` 且 provider 未配置/调用失败 | 200 | 回执 `irSkipped=true` | 继续按 RGB 结果 |
| `optional` 且 provider 明确判不通过（verify） | 200 | 回执 `outcome=no_match`、`irLiveness=false` | 不放行；enroll 场景为 422 `liveness_failed`、不签回执 |
| L2 票据调用 `/v1/identify` | 403 | `l2_identify_disabled` | 1:N 在 L2 关闭（控制面签票也会 403） |

“未配置 provider”和“provider 运行故障”要区分：未配置属于部署错误，在消费票据前就 503；运行中故障在消费后 503，终端应重新换票，不能拿同一张票重试。`optional` 的“跳过”只发生在 IR 没有图或 provider 不可用，**不发生在 provider 明确判定攻击时**。

**IR provider 契约**

```http
POST {FACE_IR_LIVENESS_URL}/v1/ir-liveness
Authorization: Bearer {FACE_IR_LIVENESS_TOKEN}   # 可选
Content-Type: application/json

{ "rgb": "<base64>", "ir": "<base64>", "mime": "image/jpeg" }
```

```json
{ "passed": true, "score": 0.93, "reason": "real_face", "provider": "vendor-ir-v1" }
```

- `passed` 必须是布尔、`score` 必须是 0–1 有限数值、`reason` 非空短字符串；不合法按 provider 故障处理。
- 超时默认 3000ms（`FACE_IR_LIVENESS_TIMEOUT_MS`）。
- face-service 只转发图、不落盘、不打印 base64；审计只记 `irLiveness/irSkipped/irScore/irReason/irProvider`。
- 没有 provider 时**绝不 mock 成通过**；`required` fail-closed。

**配置**

- 设备：`meta.securityLevel=L2` + `meta.irMode=off|optional|required`；非法值分别回退 L1/off（最小权限）。
- face-service：`FACE_IR_LIVENESS_URL`、`FACE_IR_LIVENESS_TOKEN`、`FACE_IR_LIVENESS_TIMEOUT_MS`；`/health` 的 `irLivenessConfigured` 可用于联调。
- 终端：`required` 时本地先检查 IR 可用再换票，缺 IR 不要浪费票据；`optional` 页面应明确显示“未使用 IR”。
- `level` 与 `irMode` 是独立字段：L1 设备应保持 `irMode=off`。把 L1 配成 `required` 不会带来 L2 的卡/PIN 必选和 1:N 关闭，只会额外要求一张 IR 图，属于错误配置。

### 1.3 CPU/DESFire 成本与室外建议

“CPU 卡便宜吗”要分接触式和非接触式：

| 方案 | 卡成本（批量，粗略） | 读卡器 | 体验/风险 |
| --- | --- | --- | --- |
| ISO7816 接触式 CPU 卡 | 约 2–10 元/张 | 接触式读卡模块约 10–30 元 | 便宜，但插卡慢、触点易磨损/进水，室外不推荐 |
| 13.56MHz CPU/DESFire EV3 | 约 5–20 元/张 | PN532 约 15–30 元；RC663 约 40–80 元 | 推荐，非接触、IP65 好做 |
| MIFARE Classic | 约 1–3 元/张 | PN532/RC522 | 不用于 L2，UID 可克隆 |
| 手机 NFC/HCE | 0（复用手机） | 读卡器同上 | 需 SE/挑战应答，不能只读 UID |

价格受芯片、COS、密钥体系、采购量影响，以上只是量级。**L2 不建议用仅 UID 的卡**；要用 DESFire EV3/CPU 卡 + SAM 做挑战应答，读卡器/密钥体系/运维往往比卡本身更贵。

**成本结论**：ISO7816 接触式 CPU 卡最便宜（卡约 2–10 元、读卡模块约 10–30 元），但插卡慢、触点易磨损，**插槽怕水、怕灰尘、怕低温结露**；室外雨水/风沙环境下故障率和维护成本会吃掉省下的卡钱，不建议作为室外主方案。DESFire EV3 卡约 5–20 元/张，配 PN532（低成本）或 RC663（更强）+ SAM，非接触、IP65 好做，是 L2 室外默认。若室外坚持接触式，必须做防尘盖/排水/加热除湿，并接受更高的巡检和更换频率。

---

## 2. 架构

```
卡/PIN ──▶ 控制面 verify-challenge（level=L2）
                │ 签 L2 票据（sub/group/dev/jti/nonce）
                ▼
终端 RGB + IR 双目采集 ──▶ face-service /v1/verify
                              ├─ SeetaFace6：RGB 检测/对齐/特征/1:1
                              └─ IR 活体 provider：RGB+IR 反照率/翻拍判断
                              ▼
                     签名回执（rgbPassed + irPassed）
                              ▼
控制面：验签 + 卡/PIN + rgbPassed + irPassed + 人员/同意 → 开门
```

- RGB 负责人脸识别；IR 负责活体证据。`irMode=required` 时两者都通过才允许通行；`optional` 时 IR 不可用可标记 `irSkipped` 并按 RGB 结果，但 IR 明确判攻击仍拒绝；`off` 不采集 IR，只能定位为 L2-Basic。
- 1:N 在 L2 关闭；人员由卡/PIN 定位。
- IR 图像只在内存处理，不落盘；审计只记录 `irLiveness/irSkipped/reason/score`，不存 IR 图。
- `required` 下 IR 活体不可用时 **fail-closed**，走卡/PIN 或人工，不降级为纯 RGB；`optional` 只允许“未使用 IR”并留审计，不允许把攻击判成通过。

---

## 3. 硬件选型

### 3.1 自研一体机

| 部件 | 建议 |
| --- | --- |
| SoC | RK3568（4×A55，成本/功耗均衡）或 RK3588（A76，带屏/多路） |
| RGB | 2MP 全局快门（OV2311/AR0234 级），避免卷帘快门刷脸拖影 |
| IR | 1MP 黑白 IR（OV9281/AR0144 级），850nm 窄带滤光 |
| 双目基线 | 40–60mm；RGB/IR 光轴尽量平行，出厂标定 |
| 补光 | 850nm IR 补光，角度 30–60°；避免直射人眼；白光仅辅助 |
| 结构 | IP65、遮光罩、防拆开关、环境光传感器 |
| 安全 | SE/TPM（ATECC608/TPM2.0）、安全启动、密钥不导出 |
| 门禁接口 | 继电器/OSDP/Wiegand、门磁、出门按钮、消防联动 |

### 3.2 直接买认证终端

如果工期优先，直接选带 **RGB+IR 双目、IR 活体、OSDP/韦根** 的门禁一体机（海康/大华/宇视/熵基等），用厂商 SDK/ISAPI 接入。比自研快，但要确认：

- IR 活体是算法真实使用 IR，而不是只装了一个 IR 镜头；
- 是否支持离线开门、卡+人脸双因子；
- SDK 是否允许商用、是否支持二次开发；
- 是否支持 mTLS/设备证书/签名结果。

### 3.3 NFC/IC 卡选型

“NFC 卡”是一个很宽的说法，L2 不能只用卡号（UID）：

| 卡类型 | 风险 | 建议 |
| --- | --- | --- |
| EM4100/125kHz ID 卡 | UID 易复制 | 不用于 L2 |
| MIFARE Classic | UID/扇区可克隆 | 不用于 L2 |
| MIFARE DESFire EV2/EV3 | 支持挑战应答/加密 | **推荐** |
| CPU 卡（ISO7816） | 安全等级高 | 可用，成本低；接触式插槽怕水/磨损，室外优先非接触 DESFire |
| 手机 NFC/HCE | 取决于是否用 SE/挑战应答 | 可用，但不能只读 UID |

读卡方案：

- 13.56MHz 前端：PN532（低成本，ISO14443A/B）或 RC663（更强，支持更多卡型）；
- DESFire/CPU 卡需要 SAM 或安全模块做密钥/挑战应答，不要把主密钥放终端明文；
- 终端只拿“卡号/卡内安全标识”，映射到控制面的 `personUid`；
- 与门禁控制器优先 **OSDP**（可加密），Wiegand 只兼容老控制器；
- L2 的卡是“ possession 因子”，人脸是“ inherence 因子”，两者都过才开门。

### 3.4 室外环境设计

“室外什么都有”意味着不能按室内思路做：

- 防护：IP65/IP66、疏水镀膜、遮光罩、防拆开关；
- 阳光：避免镜头朝正西/正东直射；HDR/全局快门；850nm 窄带滤光；环境光传感器；
- 夜间：850nm IR 补光，功率按 0.3–1.0m 识别距离选；符合 IEC 62471 人眼安全；
- 雨雾：镜头疏水/加热除雾；必要时雨刷；
- 温度：-20~60°C 宽温；低温加热、高温散热；
- 电气：PoE/12V、防雷/浪涌、UPS、接地；
- 安装：高度 1.3–1.5m，俯角 10–15°，避免逆光；人脸距离 0.3–1.0m。

### 3.5 IR 活体 SDK

可选路线：

- **ArcSoft**：RV1109/RK356X 系列支持 RGB/IR 活体、1:1，离线激活；需确认具体型号和授权。
- **商汤/旷视/云从**：商用 IR/3D 活体 SDK，效果好、成本高、需合同。
- **自研 IR 模型**：不推荐用于 L2 生产；IR 数据/攻击样本不足，误拒和泛化风险高。
- **SeetaFace6**：继续用于 RGB 识别；IR 活体作为独立 provider，不要把 RGB FAS 当 IR 活体。

---

## 4. 协议改动

### 4.1 票据

控制面根据设备 `meta.securityLevel` 和 `meta.irMode` 签发（旧票据不带时按 `L1/off`）：

```json
{
  "purpose": "verify",
  "level": "L2",
  "irMode": "required",
  "sub": "subject uuid",
  "dev": "dev_outdoor",
  "challenge": "...",
  "jti": "...",
  "nonce": "...",
  "iat": 0,
  "exp": 0
}
```

L2 下 `issueFaceIdentifyTicket` 直接 403 `face_identify_disabled_for_l2`；只允许 1:1。人脸服务对 L2 的 identify 票据再做一次 403 `l2_identify_disabled` 兜底。

### 4.2 `/v1/analyze` 扩展

```http
POST /v1/analyze
{
  "image": "<RGB base64>",
  "mime": "image/jpeg",
  "irImage": "<IR base64，L2 可选；required 必带>",
  "irMime": "image/jpeg",
  "purpose": "enroll|verify",
  "want": ["embedding","liveness","quality","irLiveness"]
}
```

响应：

```json
{
  "embedding": ["..."],
  "dim": 1024,
  "model": "seetaface6-resnet50-1024",
  "modelFamily": "seetaface6",
  "liveness": { "passed": true, "real": 1.0, "spoof": 0.0, "fuzzy": 0.0 },
  "irLiveness": {
    "passed": true,
    "score": 0.93,
    "reason": "real_face",
    "provider": "vendor-ir-v1"
  },
  "quality": { "passed": true, "score": 0.8 }
}
```

- `irLiveness` 必须由真正消费 IR 的算法产生，不是 SeetaFace6 RGB FAS；`irMode=off` 时忽略 `irImage`，不产生该字段。当前 SeetaFace6 引擎只处理 RGB，face-service 的 IR 活体走独立 provider（`POST {FACE_IR_LIVENESS_URL}/v1/ir-liveness`），不把 `irImage` 转发给 SeetaFace6；这里的 `/v1/analyze` IR 字段是为自带 IR 活体的商用引擎预留的扩展契约。
- `irMode=required`：缺 `irImage` → `400 ir_required`；未配置 provider → `503 ir_liveness_unavailable`；provider 超时/不可达/5xx → `503 ir_liveness_unavailable`（fail-closed）。
- `irMode=optional`：没有 `irImage` 或 provider 不可用时标记 `irSkipped=true` 并按 RGB 结果；provider 明确判攻击时仍拒绝，`irSkipped=false`。
- IR 图不落盘、不进日志；只返回分数/原因。IR 图参与请求指纹，同一 `jti` 换 IR 图按重放处理。
- RGB 和 IR 必须来自同一终端、同一挑战；票 `dev/nonce/jti` 绑定。

### 4.3 回执

```json
{
  "outcome": "match",
  "liveness": true,
  "level": "L2",
  "irMode": "required",
  "irLiveness": true,
  "irSkipped": false,
  "model": "seetaface6-resnet50-1024"
}
```

`irMode=off` 时回执不出现 `irLiveness/irSkipped`；`optional` 跳过时是 `irLiveness=false, irSkipped=true`。

控制面 L2 校验：

- 回执签名有效；
- 回执 `level/irMode` 与设备**当前** `meta.securityLevel/meta.irMode` 一致（否则 403 `face_security_mismatch`）；
- `level=L2` 时 `liveness=true`（否则 403 `liveness_required`）；
- `irMode=required` 时 `irLiveness=true` 且 `irSkipped≠true`（否则 403 `ir_liveness_required`）；`optional` 允许 `irSkipped=true`，但 `outcome=match` 仍必须由 RGB 结果支撑；
- 人员为 active、同意未过期；
- 卡/PIN 因子已通过；
- 1:N 票据不存在。

---

## 5. 终端与刷卡

L2 的“卡/PIN”就是第一因子：

1. 读卡/输入工号/PIN → `personUid`；
2. 调 `verify-challenge`；控制面按设备 `securityLevel=L2` 签 L2 票据；
3. 按 `irMode` 采集 RGB（`required` 必须同时采 IR；`optional` 有则采；`off` 不采）；
4. 本地做质量预检（人脸大小/角度；IR 过曝/欠曝）；
5. 将 RGB（+ `required/optional` 下的 IR）发 face-service；
6. 只有 `verified=true` 才开门；`required` 还要求回执 `irLiveness=true`，`optional` 的 `irSkipped=true` 只代表“未用 IR”，不能当成 IR 通过；
7. 写打卡记录（`method=face, factor=card+face, level=L2, irMode, irUsed`）。

终端要求：

- 安全区存设备密钥；mTLS 客户端证书；
- 防拆开关触发告警/禁用；
- 采集帧签名（至少 HMAC，最好设备私钥签名）；
- 失败锁定：同一卡/设备连续失败 N 次锁定，转人工；
- 离线策略：断网时卡/PIN 走本地权限表，人脸不参与离线开门。

---

## 6. 测试与验收

### 6.1 攻击集（每类 ≥200 样本）

- 打印照片：相纸/黑白/弯曲/强光/暗光；
- 手机/平板屏幕：不同亮度、摩尔纹、防窥膜、播放视频；
- 面具：纸/硅胶半脸/3D 头套；
- IR 攻击：打印照片在 IR 下、屏幕 IR 反射、IR 补光过曝/欠曝；
- 换脸/Deepfake、虚拟摄像头、注入；
- 票据重放、回执篡改、跨设备、跨 challenge；
- 断网/重启/证书过期/防拆。

### 6.2 指标

- APCER/BPCER、@FAR=1e-3/1e-4；
- 按室内/室外、白天/夜间、逆光、戴镜、年龄分层；
- 1:1 通过率、误拒率、P95 延迟；
- IR 活体单独报告：print/screen/mask 分类通过率。

### 6.3 验收门槛

- 打印照片/手机屏幕攻击 APCER ≤ 目标值（按客户风险定，建议 ≤1%）；
- 正常用户误拒率可接受（先测 2–4 周）；
- L2 下 1:N 接口 403（控制面 `face_identify_disabled_for_l2` / 人脸服务 `l2_identify_disabled`）；
- `required` 无 IR provider 或缺 `irImage` 时拒绝（503/400），不降级为纯 RGB；
- `optional` 无 IR 时回执 `irSkipped=true` 且审计可见，不能写成 IR 通过；
- `off` 回执不出现 `irLiveness/irSkipped`，不能对外宣称 IR 防伪；
- mTLS/证书/防拆/失败锁定演练通过；
- PIA、同意文本、等保/备案材料齐全。

---

## 7. 实施路线

| 阶段 | 内容 | 周期 |
| --- | --- | --- |
| L2-A | 协议/票据 level、`/v1/analyze` RGB+IR、IR provider 接口、fail-closed、终端双摄模拟 | 1–2 周 |
| L2-B | 选型/采购 RGB+IR 模组与 IR 活体 SDK；终端采集/标定/补光 | 2–4 周 |
| L2-C | 室外 1 个门试点：卡+人脸、攻击集、mTLS/防拆/失败锁定 | 2–4 周 |
| L2-D | 3 个门推广、阈值固化、运维/合规材料 | 2–3 周 |

**L2-A 可以现在做**（不依赖硬件）：先把协议、双图契约、IR provider 接口和 fail-closed 做出来；L2-B 再等硬件/SDK 到位。

**当前进度（2026-12-09）**：L2-A 的协议部分已落地——票据/回执带 `level/irMode/irLiveness/irSkipped`，face-service 支持 `off/optional/required` 与 400/503 fail-closed，控制面按回执做 L2 强校验并关闭 1:N，terminal-sim 支持 RGB+IR 采集。真实 IR 活体 SDK、RGB+IR 模组、mTLS/证书生命周期仍属 L2-B/C，不能用协议壳验收 IR 防伪。

---

## 8. 已定与仍需确认

**已定**：

1. **终端形态**：自研一体机（不是直接买认证终端），硬件要求见第 3 节。
2. **安全等级**：按 L2 设计；`L2 + irMode=off` 只是 L2-Basic，不宣称 IR 防伪。
3. **IR 策略**：按设备可选 `off/optional/required`；室外高安全门建议 `required`，过渡期可用 `optional` 并接受审计记录 `irSkipped`。
4. **卡方向**：按 CPU/DESFire 路线评估（不用仅 UID 卡）；室外优先非接触 DESFire EV3 + SAM，接触式 ISO7816 CPU 卡只用于低风险/室内，避免插槽进水/磨损（见 1.3）。
5. **环境**：室外环境复杂，按 IP65、遮光/补光、宽温、防雷和雨雾维护设计（见 3.4）。

**仍需确认**：

1. **IR 活体 SDK**：ArcSoft / 商汤 / 旷视 / 云从，必须确认 IR 活体包含在授权内，且能提供稳定的 HTTP/本地接口；自研 IR 模型不推荐上生产。
2. **卡的具体型号与密钥体系**：DESFire EV2/EV3 还是 ISO7816 CPU 卡、是否上 SAM、控制面如何映射 `personUid`。
3. **室外试点点位勘察**：阳光直射方向、夜间照度、雨棚/遮光、安装高度和识别距离，决定 IR 补光功率与结构件。
4. **合规边界**：PIA、单独同意文本、等保/备案范围，以及非人脸通道（卡/PIN/人工）的现场流程。

在这些确认前，L2-B 的硬件/SDK 采购不要一次铺开；先用 terminal-sim + 真实 RGB 引擎把 L2-A 联调完，再按点位试点。
