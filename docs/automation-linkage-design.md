# 门禁联动与可视化编排设计

> 状态：设计草案 v0.4 · 2026-12-10（P0 已落地，实现状态见 §17）
> 关联文档：[设备接入](device-integration.md) · [API 参考](device-api.md) · [人脸服务](face-service.md) · [人脸平台设计](face-platform-design.md)
>
> v0.4 定稿：终端**长轮询优先、短轮询兜底、pending 可作屏幕终态**；门锁固件 `sig + 30s actionId 去重 + expiresAt + 看门狗` 必做、门磁状态可选；后台手动开锁给 **admin**（reason + 二次确认 + 审计，无审批流），`door.hold` 仅 superadmin。

## 0. 结论摘要

1. **联动引擎 = 触发 + 条件 + 动作**。门锁是**独立的 LTE/WiFi 自研设备**，开锁走云端下行并**同步等待设备确认（ack）**，终端按确认结果展示“已解锁 / 正在开门 / 未能确认 / 开锁失败 / 门锁离线”；灯、音响等非安全动作异步执行，不阻塞回执。**没有配置联动的终端就是纯打卡设备**，响应不带 `unlock`，行为和现在完全一致。
2. **下行通道**：已定 **P0 用 WebSocket**（复用现有设备令牌 + HMAC，零新增基础设施）；MQTT 留到多站点/门锁数量上来、需要 QoS1 和 LWT 时再迁。**管理端实时用 SSE**；**终端结果更新用长轮询**，不给终端引入 SSE（§6.7.8）。
3. **可视化画布只存节点位置**，连线由规则表推导，避免“画布一份、规则一份”的双份真相；未参与联动的打卡终端默认不显示。
4. **设备表扩展** `kind / capabilities / transport / siteId`，不另起一套平行设备体系；老设备默认 `kind=terminal`，行为不变。
5. 安全底线：开锁只能是**有时限的脉冲**（服务端和设备双重上限）、**过期即丢弃**、**没拿到 ack 绝不对终端说“已开”**；消防释放**硬件旁路**；TTS 默认不播姓名。
6. 单站点、自研设备、灯/音响断网不工作要求（已确认）。**门锁断网 = 无法人脸开门，现场靠物理手动开锁兜底**（已确认）；后台手动开锁存在，但它也依赖云和门锁网络，不能算断网兜底（见 §11、§15）。

### 0.1 已定稿的三个细节（2026-12-10）

| 问题 | 结论 | 理由 |
| --- | --- | --- |
| 终端怎么等结果 | **长轮询优先**（`waitMs=3000`）；不支持则 500ms 短轮询；只能同步等一次时，`pending` 作为屏幕终态 | 服务端都支持，终端按自己能力选，不阻塞 P0 |
| 门锁固件要做到什么 | `sig` 校验、30s `actionId` 去重、`expiresAt`、脉冲看门狗**必做**；门磁/锁舌状态**可选** | 安全底线不能省；门磁是锦上添花 |
| 后台手动开锁权限 | **admin** 可开：必填原因 + 二次确认 + 审计 + 限流；P0 不做审批流；`door.hold` 仅 superadmin | 日常运维要能用；高风险动作单独收紧 |

---

## 1. 需求与边界

### 1.1 用户故事

| # | 角色 | 故事 |
| --- | --- | --- |
| U1 | 管理员 | 在某台识别终端上配置："识别通过 → 门锁开 + 屏幕显示已解锁 + 走廊灯亮 + 播报欢迎语"，不写代码 |
| U2 | 管理员 | 在一张平面图上把门、灯、音响拖到对应位置，拖一条线就连成联动，一眼看清哪个门控制哪些设备 |
| U3 | 管理员 | 临时手动开一次门 / 开一盏灯，操作进审计 |
| U4 | 运维 | 某个联动没生效时，能查到：触发有没有来、规则有没有命中、指令发没发、设备回没回 |
| U5 | 安全负责人 | 任何配置都不能让门“常开”、不能让断网时人出不去，也不能通过语音泄露谁刚进门 |

### 1.2 非目标（本期不做）

- 不做通用 IoT 平台（不接入摄像头流、不做视频 AI、不做楼宇 BA 协议网关）。
- 不做跨站点集中编排（当前单站点；规则作用域按站点）。
- 不做“人脸图像拖拽”：图像依旧不经过控制面，控制面只拿 `verified/decision` 和人员 ID。
- 不替代门锁/现场安全设施：消防、紧急出门按钮、机械钥匙、门磁防拆、胁迫码仍在门锁固件/硬件层。
- P0 不接第三方灯/音响（全自研），不做边缘网关离线联动（灯/音响断网不工作要求）。

### 1.3 关键假设（已确认的按 2026-12-10 结论）

1. 门锁是**独立设备**，通过 **LTE 或 WiFi** 直连控制面，**没有终端本地继电器通道**；开锁只能走云端下行，且必须等到门锁 ack（§6.7）。
2. 门锁是**自研固件**，能实现：`actionId` 去重、`expiresAt` 校验、脉冲时长上限、ack 回报。
3. 灯/音响/屏也是自研，WiFi/LTE；断网时不工作要求。
4. **单站点**，设备量几十台，单实例部署。
5. 画布背景是**平面图/示意图**，不是实时摄像头画面。
6. 门锁支持**物理手动开锁**（机械钥匙/手动旋钮/按钮）。这是断网时唯一可靠的开锁方式；后台手动开锁也存在，但它依赖云和门锁网络，不算断网兜底。
7. 终端结果等待按能力分级：**优先长轮询 3–5s**；不支持则 500ms 短轮询；只能同步等一次时，`pending` 作为屏幕终态（已确认，不阻塞 P0）。
8. **没有联动的终端按“仅打卡”处理**：不要求创建门锁/灯设备、不要求出现在画布，`verify-result` 不返回 `unlock`。

如果第 6 条不成立（门锁没有物理手动），人脸开门在断网时就是完全的单点，P0 上线前必须补硬件兜底。

---

## 2. 现状与约束

| 已有能力 | 位置 | 对联动的影响 |
| --- | --- | --- |
| 设备令牌 + HMAC 签名（含时间窗/防重放） | `server/utils/device-signature.ts` | 新通道直接复用这套身份，不引入第二套凭据 |
| 心跳与在线会话（`2.5 × heartbeatIntervalSec` 判离线） | `server/plugins/device-sessions.ts` | MQTT 的 LWT 可以替代/补充它，但 HTTP 心跳要保留 |
| 人脸回执落地（`verified/decision`，票据一次性） | `server/api/device/face/verify-result.post.ts` | 这是最自然的联动触发点，且响应可携带开锁确认结果 |
| 打卡事件（含 `method`、方向） | `server/api/device/events.post.ts` | 卡/PIN 触发源 |
| 请求追踪（traceId/spanId） | `server/utils/trace.ts` | 联动运行、指令、ack 全程带同一个 traceId |
| 限流（单设备 120/min） | `server/utils/ratelimit.ts` | 联动要防止“识别风暴”触发动作风暴 |
| 双数据库方言（SQLite/PG） | `server/db/schema.{sqlite,pg}.ts` | 所有新表必须两份 schema 同步改 |

**缺口**：没有任何“控制面 → 设备”的下行通道；设备也没有“被控设备”的概念（现有 `devices` 全是识别终端）。

---

## 3. 总体架构

### 3.1 三条通道，不要混用

| 通道 | 方向 | 用途 | 方案 |
| --- | --- | --- | --- |
| 上行 | 设备 → 控制面 | 心跳、打卡、人脸票据/回执 | **保持 HMAC/HTTP**，不改造 |
| 下行 | 控制面 → 被控设备 | 门锁、灯、音响、屏 | **P0：WS；P2：MQTT**（§7） |
| 管理端实时 | 控制面 → 浏览器 | 运行流、设备在线状态、画布高亮 | **SSE**（单向、断线重连简单） |

> 三条通道职责不同：浏览器实时不要塞进设备通道；联动指令也不能让浏览器直连设备，必须经服务端鉴权、规则匹配和审计。

### 3.2 执行位置：门锁走云端同步确认，其余异步

| 动作 | 执行位置 | 理由 |
| --- | --- | --- |
| 开锁脉冲 | 控制面 → WS → 门锁，**同步等待 ack** | 门锁是独立 LTE/WiFi 设备，没有终端本地继电器；ack 决定终端显示什么 |
| 灯 / 音响 / 屏 | 控制面 → WS，异步 | 非安全，失败不影响通行；断网可不可用 |
| 第三方设备 | P2 适配器（厂商云 API / 本地 HTTP） | 当前全自研，P0 不做 |
| 网关下的 LAN 设备 | 边缘网关（P3，可选） | 离线可用；当前不要求离线，优先级最低 |

**核心判断**：门锁既然只走云端，开锁就在关键路径上。必须把“确认”做成协议的一部分：

- 服务端拿到门锁 ack 才能对终端返回 `unlocked`；
- 没拿到 ack 只能返回 `pending`，由终端继续显示“正在开门”，**不能谎报成功，也不能武断报失败**；
- 门锁已知离线 → 立即返回 `unavailable`，别再等超时；静默掉线则靠 2.5s 超时返回 `pending`。
- 门锁断网/云故障时，人脸开门不可用；现场用**物理手动开锁**（已确认）。后台手动开锁同样依赖云，不能作为断网兜底。

### 3.3 时序

开锁（同步确认，回执等门锁 ack）：

```
终端                    控制面/引擎                    WS Hub                  门锁
 │ verify-result         │                              │                       │
 ├──────────────────────▶│ 1. 校验回执、匹配规则        │                       │
 │                       ├─ 2. 建 run/action(actionId) ─▶│                       │
 │                       │ 3. 投递 command ─────────────▶│──── command ─────────▶│
 │                       │                              │◀──── ack ─────────────┤
 │◀── 4. {verified,      │◀──── ack（或超时）───────────┤                       │
 │     unlock:{status}}  │ 5. 更新 run/action           │                       │
 │ 6. 按 status 显示      │                              │                       │
```

- 第 4 步最多等 `UNLOCK_ACK_TIMEOUT_MS`（默认 2500ms，范围 1500–5000）。
- 超时不是失败：返回 `unlock.status="pending"`，终端显示“正在开门…”并可用长轮询等状态（§6.7）。
- 门锁的 WS 不在线时，第 3 步直接失败，返回 `unavailable`，不占用等待时间。

灯/音响（异步，与开锁并行）：

```
回执响应不等灯/音响
   └─ 动作入队 → WS 投递 → ack 尽力而为 → 更新 run（失败不影响终端）
```

灯/音响和开锁在同一次触发里时，**并行投递**，回执只等门锁 ack；这样“开门 + 灯亮 + 播报”不会累加延迟。

### 3.4 组件清单（落到文件）

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| 规则表/运行表 | `server/db/schema.{sqlite,pg}.ts` | 数据模型（§9） |
| 协议/类型定义 | `shared/automation.ts` | 触发/条件/动作/布局的 TS 类型，前后端共用 |
| 规则匹配器 | `server/utils/automation/matcher.ts` | 纯函数：事件 + 规则 → 命中/原因 |
| 动作执行器 | `server/utils/automation/engine.ts` | 冷却、去重、调度、超时、重试 |
| 通道抽象 | `server/utils/automation/channel.ts` | `deliver()` / `request()` 统一接口 |
| WS 通道 | `server/routes/api/device/ws.ts` + `server/utils/automation/ws-hub.ts` | 长连接、投递、**同步 ack（request/response）**、门锁串行 |
| MQTT 通道 | `server/utils/automation/mqtt.ts` | P2 接入 broker |
| SSE | `server/api/admin/automation/stream.get.ts` | 管理端运行流 |
| 开锁状态查询 | `server/api/device/unlock-status.get.ts` | 终端在 `pending` 后长轮询确认结果（§6.7） |
| 触发钩子 | `verify-result` / `events` 路由末尾 | 落 run、同步等开门 ack、异步投递灯/音响 |
| 管理 API | `server/api/admin/automation/**` | 规则 CRUD、试运行、运行记录 |
| 画布 | `app/pages/admin/automation/scenes.vue` + `app/component/automation/*` | 拖拽编排 |

---

## 4. 设备模型

### 4.1 分类与能力

`devices` 增加 `kind` 与 `capabilities`，能力决定“能不能被选为动作目标”：

| kind | 说明 | capabilities 示例 |
| --- | --- | --- |
| `terminal` | 识别终端（现有设备） | `["face.verify","face.identify"]`（保留 `relay.pulse` 给未来带继电器的终端） |
| `door` | 独立 LTE/WiFi 门锁（自研） | `["door.unlock","door.hold","door.state"]` |
| `lamp` | 灯/继电器/调光模块 | `["lamp.on","lamp.off","lamp.toggle","lamp.set"]` |
| `speaker` | 音响/播报器 | `["speaker.tts","speaker.play"]` |
| `display` | 屏/广告机 | `["display.show"]` |
| `sensor` | 门磁、人体感应 | `["sensor.door","sensor.motion"]`（只做触发源） |
| `gateway` | 边缘网关/协议桥 | `["gateway.bridge"]` + 子设备 |

- 能力列表由**服务端**维护白名单（`server/utils/automation/capabilities.ts`），前端下拉只展示合法值。
- 规则保存时校验：`action.type ∈ target.capabilities`，否则 400。
- `transport`：`http | ws | mqtt | local`，决定用哪个通道投递。

### 4.2 复用 `devices`，不新建平行表

| 方案 | 优点 | 缺点 | 结论 |
| --- | --- | --- | --- |
| 复用 `devices` + `kind/capabilities` | 凭据、会话、操作记录、限流、后台列表全部复用；一台设备一个身份 | 表语义变宽 | ✅ 采用 |
| 新建 `actuators` 表 | 语义干净 | 凭据/在线/审计要重做一遍，且“网关带子设备”很难表达 | ❌ |

老数据迁移：`kind` 默认 `terminal`、`transport` 默认 `http`、`siteId` 为空。存量设备的行为完全不变。

### 4.3 在线状态

| 通道 | 在线判定 | 离线感知 |
| --- | --- | --- |
| HTTP | 最后请求时间 + `2.5 × heartbeatIntervalSec` | 现有机制，分钟级 |
| WS | 连接存活 + 应用层 ping（WiFi 20s / LTE 60s） | 已知断开即时；静默掉线 WiFi ~40s / LTE ~120s |
| MQTT | broker 会话 + LWT | 秒级 |

`presence` 是**派生状态**，由通道维护，不手工编辑；后台展示“在线/离线/未知”。

---

## 5. 规则模型

### 5.1 触发器

| type | 来源 | 关键字段 |
| --- | --- | --- |
| `face.verified` | `verify-result` / `identify-result` | `terminalDeviceId`、`decision`、`personId`、`level`、`irMode` |
| `face.rejected` | 同上 | `reason`（no_match / liveness_failed / consent_expired） |
| `access.verified` | `events.post` | `method`（card/pin/face）、`direction` |
| `door.opened` / `door.closed` / `door.held` | 门磁上报 | `durationMs`（P2） |
| `device.online` / `device.offline` | 通道 | `lastSeenAt`（P2） |
| `schedule.tick` | 调度器 | `cron` + 站点时区（P2） |
| `manual` | 后台按钮 | `actorId` |

P0 只做前三个，已覆盖“识别设备 → 联动”的主场景。

### 5.2 条件

| type | 参数 | 说明 |
| --- | --- | --- |
| `time.window` | `tz, days[], from, to` | 按**站点时区**求值；跨零点要支持（22:00–06:00） |
| `person.match` | `personIds[], departments[], tags[]` | 不在名单内 = 不命中 |
| `direction` | `in \| out` | 只对带方向的事件生效 |
| `device.state` | `deviceId, on/off` | 可选，P2 |

条件求值用**收到事件的时间**（`receivedAt`），不用设备上报的 `occurredAt`，避免补录/时钟偏差把“夜间规则”打成白天。

### 5.3 动作

| type | 目标 kind | 参数 | 硬约束 |
| --- | --- | --- | --- |
| `door.unlock` | door | `durationMs` | 300–10 000；**只能脉冲**；**必须等 ack**；过期不补发 |
| `door.hold` | door | `durationMs` | ≤ 3 600 000；**必须 superadmin 发布**、自动到期、审计 |
| `lamp.on` / `off` / `toggle` | lamp | — | 可合并为 desired state |
| `lamp.set` | lamp | `on, brightness 0-100` | 同上 |
| `speaker.tts` | speaker | `text ≤ 200, volume, lang` | 默认**不播姓名**（隐私开关） |
| `speaker.play` | speaker | `soundId` | 白名单音效 |
| `display.show` | display | `templateId, text` | 模板白名单 |
| `webhook.post` | — | `url, headers, body` | 域名白名单；签名；超时 3s（P2） |
| `delay` | — | `ms ≤ 60 000` | 链内延迟，总时长也要限 |

所有动作都有 `timeoutMs`、`retries`、`delayMs`；动作链长度上限 **8**。

`door.unlock` 额外固定语义（不可关闭）：

- `requireAck = true`：服务端必须收到门锁 ack 才认为成功。
- `ackTimeoutMs` 默认 2500（1500–5000），由服务端配置；规则里不暴露。
- 门锁不在线 → 立即 `unavailable`，不等待。
- 超时后仍可能有迟到的 ack：状态记 `timed_out`，终端显示 `pending`，由状态查询/门磁最终判定。

### 5.4 规则示例

```json
{
  "name": "3F 门禁通过 → 走廊灯 + 欢迎语",
  "enabled": true,
  "priority": 100,
  "trigger": { "type": "face.verified", "params": { "terminalDeviceId": 12 } },
  "conditions": [
    { "type": "time.window", "params": { "tz": "Asia/Shanghai", "days": [1, 2, 3, 4, 5], "from": "09:00", "to": "18:00" } },
    { "type": "person.match", "params": { "departments": ["研发部"] } }
  ],
  "actions": [
    { "type": "lamp.set", "deviceId": 31, "params": { "on": true, "brightness": 80 }, "delayMs": 0, "timeoutMs": 3000 },
    { "type": "speaker.tts", "deviceId": 41, "params": { "text": "欢迎", "volume": 50 }, "delayMs": 300, "timeoutMs": 3000 }
  ],
  "cooldownMs": 5000,
  "maxRunsPerDay": 500
}
```

门锁联动的例子（只等门锁确认，灯/音响可另配规则并行）：

```json
{
  "name": "3F 门禁通过 → 开锁",
  "enabled": true,
  "trigger": { "type": "face.verified", "params": { "terminalDeviceId": 12 } },
  "actions": [
    { "type": "door.unlock", "deviceId": 7, "params": { "durationMs": 3000 } }
  ],
  "cooldownMs": 3000
}
```

### 5.5 语义

- **优先级**：同一次触发命中多条规则时，按 `priority DESC, id ASC` 执行；不同设备上的动作可并行，同一设备上的动作**串行**。
- **冷却**：`cooldownMs` 按 `(ruleId)` 计；冷却期内只记 `skipped`，不执行。
- **每日上限**：`maxRunsPerDay` 按站点本地自然日计。
- **禁用**：`enabled=false` 只停止新命中；已入队的 run 继续（除非显式取消）。
- **规则版本**：每次发布 `version+1`；run 里存 `ruleSnapshot`，改完规则仍能解释历史行为。
- **开锁只能由正向触发**：`door.unlock` / `door.hold` 只允许绑定 `face.verified`、`access.verified`、`manual`；`face.rejected`、`device.offline`、`door.forced` 等一律不可绑定，保存/发布时拒绝。

### 5.6 仅打卡终端（没有联动时）

系统必须允许“只打卡、不联动”的存在，这是默认形态：

- 一台 `kind=terminal` 设备**没有任何规则**时，就是仅打卡：`verify-result` / `identify-result` 正常返回 `verified/decision`，**响应里没有 `unlock` 字段**，老终端和现有流程完全不受影响。
- **不要求**先创建门锁、灯、音响，也不要求把设备拖进画布。设备详情显示“仅打卡”徽标，提供“添加联动”入口。
- 画布默认只显示“参与联动的设备”（有规则引用的终端 + 被控设备）；可切换“显示全部设备”，避免几十台打卡机把画布塞满。
- 规则匹配按“触发设备”建索引：没有规则的终端不会因为画布/设备数量增加而产生额外开销。
- 以后要给这台终端加门锁，只需新建规则；不需要迁移设备或改 `kind`。

---

## 6. 执行引擎

### 6.1 生命周期

```
请求线程内同步匹配（毫秒级，不落库）
   │ 未命中 → 只写 debug 日志，不建 run（避免写放大）
   ▼ 命中
写 automation_runs(status=queued)  ← 与回执落库同一个短事务，随后立即 commit
   ├─ 冷却/日上限未过 → skipped(cooldown|quota)
   └─▶ running
         ├─ 门锁动作：投递 → awaiting_ack（最多 ackTimeoutMs）
         │     ├─ ack ok        → succeeded
         │     ├─ ack nack      → failed（终端显示失败原因）
         │     ├─ 门锁离线      → failed(unavailable)
         │     └─ ack 超时      → action=timed_out，run=partial(ack_timeout)
         └─ 灯/音响/屏：异步投递，不阻塞回执
               ├─ ack ok       → 计入 run
               └─ 失败/过期    → run=partial（不影响门禁结果）
```

- 回执请求**只等门锁 ack**；灯/音响在同一时刻并行投递，不等它们。
- 一次触发里有多条门锁动作（理论上可配）时，按设备串行；P0 限制一条规则最多一个 `door.unlock`。

未命中不落库；命中但被冷却/上限拦下才落一条 `skipped`，便于解释“为什么没执行”。

**事务边界**：写 `run/action` 的短事务必须在**投递和等待 ack 之前提交**。SQLite 是单写者，不能拿着写事务等 2.5s 网络往返，否则整个服务被一个门锁拖住。顺序是：短事务落库 → commit → 投递 → await ack → 新事务更新结果。

每一步状态都落库：`automation_runs`（一次触发一条）+ `automation_run_actions`（每个动作一条）+ `device_commands`（每次投递一条）。

### 6.2 幂等与去重

- `automation_runs.dedupeKey` 唯一索引：
  - 人脸/打卡：`rule:{ruleId}:event:{challengeId | checkinEventId}`
  - 定时：`rule:{ruleId}:slot:{yyyy-mm-ddThh:mm}`
  - 手动：`manual:{ulid}`（不参与去重）
- 指令层：`device_commands.actionId` 全局唯一，设备侧按 `actionId` 去重。**at-least-once 投递 + 幂等执行**。
- 即使终端重试回执、WS 重连重发、MQTT 重投，也不会重复开灯/重复播报。
- 门锁固件**必须**在 ≥30s 窗口内按 `actionId` 去重：收到重复 command 只补发 ack，不再脉冲。
- 服务端增加“最近开锁”短路：同一 `(personId, doorDeviceId)` 在 5s 内再次触发，直接返回上次的 `actionId` 和结果（或 `pending`），不再投递。防止终端 HTTP 超时重试造成二次开门。
- ack 丢失后的重发使用**同一个 actionId**，门锁按幂等处理，不会变成 6 秒长开。

### 6.3 调度与并发

| 场景 | 做法 |
| --- | --- |
| 单实例（P0） | 进程内 `Map<deviceId, Promise>` 串行队列 + 全局并发上限（默认 20） |
| 进程重启 | 启动时把 `status=queued` 的 run 全部重新入队，按剩余 `delayMs` 计算执行时刻 |
| 多实例（P2） | PG `SELECT ... FOR UPDATE SKIP LOCKED` 轮询；SQLite 不支持多实例，明确禁止 |
| 门锁并发 | 每台门锁同时只允许 1 个 `door.unlock`；后来的排队，但到 `expiresAt` 直接过期，不补发 |
| 定时触发 | `automation_schedule_slots(ruleId, slot)` 唯一约束去重（多实例安全） |
| 触发风暴 | 同一规则冷却 + 每设备并发 1 + 识别端点既有 60/min 限流 |

### 6.4 超时、重试、过期

| 动作 | TTL（过期丢弃） | 重试 | 说明 |
| --- | --- | --- | --- |
| `door.unlock` | 3 000 ms | 1（同 actionId） | ack 等待 2500ms；超时返回 `pending`，不补发新动作 |
| `door.hold` | 2 000 ms | 1 | 幂等（设置保持状态） |
| `lamp.*` | 10 000 ms | 1 | 只保留最后的 desired state |
| `speaker.tts` | 5 000 ms | 1 | 过期不播，避免“人走了才欢迎” |
| `display.*` | 10 000 ms | 1 | |
| `webhook.post` | 10 000 ms | 2 | 指数退避 1s/3s |

规则：

- **过期即丢弃**，永不“补发开锁”。设备侧也要校验 `expiresAt`（防设备时钟/队列问题）。
- 同一设备的同类状态动作**合并**：排队中的 `lamp.on` 被 `lamp.off` 覆盖，只发最后一帧。
- 脉冲动作**永不合并**；重发只允许在 TTL 内、且必须复用同一个 `actionId`（依赖门锁 30s 去重）。**永不 retain（MQTT 保留消息）**。
- 门锁 ack 超时后，即使命令最终执行，也**不改写**已返回给终端的 `pending`，只更新后台状态（避免终端先显示失败、门却开了）。
- 同一门锁在 5s 内重复触发走“最近开锁”短路（§6.2），不再发新脉冲。

### 6.5 失败语义

| 故障 | 行为 |
| --- | --- |
| 控制面进程崩溃 | 回执已提交、run 已落库；重启恢复 queued；门锁动作按 TTL 重新投递（同 actionId） |
| 门锁 WS 断开 | 立即返回 `unavailable`；不排队、不补发开锁（状态类指令可重连补发） |
| 门锁离线 | 同 `unavailable`；终端显示“门锁离线”，并提示走机械/本地兜底 |
| 门锁 ack 超时 | action=`timed_out`，回执 `pending`；终端长轮询，过期无确认转 `unknown`；不补发新动作 |
| 门锁迟到 ack | 后台把 action 更新为 acked，run 记 `partial(late_ack)`；终端已显示的 `pending` 不改写 |
| 门锁 ack 明确失败 | run `failed(lock_nack)`；回执 `failed`，终端显示失败原因 |
| 灯/音响 ack 超时 | 按 TTL 重试；仍失败标记 `failed`，不影响门禁结果 |
| 动作链中间失败 | 默认继续后续动作（`stopOnError=false`），run 记 `partial` |
| 通道整体不可用 | 通道级熔断，run 记 `failed(channel_unavailable)`；门锁不可用，其他联动停摆 |
| 规则配错导致门常开 | 发布校验 + 时长上限 + 自动到期 + 审计告警（§8.5、§11） |

### 6.6 本地自执行（`localActions`，可选，当前硬件不走）

> 当前门锁是独立 LTE/WiFi 设备，P0 **不走**这条路径。保留它，是为了以后门锁改由终端继电器/同网段控制器驱动时，能恢复“断网也能开门”。

目标设备是**触发终端本身**或它的 `parentId` 网关时，动作不投递到下行通道，而是塞进 `verify-result` 的响应：

```json
{
  "verified": true,
  "decision": "match",
  "localActions": [
    {
      "id": "act_01J9Z3K2",
      "type": "relay.pulse",
      "channel": 1,
      "durationMs": 3000,
      "expiresAt": "2026-12-10T05:31:22.500Z"
    }
  ]
}
```

终端约定：

1. 先检查 `expiresAt > 本地时间`，过期不执行。
2. `durationMs` 取 `min(指令值, 固件上限 10s)`，继电器带硬件看门狗兜底。
3. 执行结果通过下一次打卡/心跳的 `meta.localActionResults` 回报（可选），用于审计。
4. 旧终端忽略未知字段，**协议向后兼容**。

业务动作 `door.unlock` 在未来自执行路径上会编译成 `relay.pulse`；P0 不启用，当前门锁走 §6.7 的云端确认协议。

### 6.7 开锁确认协议（P0 核心）

#### 6.7.1 响应契约

`verify-result` 在命中开锁规则时，响应新增 `unlock`（未命中则不返回该字段，老终端兼容）。`identify-result`（1:N 刷脸）命中时使用**同一套字段和状态**；`enroll-result` 永不返回 `unlock`。`events.post`（刷卡/PIN 打卡）命中开锁时同样返回 `unlock`，供没有刷脸环节的门禁使用。

```json
{
  "verified": true,
  "decision": "match",
  "unlock": {
    "actionId": "act_01J9Z3K2",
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

#### 6.7.2 状态语义

| status | 含义 | 终端显示 | 服务端记录 |
| --- | --- | --- | --- |
| `unlocked` | 收到门锁 ack 且成功（锁已执行开锁脉冲） | 绿色“已解锁，请通行” | action `acked`，run `succeeded` |
| `pending` | 命令已发出，窗口内没等到 ack | 黄色“正在开门…” + 长轮询 | action `timed_out`，run `partial(ack_timeout)` |
| `failed` | 门锁明确拒绝/执行失败 | 红色“开锁失败”，给重试/联系管理员 | action `failed`，run `failed` |
| `unavailable` | 门锁 WS 不在线 | 红色“门锁离线”，提示机械/本地兜底 | action `failed(unavailable)`，run `failed` |
| `unknown` | 超过等待窗口仍未确认，且没有门磁/最终状态 | 灰色“未能确认，请手动确认门是否打开” | action `timed_out`，run `partial(no_confirmation)` |

**严禁**：把 `pending` 显示成“失败”或“成功”。门可能已经开了，只是 ack 没回来。

**ack 的语义是“门锁执行了开锁脉冲”，不是“门磁确认已开”**。没有门磁时，终端文案用“已解锁，请通行”，不要写“门已开”；有门磁且确认开门后，才显示“门已开”。

#### 6.7.3 终端显示与交互

```
识别通过 → 开锁中 → unlocked / pending / failed / unavailable
                         └─ 到点未确认 → unknown
```

- 只有 `unlocked` 才显示“已解锁，请通行”。
- `pending`：显示“正在开门…”，优先用**长轮询**继续等：`GET /api/device/unlock-status?actionId=...&waitMs=3000`，服务端有结果就立刻返回，最多挂 3–5 秒。拿不到再按 500ms 短轮询兜底，直到 `expiresAt`；到点仍未确认转 `unknown`，显示“未能确认，请手动确认门是否打开”，**不报失败**。如果终端只能同步等一次（不支持长轮询/短轮询），`pending` 直接作为屏幕终态，不再查询。
- `unknown`：不提供“重试开锁”作为默认动作（避免二次脉冲），提示人工确认门态/走兜底，并通知管理员。
- `failed`：显示原因（门锁拒绝/执行失败），提供“重试”（重新识别/取票）和“联系管理员”。
- `unavailable`：显示“门锁离线”，提示使用物理手动开锁（机械钥匙/手动按钮）。
- 语音与屏幕解耦：语音只播“验证通过/请重试”，不播“已解锁/门已开”，避免和实际门态不一致。

#### 6.7.4 状态查询接口

终端在 `pending` 后长轮询：

```
GET /api/device/unlock-status?actionId=act_01J9Z3K2&waitMs=3000
Authorization: Bearer <设备令牌> + HMAC
```

```json
{ "actionId": "act_...", "status": "unlocked", "at": "...", "reason": null }
```

- `waitMs`：0–5000，默认 0（立即返回）。>0 时服务端**挂起请求**，直到状态变化或超时；这是“类 SSE 的推送感”，但不需要常连（§6.7.8）。
- 服务端用 `Map<actionId, Set<resolver>>` 注册 waiter；ack/nack/转 unknown 时立即 resolve 所有 waiter。
- 只允许发起该 action 的终端查询（`run.sourceDeviceId` 必须等于当前设备）。
- `expiresAt` 之前返回 `pending`/终态；`expiresAt` 之后仍未确认返回 `unknown`。
- 迟到的 ack 仍会更新后台和状态查询结果：终端查询可能从 `pending` 变成 `unlocked`；但**已经返回的 HTTP 响应不改写**。
- 超过 `expiresAt + 30s` 返回 `410 gone`。
- 查询本身计入限流，但不刷新在线会话；一次开锁通常只需 1–2 次查询。
- 响应加 `Cache-Control: no-store`；反向代理的读超时必须大于 `waitMs`（建议 ≥10s）。
- 终端不支持长轮询时：`waitMs=0` 立即取一次，再用 500ms 短轮询；终端只能同步等一次时，`pending` 直接作为屏幕终态，不再查询。
- 多实例部署时 waiter 只在单机内存里，需要共享 pub/sub 才能跨实例唤醒（P2 与多实例一起做）。

终端侧伪代码（长轮询一次即可，不需要 SSE 客户端）：

```ts
const r = await postSigned('/api/device/face/verify-result', { receipt })
if (!r.unlock) return showPass()                       // 仅打卡，没有联动
if (r.unlock.status === 'unlocked') return showUnlocked()
if (r.unlock.status !== 'pending') return showUnlockError(r.unlock) // failed / unavailable
showOpening()
const s = await getSigned(`/api/device/unlock-status?actionId=${r.unlock.actionId}&waitMs=3000`)
showUnlockResult(s.status)                             // pending 可再等一次；到 expiresAt 仍无结果按 unknown
```

#### 6.7.5 门锁固件契约（硬性，写进固件验收）

1. 收到 `command` 先校验 `sig` 和 `expiresAt`；签名不对或过期直接 nack(`invalid`/`expired`)，不执行。
2. 按 `actionId` 去重（≥30s 窗口）：重复命令只补发 ack，不再脉冲。
3. `durationMs = min(指令值, 固件上限 10s)`；继电器/电机必须带硬件看门狗，防止固件挂死导致常开。
4. ack 必须带 `actionId, ok, at, durationMs`；失败带 `error`。
5. **可选**：上报门磁/锁舌状态（`state`）。有门磁时作为最终判定依据，ack 只是快速路径；没有门磁时 ack 即最终结果（超时转 `unknown`）。
6. 断网/重启后**不得补执行**已过期命令；重连后先拉状态，不重放旧指令。
7. 门锁应保持长连接：WiFi 常连；LTE 至少 60s 心跳，不做深度休眠。休眠会让开锁延迟不可控，除非改成“先上线再下发”的唤醒流程。

以上 1–4、6–7 为必做项；5 有硬件就做，没有不阻塞 P0。

#### 6.7.6 服务端行为

- WS Hub 提供 `request(deviceId, command, timeoutMs)`：发 command，等同一 `actionId` 的 ack，超时 reject。
- 同门锁串行：`Map<deviceId, inflight>`，同时只允许一个 unlock；后来者排队，过期作废。
- ack 先到先 resolve；超时后迟到的 ack 仍更新 DB（`partial(late_ack)`），但不改写已返回的终端响应。
- 最近开锁短路：`(personId, doorDeviceId)` 5s 内重复触发**在创建新 run 之前**直接复用上次的 `actionId` 和结果（§6.2），避免终端重取票据/重试造成第二次脉冲。
- 门锁不在线（hub 已知）：不进入等待，直接 `unavailable`，省掉 2.5s 空等。

#### 6.7.7 延迟预算

| 段 | WiFi | LTE |
| --- | --- | --- |
| 终端 → 控制面 | 50–150ms | 100–400ms |
| 控制面 → 门锁 | 10–50ms | 50–300ms |
| ack 回传 | 10–50ms | 50–300ms |
| 端到端 p95 | < 800ms | < 2s |
| 建议 `ackTimeoutMs` | 2500 | 2500–4000 |

LTE 信号差时靠“pending + 长轮询 + 门磁”收尾，不靠无限加长等待。

#### 6.7.8 终端为什么不用 SSE

SSE 适合“浏览器持续收事件”，不适合“终端等一次开锁结果”：

| 维度 | 长轮询（推荐） | 终端 SSE |
| --- | --- | --- |
| 连接 | 一次 3–5s 的 HTTP 请求 | 常连 + 心跳 + 重连 |
| 时延 | ack 到了立刻返回，和推送体感一致 | 即时推送 |
| 竞态 | 查询的是**当前状态**，不会漏事件 | 必须先订阅，订阅前的 ack 会丢 |
| 鉴权 | 复用现有 HMAC GET | 要另做握手/续期 |
| 故障恢复 | 重新查一次即可 | 要事件 id/断点续传 |
| 适用 | 单次结果、低频 | 持续消息、远程控制 |

结论：

- **P0 终端用长轮询**，不引入 SSE。一次开锁最多 1–2 个请求，实现和排障都简单。
- **管理端**继续用 SSE 看运行流（它确实是持续事件）。
- 如果以后终端需要“持续收推送”（远程开门、消息、OTA 通知），再加一条独立的终端 SSE/WS 通道；不要为了等一次 ack 提前引入。

> 同样，门锁的 command/ack 也不建议拆成“SSE 下行 + HTTP 上行”：门锁需要双向、低延迟、带 ack 的连接，WS 一条连接就够；SSE+HTTP ack 会把鉴权、重连、顺序问题拆成两套。

### 6.8 多实例

- 单实例：一切进程内 + DB 恢复，最简单。
- 多实例：DB 队列 + `SKIP LOCKED`，SSE/WS 运行流走跨实例广播（PG `LISTEN/NOTIFY` 或 Redis）。
- 明确记录：**SQLite 部署不支持多实例**，与现状一致。

---

## 7. 下行通道选型：WebSocket vs MQTT

### 7.1 需求（先定义，再选型）

| # | 需求 | 权重 |
| --- | --- | --- |
| R1 | 把指令可靠送到设备，并知道是否执行成功（ack） | 高 |
| R2 | 设备短时离线后的处理策略：状态类可补，脉冲类必丢 | 高 |
| R3 | 同一 `actionId` 重复投递只执行一次 | 高 |
| R4 | 同一设备的指令顺序不能乱 | 中 |
| R5 | 只有控制面能发指令，设备只能收自己的 | 高 |
| R6 | 每次投递可追踪（traceId / actionId / ack / 错误） | 高 |
| R7 | 几十 → 几千设备；未来可能多实例 | 中 |
| R8 | 门锁：ack 端到端 p95 < 1.5s（WiFi）/ < 3s（LTE），且终端必须看到确认 | 高 |

### 7.2 对比

| 维度 | WebSocket（自建） | MQTT（EMQX/Mosquitto） | 本项目权重 |
| --- | --- | --- | --- |
| 新增基础设施 | 无（Nitro 进程内） | broker + TLS 证书 + 监控 + ACL | 试点期高 |
| 认证 | 复用设备令牌 + HMAC 握手 | 用户名/密码（令牌）或 mTLS + topic ACL | 平手 |
| 投递可靠性 | 自己实现队列/重试/ack | QoS1 + PUBACK + 持久会话 | MQTT 优 |
| 离线补发 | 自建 `device_commands` outbox | broker 会话队列（有上限/过期） | MQTT 优 |
| 在线判定 | 自建 ping/pong | LWT + retained presence | MQTT 优 |
| 水平扩展 | 需共享注册表/粘性会话 | 原生 pub/sub + 共享订阅 | MQTT 明显优 |
| 第三方生态 | 要自研适配 | ESP32/网关/智能设备普遍支持 | 当前全自研，暂不需要 |
| 运维复杂度 | 低 | 中（broker HA、证书轮换、ACL 漂移） | WS 优 |
| 设备端实现 | 需 WS 客户端（TLS + 帧） | 成熟 SDK 多 | MQTT 略优 |
| 延迟 | 相近；MQTT 多一跳 broker | 相近 | 平手 |
| 代理/防火墙 | 长连接可能被中间设备掐断 | 8883 一般更稳 | MQTT 略优 |
| 浏览器 | 原生支持 | 需 MQTT over WS 桥接 | 都不用于 UI |

补充一个常被忽略的选项：

| 方案 | 说明 | 结论 |
| --- | --- | --- |
| SSE 下行 + HTTP ack | 设备长连 SSE 收指令，用现有 HMAC POST 回报 | 可行但把一条逻辑通道拆成两条；重连鉴权要自己做；不选 |

终端等开锁结果也不走 SSE，用长轮询（§6.7.8）。

### 7.3 WS 方案（P0）

- Nitro 开启 `nitro.experimental.websocket = true`（已确认依赖里的 Nitro 2.14 支持；**仅 Node preset，serverless 不可用**）。
- 路由 `server/routes/api/device/ws.ts`，用 `defineWebSocketHandler`（h3 1.15 提供）。
- 握手：连接后 3 秒内发首帧鉴权，超时关闭：

```json
{ "type": "hello", "v": 1, "token": "evt_...", "ts": 1796718178, "nonce": "abc123", "sig": "hex" }
```

待签名串复用现有格式：`METHOD` 固定为 `WS`，`PATH_WITH_QUERY` 为 `/api/device/ws`，`bodyHash` 为空串的 SHA-256，其余字段取首帧里的 `ts/nonce`。服务端复用 `verifyDeviceSignature` 的同一套校验，避免第二套鉴权。

- 帧类型：

| 帧 | 方向 | 说明 |
| --- | --- | --- |
| `hello` / `hello.ok` | 设备 → 服务端 → 设备 | 鉴权、返回 `serverTime` |
| `command` | 服务端 → 设备 | `{type:"command", id(即 actionId), cmd(动作类型), params, issuedAt, expiresAt, traceId, sig?}`；门锁 `requireAck=true`，`sig` 必填 |
| `ack` | 设备 → 服务端 | `{id, ok, at, durationMs?, result?, error?}` |
| `state` | 设备 → 服务端 | 在线状态、灯/音响当前状态、门磁/锁舌（写入 `devices.meta` 或状态表） |
| `ping` / `pong` | 双向 | WiFi 20s；LTE 60s（省电/流量） |

- 连接注册表 `ws-hub.ts`：`Map<deviceId, socket>`；投递前检查 `readyState` 与 `bufferedAmount`。
- **同步 ack**：`ws-hub.request(deviceId, command, timeoutMs)` 返回 Promise；ack 按 `actionId` resolve。门锁开锁走这条路，灯/音响用 `send()` 不等待。
- **ack 归属校验**：ack 必须来自该门锁**已鉴权的同一条连接**，且 `actionId` 在该设备的 in-flight 表里；否则丢弃并记安全日志，防止别的设备伪造 ack。
- **指令签名**：门锁 `command` 带 `sig = HMAC(deviceSecret, "{id}\n{cmd}\n{expiresAt}")`，门锁校验通过才执行；防中间人/伪造注入。
- 门锁串行：每台门锁一个 in-flight；第二个开锁请求排队，到 `expiresAt` 作废。
- 门锁指令**不静默丢弃**；`bufferedAmount` 过高时直接拒绝新指令并返回 `unavailable`，由服务端决定是否重试。
- 门锁“离线”判定分两种：socket close 事件立即置离线；LTE 静默掉线靠心跳（2 次未 pong，WiFi ~40s、LTE ~120s）。开锁请求本身有 2.5s 超时兜底，不依赖 presence 判定。
- 重连：设备侧 1–30s 指数退避 + 抖动；重连后**只补发状态类指令**，门锁开锁不补发（过期即弃）。
- LTE 注意：NAT 空闲回收通常 30s–5min，LTE 心跳 60s 可保活但耗流量；门锁若是电池供电，优先评估 MQTT 长 keepalive 或“先上线后下发”。
- 多实例限制：连接只在一台实例上，其他实例要投递必须经共享 pub/sub 或粘性路由。P0 单实例不做。

### 7.4 MQTT 方案（P2）

- Broker：EMQX 单节点起步（3–5 千设备够用），需要 HA 再上集群；TLS 8883。
- 认证：`username={publicId}`，`password=` 控制面签发的短期设备令牌（24h，走现有 HTTP 续期）；后续可升级 mTLS。
- 主题（`siteKey` 为站点稳定 key）：

| 主题 | QoS | Retain | 用途 |
| --- | --- | --- | --- |
| `enevts/v1/{siteKey}/{publicId}/cmd` | 1 | ❌ | 下行指令 |
| `enevts/v1/{siteKey}/{publicId}/ack` | 1 | ❌ | 执行结果 |
| `enevts/v1/{siteKey}/{publicId}/state` | 1 | ✅ | 设备上报状态（reported） |
| `enevts/v1/{siteKey}/{publicId}/presence` | 1 | ✅ | `online` + LWT `offline` |
| `enevts/v1/{siteKey}/{publicId}/event` | 1 | ❌ | 门磁/按钮等上行（可替代部分 HTTP） |
| `enevts/v1/{siteKey}/gateway/{publicId}/scene` | 1 | ✅ | 编译后的场景包（P3 边缘） |

- ACL：设备只能 `sub` 自己的 `cmd`，只能 `pub` 自己的 `ack/state/presence/event`；网关按站点前缀授权；控制面 `pub` 所有 `cmd`、`sub` 所有 `ack`（共享订阅 `$share/control/enevts/v1/+/+/ack`）。
- **保留消息铁律**：
  - 只有**幂等的期望状态**（灯亮度、场景包、presence、reported state）可以 retain。
  - **`cmd` 永不 retain**：一条保留的“开锁”会在每次重连时重新触发。
  - 指令必须带 `expiresAt`，设备忽略过期指令。
- 会话：`cleanStart=false` + `sessionExpiryInterval=3600`；但**不以 broker 队列为唯一真相**，仍以 `device_commands` 为账本，收到 `presence=online` 时补发未过期状态指令。
- 指令签名（可选，建议对 `door.*` 强制）：`sig = HMAC(secret, "{id}\n{cmd}\n{expiresAt}")`，防 broker 侧伪造/重放。

### 7.5 推荐与迁移阈值

**已确认：P0 用 WS。** 通道接口做成可替换的 `DeviceChannel`；P2 视情况换 MQTT，业务代码不动。

| 阶段 | 选择 | 理由 |
| --- | --- | --- |
| 现在（单站点、全自研、几十台、门锁 LTE/WiFi） | WS | 零新基础设施，复用 HMAC，能实现同步 ack |
| 扩容/弱网（多站点 / ≥50 设备 / LTE 电池设备 / ack 丢包率 >1%） | MQTT | QoS1、LWT、持久会话、省电 keepalive |
| 第三方设备 | 适配器（厂商 API/本地协议） | 当前不接，P2 再说 |
| 管理端实时 | SSE | 单向、自动重连、过代理稳 |
| 门锁 | 云端 WS + 同步 ack | 当前硬件没有本地继电器；靠 pending + 长轮询 + 门磁收尾 |

**何时必须迁移（满足任一）**：

1. 设备数 > 50，或单站点 > 20 台被控设备；
2. 多站点部署（WS 的粘性与注册表成本开始显现）；
3. **ack 丢失/超时率 > 1%**，或 LTE 弱信号点位的开门成功率不达标；
4. 门锁改为**电池供电**，20–60s WS 心跳的功耗不可接受；
5. 接入第三方网关/智能设备，需要标准总线。

**何时不要迁**：单站点、几十台、还想保持“一个 Node 进程 + SQLite”的极简形态——WS 足够，MQTT 只是额外运维负担。

> 门锁在云端单点上，这是当前硬件的既定事实。迁移 MQTT 不会消除这个依赖，只是把“可达性/重试/在线感知”做得更好；真正的兜底仍然是现场物理手动开锁。

### 7.6 管理端实时：SSE

SSE 只服务浏览器管理端；终端的结果更新用长轮询（§6.7.8），两者不要混。

- `createEventStream`（h3 1.15 已提供），路由 `server/api/admin/automation/stream.get.ts`。
- 事件：`run.started / run.finished / unlock.pending / unlock.unknown / action.acked / action.failed / device.presence`。
- 15s 注释心跳；`X-Accel-Buffering: no`；断线由 `EventSource` 自动重连。
- 只推“增量事件”，页面初次加载走 REST，避免 SSE 承担全量。

### 7.7 决策记录

> **ADR-001 设备下行通道**
> 状态：接受（已按硬件确认）
> 决定：业务层只依赖 `DeviceChannel.deliver()` / `request()`；P0 实现 WS；门锁走云端同步 ack（`unlocked/pending/unknown/failed/unavailable`）；灯/音响异步；管理端用 SSE；MQTT 作为扩容/弱网/电池设备时的演进。
> 理由：门锁是独立 LTE/WiFi 设备，没有本地继电器通道；WS 复用现有身份体系，单站点规模足够；ack 是终端显示的唯一可信来源。
> 后果：**开锁依赖云和门锁网络**；必须实现 pending + 长轮询 + 门磁收尾；门锁固件必须实现 `actionId` 去重、`expiresAt` 校验和脉冲看门狗；P0 需要自研 ack/超时/串行（约 300–500 行）。
> 重访条件：§7.5 的 5 条任一成立（尤其 ack 超时率 > 1%、门锁改电池供电）。

---

## 8. 可视化编排（拖拽画布）

### 8.1 信息架构：三个入口，一份数据

| 入口 | 形态 | 面向 |
| --- | --- | --- |
| 设备详情 → 「联动」标签 | 表单（下拉选动作） | 快速给一台识别终端配 1–3 条联动 |
| 场景编排 → 画布 | 拖拽 + 连线 | 站点/楼层全局视角，看空间关系 |
| 规则列表 | 表格 + 筛选 + 启停 | 运维排查、批量管理 |

三者读写同一套 `automation_rules`；画布额外维护 `layouts`（节点位置）。

**仅打卡设备默认不出现**：画布和左侧设备库只列“参与联动的设备”（被规则引用过的终端 + 被控设备），打卡终端不显示；顶部提供“显示全部设备”开关。设备管理页仍然显示全部设备，不受影响。给打卡终端加第一条规则后，它才进入画布。

### 8.2 交互规格

| 操作 | 规格 |
| --- | --- |
| 拖入设备 | 左侧设备库 → 画布；拖动时显示幽灵图标；落到 8px 网格；同一设备在同一画布最多一个节点 |
| 移动节点 | Pointer Events + `setPointerCapture`；8px 吸附；`Alt` 临时关闭吸附；限制在画布边界内 |
| 平移/缩放 | 空格+拖拽 / 中键平移；滚轮以光标为中心缩放 25%–200%；`Ctrl+0` 复位 |
| 连线 | 从节点右侧输出端口拖到目标左侧输入端口；`pointerup` 后弹出“动作选择”；连线用三次贝塞尔 |
| 编辑规则 | 单击选中 → 右侧检查器；双击节点打开设备详情；Delete 删除节点（只移除放置，规则保留），删除连线 = 禁用对应规则（需确认） |
| 多选 | Shift+点击、空白拖拽框选；支持批量删除、对齐 |
| 撤销/重做 | 本地 50 步快照；`Ctrl+Z` / `Ctrl+Shift+Z` |
| 自动保存 | 800ms debounce；保存节点位置与视口；显式「发布」才生效 |
| 实时反馈 | SSE 事件让对应节点脉冲高亮 600ms，并显示今日运行次数 |
| 只读 | 无编辑权限、或视口 <1024px 时只读（移动端看布局） |
| 键盘 | Tab 遍历节点，方向键 1px（Shift 10px），Enter 打开检查器 |

### 8.3 线框图

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ 场景：A 栋 3 层   [平面图 ▾]           [测试] [保存] [发布]   v12 ● 已发布   │
├──────────┬───────────────────────────────────────────────────────────────────┤
│ 设备库   │                                                                   │
│ 识别终端 │   ┌────────────────┐   开锁 / 等确认   ┌────────────────┐         │
│ 门       │   │ 门禁终端-3F-1  │─────────────────▶│ 门锁-3F        │         │
│ 灯       │   │ face · 在线     │                  │ door · 在线     │         │
│ 音响     │   └────────────────┘                  └────────────────┘         │
│ 屏       │          ├── 灯亮 ───────────────────▶ 走廊灯-3F                │
│ 传感器   │          └── 播报 ───────────────────▶ 音响-3F-前台             │
│ 网关     │                                                                   │
├──────────┴───────────────────────────────────────────────────────────────────┤
│ 检查器：动作 [开锁]   等待 ack [2500ms]   冷却 [3000ms]   今日运行 37 · 失败 1│
└──────────────────────────────────────────────────────────────────────────────┘
```

拖一条线 = 一条单动作规则。开锁连线在检查器里固定显示“等 ack”，不可关闭；从同一终端再拖向灯/音响，会生成各自独立、可单独启停的规则。

### 8.4 数据与一致性：画布不做第二份真相

| 数据 | 存哪 | 说明 |
| --- | --- | --- |
| 节点位置/视口 | `layouts.doc`（JSON） | 纯展示态，自动保存 |
| 连线 | **不存**，由规则推导 | `rule.trigger.terminalDeviceId + rule.actions[].deviceId` |
| 规则/条件/动作 | `automation_rules` / `automation_rule_actions` | 唯一真相 |
| 发布快照 | `layout_versions` | 回滚用 |

**连线 = 单动作规则**（画布拖一条线生成一条 1 动作规则）：

- 好处：每条联动可独立启停、独立冷却、独立审计；与检查器一一对应。
- 一个触发对多个设备 → 多条规则、多条线；要“整组启停”时用规则列表批量操作。
- 复杂编排（多动作链、延迟、条件分支）用「高级规则」编辑器，画布只做可视化摘要。
- 删除节点 ≠ 删除规则：规则保留但标记“未放置”，画布显示待放置清单，避免误删配置。

边缘情况：
- 规则引用的设备不在任何画布 → 规则照常运行，只是画布上看不到。
- 没有规则的终端 → 仅打卡，默认不出现在画布；加第一条规则后才可被拖入/自动出现。
- 同一对设备有多条规则 → 连线合并显示 + 角标数字，点开列出。
- 设备删除 → 规则 `enabled=false`（不物理删除），关联动作标记 `device_missing`。

### 8.5 发布前校验

| 检查 | 级别 |
| --- | --- |
| 触发设备存在、`enabled`、`kind=terminal` | 错误 |
| 动作设备存在、`enabled`、能力匹配 | 错误 |
| `door.unlock` 的目标必须是 `kind=door`（P0 不走终端继电器） | 错误 |
| `door.unlock` / `door.hold` 只能绑定正向触发（`face.verified` / `access.verified` / `manual`） | 错误 |
| 动作设备与站点一致（跨站需显式授权） | 错误 |
| `door.unlock.durationMs ≤ 10000` | 错误 |
| `door.hold` 发布者是否为 superadmin | 错误 |
| 动作链 ≤ 8、`delay` 总和 ≤ 60s | 错误 |
| TTS 文本非空且 ≤ 200 | 错误 |
| webhook 域名白名单 | 错误 |
| 完全重复的规则（同触发+同动作） | 警告 |
| 引用设备未放置到画布 | 警告 |
| 规则引用了已离线 > 7 天的设备 | 警告 |

发布 = 新版本快照 + 审计事件（谁、改了什么、从什么版本到版本）；支持回滚到任一历史版本。

### 8.6 实现方案（不引入新依赖）

- 技术：DOM 节点（绝对定位）+ SVG 连线 + 外层 CSS `transform: translate() scale()`；不用 canvas。
- 状态：一个 `reactive` 文档对象 + 快照栈；`structuredClone` 做撤销。
- 拖拽：Pointer Events；拖动过程中只更新 CSS transform，`pointerup` 再落网格，避免高频重排。
- 连线：根据节点 `getBoundingClientRect()` 计算端口坐标（画布坐标系），贝塞尔控制点按水平距离。
- 性能：≤200 节点完全够用；>500 节点再考虑 canvas/Konva 或虚拟化。
- 无障碍：节点是 `button` 语义，端口有 `aria-label`；拖拽不是唯一操作路径（也可在检查器里下拉选目标）。
- i18n：文案进 `shared/i18n.ts`，与现有后台一致。
- 测试：Playwright 覆盖拖入、吸附、连线、撤销、发布校验（仓库已有 `.playwright-cli` 使用痕迹）。

### 8.7 实时反馈

- 画布订阅 SSE；每个节点显示“今日运行/失败”角标。
- 运行时可临时高亮“哪个触发 → 哪条线 → 哪个动作”，方便演示和排障。
- 失败连线变红并浮出错误气泡（过期/离线/能力不支持）。

---

## 9. 数据模型

> 两份 schema（SQLite/PG）必须同步新增；这里给 SQLite 写法，PG 用 `serial/jsonb` 对应改写。

### 9.1 设备扩展

```ts
// server/db/schema.sqlite.ts
export const sites = sqliteTable('sites', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  key: text('key').notNull().unique(),            // 站点稳定标识，用于 MQTT 主题
  name: text('name').notNull(),
  timezone: text('timezone').notNull().default('Asia/Shanghai'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
})

// devices 增列（老数据默认值）
// siteId / kind / transport / parentId / capabilities
kind: text('kind').notNull().default('terminal'),
transport: text('transport').notNull().default('http'),
siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
parentId: integer('parent_id'),                    // 网关归属，自引用
capabilities: text('capabilities', { mode: 'json' }).$type<string[]>(),
```

注意：SQLite 自引用外键在 drizzle 里需在表定义回调中 `references(() => devices.id)`；PG 同样处理。

### 9.2 联动核心表

```ts
export const automationRules = sqliteTable('automation_rules', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  siteId: integer('site_id').references(() => sites.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  priority: integer('priority').notNull().default(100),
  trigger: text('trigger', { mode: 'json' }).$type<AutomationTrigger>().notNull(),
  conditions: text('conditions', { mode: 'json' }).$type<AutomationCondition[]>().notNull().default([]),
  cooldownMs: integer('cooldown_ms').notNull().default(0),
  maxRunsPerDay: integer('max_runs_per_day'),
  stopOnError: integer('stop_on_error', { mode: 'boolean' }).notNull().default(false),
  version: integer('version').notNull().default(1),
  createdBy: integer('created_by').references(() => users.id, { onDelete: 'set null' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (t) => [
  index('automation_rules_site_idx').on(t.siteId, t.enabled),
])

export const automationRuleActions = sqliteTable('automation_rule_actions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ruleId: integer('rule_id').notNull().references(() => automationRules.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  deviceId: integer('device_id').references(() => devices.id, { onDelete: 'set null' }),
  type: text('type').notNull(),                    // door.unlock / lamp.set / speaker.tts ...
  params: text('params', { mode: 'json' }).$type<Record<string, unknown>>(),
  delayMs: integer('delay_ms').notNull().default(0),
  timeoutMs: integer('timeout_ms').notNull().default(2000),
  retries: integer('retries').notNull().default(1),
}, (t) => [
  index('automation_rule_actions_rule_idx').on(t.ruleId, t.seq),
  index('automation_rule_actions_device_idx').on(t.deviceId),
])
```

### 9.3 运行与指令

```ts
export const automationRuns = sqliteTable('automation_runs', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  ruleId: integer('rule_id').references(() => automationRules.id, { onDelete: 'set null' }),
  ruleVersion: integer('rule_version'),
  ruleSnapshot: text('rule_snapshot', { mode: 'json' }).$type<unknown>(),  // 改规则后仍可解释历史
  dedupeKey: text('dedupe_key').notNull().unique(),
  triggerType: text('trigger_type').notNull(),
  triggerRef: text('trigger_ref'),                 // challengeId / checkinEventId / slot
  sourceDeviceId: integer('source_device_id').references(() => devices.id, { onDelete: 'set null' }),
  personId: integer('person_id').references(() => persons.id, { onDelete: 'set null' }),
  status: text('status').notNull().default('queued'), // queued|running|succeeded|partial|failed|skipped|expired
  reason: text('reason'),
  traceId: text('trace_id'),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>(),
  startedAt: integer('started_at', { mode: 'timestamp' }),
  finishedAt: integer('finished_at', { mode: 'timestamp' }),
  latencyMs: integer('latency_ms'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (t) => [
  index('automation_runs_created_idx').on(t.createdAt),
  index('automation_runs_rule_idx').on(t.ruleId, t.createdAt),
  index('automation_runs_device_idx').on(t.sourceDeviceId, t.createdAt),
])

export const automationRunActions = sqliteTable('automation_run_actions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  runId: integer('run_id').notNull().references(() => automationRuns.id, { onDelete: 'cascade' }),
  seq: integer('seq').notNull(),
  deviceId: integer('device_id').references(() => devices.id, { onDelete: 'set null' }),
  actionId: text('action_id').notNull().unique(),
  type: text('type').notNull(),
  params: text('params', { mode: 'json' }).$type<Record<string, unknown>>(),
  status: text('status').notNull().default('pending'), // pending|sent|acked|failed|expired|skipped|timed_out
  attempts: integer('attempts').notNull().default(0),
  error: text('error'),
  dispatchedAt: integer('dispatched_at', { mode: 'timestamp' }),
  ackedAt: integer('acked_at', { mode: 'timestamp' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }),
}, (t) => [index('automation_run_actions_run_idx').on(t.runId, t.seq)])

// 通道层账本：一次业务动作可能对应多次投递/合并
export const deviceCommands = sqliteTable('device_commands', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  actionId: text('action_id').notNull().unique(),
  deviceId: integer('device_id').notNull().references(() => devices.id, { onDelete: 'cascade' }),
  payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
  status: text('status').notNull().default('queued'), // queued|sent|acked|failed|expired|superseded|timed_out
  attempts: integer('attempts').notNull().default(0),
  nextAttemptAt: integer('next_attempt_at', { mode: 'timestamp' }),
  expiresAt: integer('expires_at', { mode: 'timestamp' }).notNull(),
  ackedAt: integer('acked_at', { mode: 'timestamp' }),
  error: text('error'),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (t) => [
  index('device_commands_device_status_idx').on(t.deviceId, t.status),
  index('device_commands_expires_idx').on(t.expiresAt),
])
```

### 9.4 画布

```ts
export const layouts = sqliteTable('layouts', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  siteId: integer('site_id').notNull().references(() => sites.id, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  width: integer('width').notNull().default(1920),
  height: integer('height').notNull().default(1080),
  backgroundUrl: text('background_url'),
  doc: text('doc', { mode: 'json' }).$type<LayoutDoc>().notNull(),
  version: integer('version').notNull().default(1),
  status: text('status').notNull().default('draft'), // draft|published
  publishedAt: integer('published_at', { mode: 'timestamp' }),
  updatedBy: integer('updated_by').references(() => users.id, { onDelete: 'set null' }),
  createdAt: integer('created_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer('updated_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex('layouts_site_name_unique').on(t.siteId, t.name)])

// 发布快照，用于回滚
export const layoutVersions = sqliteTable('layout_versions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  layoutId: integer('layout_id').notNull().references(() => layouts.id, { onDelete: 'cascade' }),
  version: integer('version').notNull(),
  doc: text('doc', { mode: 'json' }).$type<LayoutDoc>().notNull(),
  publishedBy: integer('published_by').references(() => users.id, { onDelete: 'set null' }),
  publishedAt: integer('published_at', { mode: 'timestamp' }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex('layout_versions_unique').on(t.layoutId, t.version)])
```

`LayoutDoc`：

```ts
interface LayoutDoc {
  nodes: Array<{
    id: string; deviceId?: number; kind: string
    x: number; y: number; w: number; h: number
    rotation?: number; z?: number; label?: string; icon?: string
  }>
  viewport: { x: number; y: number; zoom: number }
  grid: number
}
```

### 9.5 索引与迁移

- 迁移：`pnpm db:generate:sqlite` + `pnpm db:generate:pg`，两份 migration 都要提交。
- 回填：`INSERT INTO sites` 一条默认站点；`devices.siteId` 置默认站点（或保持 NULL）。
- 兼容：`kind/transport` 有默认值，老查询不受影响；`capabilities` 为 NULL 视为 `[]`（保存规则时拒绝）。
- 保留期：`automation_runs` 默认 90 天，`device_commands` 7 天，靠定时清理（与 `logs` 清理策略一致）。

---

## 10. API

### 10.1 管理端

| 方法/路径 | 说明 |
| --- | --- |
| `GET/POST /api/admin/sites` | 站点（P0 可只读） |
| `GET /api/admin/automation/rules?siteId=&deviceId=&q=&enabled=` | 列表；`deviceId` 同时匹配触发和动作 |
| `POST /api/admin/automation/rules` | 新建（校验能力/时长/权限） |
| `GET/PATCH/DELETE /api/admin/automation/rules/[id]` | 详情/更新/软删 |
| `POST /api/admin/automation/rules/[id]/toggle` | 启停 |
| `POST /api/admin/automation/rules/[id]/test` | 试运行：传入样例事件，返回“命中/不命中 + 将执行的动作”，**不投递** |
| `GET /api/admin/automation/runs?ruleId=&deviceId=&status=&from=&to=` | 运行记录 |
| `GET /api/admin/automation/runs/[id]` | 含每个动作的投递/ack/错误 |
| `GET /api/admin/automation/stream` | SSE 实时流 |
| `GET/POST /api/admin/layouts?siteId=` | 画布列表/新建 |
| `GET/PUT /api/admin/layouts/[id]` | 读取/保存（`If-Match: version` 乐观锁） |
| `POST /api/admin/layouts/[id]/publish` | 校验 + 发布 + 快照 |
| `POST /api/admin/layouts/[id]/rollback` | 回滚到指定版本 |
| `POST /api/admin/devices/[id]/actions` | 手动控制：`{type:"door.unlock", params:{durationMs:3000}, reason}`；`admin` 可用，不经过人脸/规则，但必须填原因、二次确认、同步等 ack、进审计；P0 无审批流 |

约定：

- 全部走 `requireAdmin`；`door.hold` 额外要求 `superadmin`。
- 后台手动开锁：`admin` 可用，必须带 `reason`、前端二次确认、后端审计 + 限流；P0 不做审批流。
- 写接口统一返回 409 表示乐观锁冲突，前端提示“画布已被他人修改”。

### 10.2 设备端

| 方法/路径 | 说明 |
| --- | --- |
| `WS /api/device/ws` | 首帧 `hello` 鉴权，见 §7.3 |
| `POST /api/device/state` | HTTP-only 设备上报状态（门磁/锁舌），复用签名与限流（P2） |
| `POST /api/device/face/verify-result` | **响应新增 `unlock`**（§6.7.1）；未命中开锁规则时不返回该字段 |
| `POST /api/device/face/identify-result` | 1:N 命中开锁时同样返回 `unlock`，字段与 verify-result 一致 |
| `POST /api/device/events` | 刷卡/PIN 打卡命中开锁时返回 `unlock`（§6.7.1）；仅打卡设备不返回 |
| `GET /api/device/unlock-status?actionId=&waitMs=` | 长轮询等开锁结果（§6.7.4）；`waitMs` 0–5000，默认 0 |

仅打卡终端不会调用 `unlock-status`：它拿到 `verified` 直接显示通行结果即可。

响应时间预算：`verify-result` 命中开锁时最多阻塞 `ackTimeoutMs`（默认 2.5s）；`unlock-status` 长轮询最多 5s；灯/音响不影响响应时间。终端单次 HTTP 超时建议 ≥ 6s，避免把服务端的 `pending` 误判成网络失败。

设备端 `GET /api/device/unlock-status` 仍然走同一套 HMAC：待签名串的 `PATH_WITH_QUERY` 必须包含 `?actionId=...`，时间窗和 nonce 规则不变。

---

## 11. 安全与隐私

| 风险 | 控制 |
| --- | --- |
| 规则把门配成常开 | `door.unlock` 只能脉冲且 ≤10s；`door.hold` 需 superadmin、自动到期、单独审计 |
| 云端/门锁网络故障导致开不了门 | 现场用**物理手动开锁**（已确认）；后台手动开锁也依赖云，不能算兜底；页面提示“门锁离线”；写进现场操作规程 |
| 后台手动开锁被滥用 | `requireAdmin` + 必填 `reason` + 二次确认 + 审计 + 限流；`door.hold` 仅 superadmin |
| ack 丢失但门其实开了 | 先 `pending`，到点无确认转 `unknown`；有门磁就以门磁为准；绝不显示“失败”诱发用户强行拉门 |
| 门锁 LTE 掉线/信号差 | 已知断连立即 `unavailable`；静默掉线靠心跳（LTE 最多 ~2 分钟），开锁请求用 2.5s 超时兜底；后台告警并提示本地兜底 |
| 终端 HTTP 超时重试导致二次开门 | 服务端 `(personId, doorId)` 5s 短路 + 门锁 `actionId` 30s 去重 + 冷却 |
| 指令过期后仍被执行 | 设备侧校验 `expiresAt`，过期 nack；断网重启不补执行 |
| 门锁固件挂死导致常开 | 脉冲必须由硬件看门狗兜底；`durationMs` 固件上限 10s |
| 消息通道被攻破伪造开锁 | 开锁指令强制 HMAC 签名（复用设备密钥）+ 设备只收自己主题/连接；MQTT 阶段保留签名，不能只靠 broker ACL |
| 规则越权控制别站点设备 | 规则/动作必须同 `siteId` |
| 语音播报泄露行踪/隐私 | TTS 默认不播姓名，只播“欢迎”；播姓名是站点级开关，需告知 |
| 运行记录含人脸/图像 | 不存图像/特征；只存 `personId`、`challengeId`、决策与原因 |
| 管理员误操作 | 发布前校验 + 版本快照 + 回滚 + 审计；删除规则是软删 |
| 识别风暴触发动作风暴 | 冷却 + 每日上限 + 每设备串行 + 现有识别限流 |
| webhook SSRF | 域名白名单、禁止内网地址、3s 超时、不跟随重定向 |

审计事件：规则创建/修改/发布/回滚/启停、手动动作、`door.hold`、执行失败、配置校验拒绝。写入现有 `deviceActivities` 之外的独立 `automationAudit`（或复用 `faceAuditEvents` 模式）。

---

## 12. 可观测性

| 指标 | 说明 |
| --- | --- |
| `automation_runs_total{status}` | 命中/跳过/成功/失败 |
| `automation_action_duration_ms` | 按类型分 p50/p95（灯/音响/门） |
| `automation_ack_failure_total` | 通道健康度 |
| `unlock_result_total{status}` | 开锁结果分布（unlocked/pending/unknown/failed/unavailable） |
| `unlock_ack_latency_ms` | 门锁 ack 端到端延迟，按 WiFi/LTE 分 |
| `unlock_timeout_total` | ack 超时；突增说明门锁网络/固件异常 |
| `device_channel_connected` | WS/MQTT 在线设备数 |
| `device_commands_expired_total` | 过期丢弃（突增=设备长期离线或通道故障） |
| `automation_queue_depth` | 积压 |
| `automation_dedup_hit_total` | 重复投递比例 |

- 所有日志带 `traceId`，从人脸 challenge 一路串到 ack。
- 后台「运行记录」页支持按规则/设备/状态筛选，失败可一键重试（仅状态类动作）。
- 告警：连续 3 次 `channel_unavailable`、过期率 > 5%、某规则日失败 > 20 次、`unlock_timeout_total` 5 分钟 > 3 次、门锁离线 > 2 分钟。

---

## 13. 测试与验收

| 层 | 用例 |
| --- | --- |
| 单元 | 匹配器（每种触发/条件）、冷却、每日上限、去重键、TTL、desired state 合并、动作链长度校验、最近开锁短路 |
| 集成 | 假设备 WS 客户端：鉴权失败、同步 ack、ack 超时、迟到 ack、重复 actionId、门锁离线、同门锁串行、重连不补发开锁 |
| 长轮询 | `waitMs>0` 时 ack 到达立即返回；超时返回 `pending`/`unknown`；`waitMs=0` 立即返回；别的设备查不到 |
| 仅打卡 | 无规则终端 `verify-result` 不含 `unlock`；不要求创建 door；画布默认不显示 |
| E2E（HTTP） | `verify-result` → 命中规则 → WS 收到 command → 门锁 ack → 响应 `unlocked`；ack 超时 → `pending` → 长轮询 → `unlocked` |
| E2E（状态） | 门锁返回 nack → `failed`；门锁不在线 → `unavailable`；ack 永久丢失 → `pending` 后转 `unknown`；未配规则 → 响应无 `unlock` 字段 |
| E2E（安全） | 重复回执只产生一条 run；5s 内同人同门不二次开锁；门锁重复 command 只补 ack；`durationMs=999999` 被 400；过期 command 被 nack |
| 画布 | Playwright：拖入、吸附、连线生成规则、撤销、发布校验失败提示、乐观锁冲突 |
| 性能 | 200 台终端、1000 事件/分钟：规则匹配 p95 < 5ms；开锁 ack p95 WiFi < 800ms、LTE < 2s |
| 回归 | 老终端不认 `unlock` 字段时回执仍 200；双数据库方言都能跑迁移与用例 |

验收标准（P0）：

- 3 台终端 + 3 把门锁 + 3 盏灯 + 2 个音响，能配置“识别通过 → 开锁 + 灯亮 + 播报”。
- 没配联动的终端行为与现在完全一致：仅打卡、无 `unlock` 字段、画布不显示。
- 门锁正常：终端看到 `unlocked`，p95 WiFi < 800ms。
- 门锁已知断连：终端立即看到“门锁离线”，不空等 2.5s；静默掉线以 2.5s 超时兜底，返回 `pending`。
- 门锁不回 ack：终端显示“正在开门…”，长轮询在 ack 到达时立即返回，最长 5s；超时转 `unknown`，**任何情况下不会把 pending 显示成成功或失败**。
- 后台手动开锁：必须填原因、等 ack、进审计；不能绕过 `door.unlock` 的时长上限。
- 任意规则配置都无法产生 >10s 的开锁；尝试保存会被拒绝。
- 每一次联动都能在运行记录里看到触发→开锁→ack（或超时）的完整链路。

---

## 14. 实施路线

| 阶段 | 内容 | 粗略工期 |
| --- | --- | --- |
| **P0 规则闭环** | 设备扩展、规则/运行表、匹配器、引擎、WS 同步 ack、门锁确认协议 + 长轮询 + 终端显示、灯/音响异步、运行记录、设备详情「联动」面板、仅打卡默认行为 | 5–7 天 |
| **P1 画布** | 场景 CRUD、拖拽/连线/检查器、发布校验、SSE 实时、手动控制、Playwright 用例 | 4–5 天 |
| **P2 生产化** | MQTT 通道 + broker、定时/webhook 触发、门磁状态、审批流、多实例队列 | 1–2 周 |
| **P3 边缘（可选）** | 网关场景包、离线执行、LAN 设备、OTA | 长期，不在当前范围 |

工期为单人估算，不含硬件/第三方对接和现场联调。

建议先做 P0，把“识别通过 → 门锁确认 → 终端显示 + 灯亮/播报”跑通；画布和 MQTT 都在这之后，互不阻塞。门锁固件的 `actionId` 去重、`expiresAt`、脉冲看门狗要和 P0 一起联调，否则“等 ack”没有意义。终端侧只加“长轮询等结果”，不引入 SSE。

---

## 15. 风险与后续可选

### 15.1 风险

| 风险 | 缓解 |
| --- | --- |
| 云端/门锁网络是开锁的单点 | **物理手动开锁**是兜底（已确认）；后台手动开锁依赖云；页面显示门锁离线；监控 + 现场操作规程 |
| LTE 弱信号导致 ack 超时 | `pending` + 长轮询 + 门磁收尾；选点实测 RTT；必要时把 `ackTimeoutMs` 调到 4s，但不无限等 |
| 门锁固件没实现幂等/过期/看门狗 | 写进固件验收门槛；联调阶段用重复命令、过期命令、断网重启逐项验证 |
| 终端把 pending 显示成失败 | 明确状态机与文案；UI 测试覆盖；语音与屏幕解耦 |
| 长轮询占用连接/被滥用 | `waitMs` 上限 5s；每设备同时在途 1 个；查询计入限流；不刷新在线会话 |
| WS 在多实例/代理下不稳 | 用 §7.5 的阈值及时迁 MQTT；通道接口已隔离 |
| 画布交互复杂度被低估 | P0 先做表单联动，验证真实需求后再投入画布 |
| 规则爆炸难排查 | 规则数上限、命名规范、运行记录检索、试运行工具 |
| 隐私合规（语音播报） | 默认匿名播报，姓名播报需单独开关与告知 |

### 15.2 后续可选（不阻塞 P0）

以下都按“最方便”的默认值处理，先不做，后续需要再加：

| 项 | P0 默认 | 以后加什么 |
| --- | --- | --- |
| 门磁/锁舌 | 不要求；ack 即结果，超时转 `unknown` | 有硬件后上报 `state`，作为“门确实开了”的最终确认 |
| 画布背景 | 平面图/示意图，单张 | 实景照片、多楼层、CAD 导入 |
| 联动触发 | `face.verified` / `access.verified` / `manual` | 识别失败告警、陌生人抓拍、门长时间未关 |
| 审批流 | 无；`admin` 可配置和发布，`door.hold` 仅 superadmin | “配置人/发布人”分离、双人复核 |
| 门锁供电 | 假设市电/常在线，LTE 60s 心跳 | 电池供电时评估 MQTT 长 keepalive 或唤醒流程 |
| 终端 UI | 文字 + 图标；语音只播“验证通过/请重试” | 自定义主题、语音播报解锁结果 |

如果上面某一项其实不是默认，告诉我再改；否则 P0 不再等确认。

---

## 16. 与现有文档的衔接

- 设备接入：`docs/device-integration.md` 的签名、心跳、幂等约定对 WS 握手和开锁确认同样适用；新增字段向后兼容，老固件不需要改。
- 人脸：联动只消费 `verified/decision`，不接触图像；不改变 `face-service` 的信任边界。
- 门禁最后一公里：`docs/face-platform-design.md` §5.6 的“人脸服务不直接驱动锁”仍然成立——人脸服务只输出结果，由控制面的联动把开锁指令发给门锁并等待 ack；门锁的本地安全（看门狗、机械钥匙、消防旁路）仍由硬件负责。

---

## 17. P0/P1 实现状态（2026-12-10）

### 17.1 已落地

| 模块 | 落点 |
| --- | --- |
| 数据层 | `sites`、`devices.kind/transport/siteId/parentId/capabilities`、`automation_rules`、`automation_rule_actions`、`automation_runs`、`automation_run_actions`、`device_commands`；SQLite/PG 双迁移 `0013_*` |
| 共享类型 | `shared/automation.ts`（触发/条件/动作/规则/UnlockResult/状态） |
| 匹配与能力 | `server/utils/automation/matcher.ts`、`capabilities.ts`（正向触发、kind 白名单、door 时长） |
| 执行引擎 | `server/utils/automation/engine.ts`（短事务、冷却/日上限、dedupe、门锁同步 ack、灯/音响异步、最近开锁短路、手动动作、unlock-status 读取、过期/重启恢复） |
| WS 下行 | `server/routes/api/device/ws.ts` + `ws-hub.ts`（hello HMAC、request/ack、同连接 ack 归属、门锁串行、ping/pong、presence） |
| 人脸/打卡触发 | `verify-result`、`identify-result` 合并 `unlock`；`events.post` 的 `access.verified` 触发（仅新插入事件） |
| 设备侧查询 | `GET /api/device/unlock-status`（GET HMAC、`waitMs` 长轮询、归属校验、`no-store`） |
| 管理端 | 规则 CRUD/软删/toggle/试运行、runs 列表/详情 API、`/admin/automation/rules` 与 `/admin/automation/runs` 页面、`POST /api/admin/devices/[id]/actions` 手动动作、设备 kind/transport/capabilities 创建与编辑 |
| 文档 | 本文 + `docs/device-integration.md` §17.2 设备侧契约 |
| 画布数据层 | `layouts`、`layout_versions`、`shared/layout.ts`；SQLite/PG 双迁移 `0014_layouts.sql` |
| 画布 API | `server/api/admin/layouts/**`（列表/新建/详情/保存/发布/历史/回滚）、`server/utils/layout.ts`（doc 与设备校验） |
| 画布 UI | `app/pages/admin/automation/scenes.vue` + `app/component/automation/*`（设备库、拖拽/吸附、缩放平移、端口连线生成规则、检查器、自动保存、撤销重做、发布/回滚、多选/框选/批量拖动、方向键微移、双击设备详情、只读模式） |
| 实时流 | `server/utils/automation/events.ts` + `server/api/admin/automation/stream.get.ts`（SSE run.updated）；画布订阅并在节点/连线脉冲高亮，失败红色 |
| 测试 | `tests/unit/automation-*.test.ts`、`tests/unit/layout-doc.test.ts`、`tests/unit/canvas-geometry.test.ts`（215 个单元用例全量通过）；`tests/e2e/automation.test.ts`（WS ack→unlocked、仅打卡无 unlock、ack 超时→pending→长轮询迟到 ack→unlocked、unlock-status 401）；`pnpm build` 通过；画布做过 playwright-cli 浏览器冒烟（建场景/拖节点/连线建规则/保存/发布/多选/方向键/双击详情/SSE 脉冲） |

### 17.2 已知边界 / 后续

1. **画布交互边界**：拖拽/连线/检查器/自动保存/发布、多选/框选/批量拖动、方向键微移、双击设备详情、SSE 脉冲均已实现；纯平移/缩放不触发保存以免把已发布场景打回草稿。Playwright 自动化未入仓，浏览器冒烟是手动通过 playwright-cli 完成的。
2. **MQTT**：P2；当前只有 WS。
3. **灯/音响重试**：设计 §6.4 的“1 次重试”未实现，当前单次投递；门锁按设计超时返回 pending、不补发新动作。
4. **独立联动审计表**：未建；规则变更走结构化日志，手动动作写 `deviceActivities`。
5. **PG 迁移**：已生成并通过 snapshot 对等检查，但本环境无 PG 实例，未实际执行。
6. **多实例**：waiter/presence/WS 连接均在单进程；多实例前需共享 pub/sub（与 MQTT 一起做）。
7. **规则 PATCH 的动作链替换**：两条语句未包事务（校验前置，失败概率低）；后续可包事务。
8. **门磁/锁舌**：设备上报 `state` 是可选能力；有硬件再接“门确实开了”的最终确认。
