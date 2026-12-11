# terminal-sim：门禁终端模拟器

用于 3 个门试点时，在没有真实门禁一体机的情况下跑通「终端 → 控制面 → face-service」协议。

它**只模拟设备协议**，不做人脸分析：

```text
浏览器采集 RGB JPEG（可连拍 N 帧；L2 下可同时采集 1 张 IR JPEG）
  → 本机 Node（设备 token + HMAC）
  → 控制面 /api/device/face/*-challenge / *-ticket
  → face-service /v1/verify | /v1/identify | /v1/enroll（RGB 直传/多帧数组，IR 可选/必传）
  → 回执交回控制面 /api/device/face/*-result
  → 页面显示通过/拒绝
```

- 设备 token / HMAC secret 只在 Node 进程 env，**绝不下发浏览器**；
- 浏览器只调用同源 `/api/*`，不直接访问控制面/人脸服务；
- 图像只在内存转发，不写日志、不落盘；RGB 与 IR 一样处理；
- 不显示分数，不本地判定，不修改 receipt；
- 零 npm 依赖：`node:http` / `node:crypto` / `fetch` / `fs`；
- Node 25（原生 ESM）。
- L2 的 IR 支持 `off / optional / required` 三档；L1 下 IR 配置被忽略，
  页面不显示 IR、服务端不读取也不转发 `irImage`。
- 多帧 burst 支持 `off / optional / required` 三档：默认 `off` 强制单帧并发送
  `image`（兼容旧终端）；`optional/required` 按间隔抓 N 帧并发送 `images` 数组。
  L2 下 `irImage` 始终只有 1 张（第一帧），不随 RGB 连拍重复采集。

---

## 1. 文件

```text
terminal-sim/
├── server.mjs          # 静态页 + 同源 API + 设备 HMAC + 票据/回执编排
├── public/
│   ├── index.html      # 门禁终端画面
│   ├── app.js          # 摄像头/屏幕捕获、连拍、按钮、结果面板
│   └── style.css       # 1280x800 / 手机横屏适配
└── README.md
```

---

## 2. 启动

```bash
cd terminal-sim

SIM_PORT=3210 \
SIM_LABEL='室内门' \
CONTROL_PLANE_URL='http://127.0.0.1:3001' \
DEVICE_TOKEN='evt_xxxxxxxx' \
DEVICE_HMAC_SECRET='evt_hmac_xxxxxxxx' \
PERSON_UID='E1001' \
SIM_MODE='verify' \
SIM_SECURITY_LEVEL='L1' \
SIM_IR_MODE='off' \
SIM_FRAME_MODE='off' \
node server.mjs
```

L2 室外门把最后两项改成 `SIM_SECURITY_LEVEL=L2`、`SIM_IR_MODE=optional`（过渡期）
或 `required`（必须 IR）。L1 下 `SIM_IR_MODE` 会被忽略，启动日志会打一条 warning。

打开：

```text
http://127.0.0.1:3210
```

只绑定 `127.0.0.1`。需要远程访问时用 SSH 隧道，不要把端口暴露到公网。

### 局域网访问

`http://127.0.0.1:3210` 只在**运行 server.mjs 的那台机器**上有效；从别的电脑/手机访问时，`127.0.0.1` 指向访问者自己，而且服务只监听 loopback，所以一定连不上。

直接改成 `http://<局域网IP>:3210` 也不行，原因有两个：

1. 服务目前固定监听 `127.0.0.1`，没有监听 `0.0.0.0`；
2. 浏览器只在**安全上下文**（HTTPS 或 localhost）下开放 `getUserMedia` / `getDisplayMedia`。用 `http://192.168.x.x:3210` 打开，页面能显示，但摄像头/屏幕捕获会被浏览器禁用。

推荐两种做法：

**A. SSH 隧道（最简单，摄像头可用）**

在访问者电脑上：

```bash
ssh -L 3210:127.0.0.1:3210 user@运行server的机器
```

然后访问：

```text
http://127.0.0.1:3210
```

浏览器认为这是 localhost，摄像头权限正常；server.mjs 仍在远端本机跑，控制面/face-service 也可以只监听 loopback。

**B. HTTPS 反向代理（多台设备/平板访问）**

用 Caddy/Nginx 把 `https://face-sim.example.com` 反代到 `127.0.0.1:3210`，并把内部 CA 证书装到访问设备上。页面通过 HTTPS 打开，摄像头/屏幕捕获才可用。反向代理只暴露 3210，不要把 3001/3195/3298 暴露到局域网。

`DEVICE_TOKEN` / `DEVICE_HMAC_SECRET` 从控制面「设备」页创建/重置凭据时获取，
只显示一次；只写进设备 env 或安全存储。

---

## 3. 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `SIM_PORT` | `3210` | 本地 HTTP 端口，固定监听 `127.0.0.1` |
| `SIM_LABEL` | `门禁终端` | 页面显示的门名称 |
| `CONTROL_PLANE_URL` | `http://127.0.0.1:3001` | Nuxt 控制面根地址，不带 `/api` |
| `DEVICE_TOKEN` | 必填 | 设备令牌 `evt_...`；只在 Node env |
| `DEVICE_HMAC_SECRET` | 必填 | 设备 HMAC 密钥；只在 Node env |
| `PERSON_UID` | `E1001` | 1:1 使用的人员 uid；登记页也可临时覆盖 |
| `SIM_MODE` | `verify` | `verify` / `identify` / `both`，同时控制页面按钮和 API 守卫 |
| `SIM_SECURITY_LEVEL` | `L1` | `L1` / `L2`；页面显示安全等级，并决定是否采 IR |
| `SIM_IR_MODE` | `off` | `off` / `optional` / `required`；L1 下强制按 `off` 处理 |
| `SIM_BURST_FRAMES` | `6` | 每次操作的 RGB 连拍帧数，`1..12`；`SIM_FRAME_MODE=off` 时强制 1 帧 |
| `SIM_BURST_INTERVAL_MS` | `120` | 连拍帧间隔，`0..1000` 毫秒；单帧时不生效 |
| `SIM_FRAME_MODE` | `off` | `off` / `optional` / `required`；`off` 发 `image` 单帧，其余发 `images` 数组 |
| `SIM_FACE_SERVICE_URL` | 空 | 可选。覆盖控制面票据响应里的 `faceServiceUrl`；空则用响应值 |
| `SIM_AUTO_CAPTURE_SEC` | `0` | 大于 0 时，采集源打开后每 N 秒自动执行一次（1:1 或 1:N，按 `SIM_MODE`） |
| `SIM_DIRECTION` | `in` | 验证/识别通过后自动写打卡记录的方向：`in` / `out` |

`/api/config` 只返回 label/mode/personUid/controlPlane/faceService/autoCaptureSec/direction/
securityLevel/irMode/irRequired/burstFrames/burstIntervalMs/frameMode，不会返回 token、secret
或任何票据。`burstFrames` 是**有效值**：`frameMode=off` 时固定为 1。

### 3.1 L2 与 IR 模式

| `SIM_SECURITY_LEVEL` | `SIM_IR_MODE` | 页面行为 | 服务端行为 |
| --- | --- | --- | --- |
| `L1` | 任意值 | 不显示 IR 区域 | 忽略 `SIM_IR_MODE`，不读、不转发 `irImage` |
| `L2` | `off` | 不显示 IR 区域 | 不要求 `irImage`；`irMode` 在 `/api/config` 里是 `off` |
| `L2` | `optional` | 显示 IR 下拉/预览/“打开 IR”；不打开也允许打卡/识别/登记，结果标记“未使用（optional）” | 有 `irImage` 就原样转发；没有也放行 |
| `L2` | `required` | IR 未打开时禁用打卡/识别/登记并提示原因；打开后才允许 | 缺 `irImage` 直接 400 `sim_ir_required`，不换票 |

**注意**：face-service 判断 L2/IR 的依据是**票据里的 `level/irMode`**（来自控制面设备
`meta`），不是 terminal-sim 的 env。`SIM_SECURITY_LEVEL/SIM_IR_MODE` 只用于本地采集策略
和 UI 提示；两边不一致时，最终结果以票据与 face-service 校验为准。联调 L2 时请把设备
`meta.securityLevel/meta.irMode` 与这里配成一致，否则会出现“页面允许但 face-service
拒绝”或反之。L2 的 1:N 由控制面关闭（设计上 L2 只做 1:1），终端即使能点 1:N 也会收到
控制面 403。L2 登记仍走“登记码 + 人脸”（终端不模拟实体读卡）；卡/PIN 因子由控制面
登记码/设备策略保证，IR `required` 时登记也必须带 `irImage`。

**通过后自动写打卡记录**：1:1 或 1:N 返回 `verified=true` 后，模拟器会再以设备身份调用
`POST /api/device/events`，写入 `personUid / occurredAt / clientEventId（用 challengeId） /
direction / meta={method:"face",mode,decision,securityLevel,irMode,irUsed}`。这样后台
「打卡记录」能看到这次通行，也能区分 L2 optional 下“未使用 IR”。如果这一步失败，
页面仍显示“通过”，但会标出“打卡记录写入失败：<code>”；应按 code 排查，不能把
“通过但没记录”当成完整通行。

### 3.2 多帧 burst / 共识

| `SIM_FRAME_MODE` | 页面采集 | 发给 `/api/*` 的 body | 说明 |
| --- | --- | --- | --- |
| `off`（默认） | 强制 1 帧 | `{image}`（+ 可选 `irImage`） | 兼容旧终端/旧控制面；`SIM_BURST_FRAMES` 被忽略 |
| `optional` | `SIM_BURST_FRAMES` 帧，间隔 `SIM_BURST_INTERVAL_MS` | `{images:[...]}`（+ 可选 `irImage`） | 服务端按 optional 策略只要求多帧时 consensus |
| `required` | 同上 | 同上 | 必须达到票据要求的帧数/一致帧/consensus |

- `SIM_BURST_FRAMES` 允许 `1..12`，`SIM_BURST_INTERVAL_MS` 允许 `0..1000`；越界启动失败。
- `required` 时如果 `SIM_BURST_FRAMES` 小于控制面 `meta.frameMode=required` 的最小帧数，
   terminal-sim 会照常上传较少帧，最终由控制面/face-service 拒绝（`frame_consensus_required`）；
  联调时把两头阈值对齐。
- 连拍期间按钮禁用，结果面板显示 `采集中 3/6`；中途停止采集源会中断并报错。
- L2 IR 只抓第一帧的一张 IR，作为整次请求的 `irImage`；不会每帧都抓 IR。

---

## 4. 三个门的配置示例

三个门使用**不同的设备凭据**，分别在控制面「设备」里创建；不要复用同一套 token/secret。
人员 `PERSON_UID` 按现场人员库填写。

### 4.1 室内大厅门（1:N + 1:1 兜底）

设备 `meta.faceMode` 建议 `both`，控制面 `FACE_IDENTIFY_ENABLED=true`，
`FACE_IDENTIFY_GROUPS` 放行该门分组。

```bash
SIM_PORT=3210 \
SIM_LABEL='室内大厅门' \
CONTROL_PLANE_URL='http://127.0.0.1:3001' \
DEVICE_TOKEN='evt_indoor_xxx' \
DEVICE_HMAC_SECRET='evt_hmac_indoor_xxx' \
PERSON_UID='E1001' \
SIM_MODE='both' \
SIM_AUTO_CAPTURE_SEC=0 \
SIM_FRAME_MODE='optional' \
SIM_BURST_FRAMES=6 \
SIM_BURST_INTERVAL_MS=120 \
node server.mjs
```

### 4.2 室外门（L2 1:1 + 卡/PIN，IR 可选）

设备 `meta.faceMode=verify`；1:N 按钮会被禁用，调 `/api/identify` 返回 403。
过渡期 IR 用 `optional`，拿到 IR 摄像头并验证稳定后再改 `required`。

```bash
SIM_PORT=3211 \
SIM_LABEL='室外门' \
CONTROL_PLANE_URL='http://127.0.0.1:3001' \
DEVICE_TOKEN='evt_outdoor_xxx' \
DEVICE_HMAC_SECRET='evt_hmac_outdoor_xxx' \
PERSON_UID='E1002' \
SIM_MODE='verify' \
SIM_SECURITY_LEVEL='L2' \
SIM_IR_MODE='optional' \
node server.mjs
```

真正 L2-IR 验收时：

```bash
SIM_SECURITY_LEVEL='L2' SIM_IR_MODE='required'
```

此时页面必须先“打开 IR”，否则打卡/识别/登记按钮都是禁用状态；直接调
`POST /api/verify` 不带 `irImage` 会得到 `400 sim_ir_required`。

### 4.3 第 3 个门（先按 1:1）

```bash
SIM_PORT=3212 \
SIM_LABEL='3号门' \
CONTROL_PLANE_URL='http://127.0.0.1:3001' \
DEVICE_TOKEN='evt_gate3_xxx' \
DEVICE_HMAC_SECRET='evt_hmac_gate3_xxx' \
PERSON_UID='E1003' \
SIM_MODE='verify' \
SIM_AUTO_CAPTURE_SEC=10 \
node server.mjs
```

> 1:N 永远不是唯一开门依据。页面显示“通过”也只代表回执 verified=true，
> 开门仍由门禁控制器/卡/PIN/人工兜底策略决定。

---

## 5. 摄像头来源

页面顶部下拉框来自 `navigator.mediaDevices.enumerateDevices()`。

### 5.1 本机 webcam

选择摄像头 →「打开摄像头」。首次会请求浏览器摄像头权限；授权后设备名称才会显示。

### 5.2 Android USB webcam（UVC）

Android 手机通过支持 UVC 的 App（例如 USB Camera 类应用）把摄像头暴露为 USB 视频设备后，
桌面系统通常会看到 `/dev/video*`；Chrome/Edge 的摄像头下拉框里会出现它，选它即可。

如果 Android 端只提供私有协议、不暴露 UVC，则浏览器看不到；这种情况用 scrcpy 屏幕捕获。

### 5.3 scrcpy 窗口屏幕捕获

```bash
scrcpy --no-audio --window-title='Android-门禁'
```

页面点「屏幕捕获」→ 在浏览器弹出的选择器里选 scrcpy 窗口。
需要 Chrome/Edge，并且页面是 `localhost` 或 HTTPS；`getDisplayMedia` 必须由用户点击触发。

### 5.4 v4l2loopback

Linux 下把 scrcpy/ffmpeg 输出成虚拟摄像头，浏览器会把它当普通摄像头：

```bash
sudo modprobe v4l2loopback devices=1 video_nr=10 card_label='ScrcpyCam' exclusive_caps=1
# 新版 scrcpy 可直接写 v4l2
scrcpy --no-audio --v4l2-sink=/dev/video10

# 或者用 ffmpeg 把屏幕/窗口喂给虚拟摄像头
# ffmpeg -f x11grab -framerate 15 -i :0.0 -vf scale=1280:-1 -f v4l2 /dev/video10
```

刷新页面/点「刷新设备」，选择 `ScrcpyCam`。若 Chrome 不刷新设备列表，重启浏览器或重新授权。

### 5.5 IR 摄像头（L2）

`SIM_SECURITY_LEVEL=L2` 且 `SIM_IR_MODE!=off` 时，采集源下方会多出 **IR 摄像头** 区域：
第二个下拉框、「刷新 IR」、「打开 IR」、「关闭 IR」、IR 预览和最近 IR 抓拍。

- 真实设备：接第二路 UVC 红外摄像头（850nm 窄带 + IR 补光），在 IR 下拉里选择它；
  RGB 下拉仍选彩色摄像头。页面会在 IR 下拉里排除当前 RGB 已选设备，避免把同一路
  摄像头当双目；两路都打开后，每次打卡/识别/登记会抓 RGB（按连拍 N 帧）+ 1 张 IR JPEG。
- 没有 IR 硬件时，可以再建一个 v4l2loopback 虚拟摄像头喂一段 IR 测试视频，
  用来验证“多帧 RGB + IR 上传/必填/禁用”逻辑，但**不能代替真实 IR 活体验收**：

  ```bash
  sudo modprobe v4l2loopback devices=2 video_nr=10,11 \
    card_label='RGBCam,IRCam' exclusive_caps=1
  # 分别往 /dev/video10（RGB）和 /dev/video11（IR）喂流
  ```

- 屏幕捕获只能作为 RGB 源，不能当 IR；IR 不支持 `getDisplayMedia`。
- `SIM_IR_MODE=required` 时，IR 未打开会禁用打卡/识别/登记；只检测到 1 路摄像头时
  页面会提示无法同时采集 RGB + IR。
- `optional` 时不开 IR 也能操作，但结果面板会显示“IR 采集：未使用（optional）”，
  自动打卡记录 `meta.irUsed=false`，便于审计区分。

---

## 6. 页面操作

- 「心跳」：真实签名调 `/api/device/heartbeat`，右上角显示在线/离线；
- 顶部/信息区显示安全等级（L1/L2）、IR 模式（off/optional/required）和 `SIM_MODE`；
- 「打开摄像头 / 屏幕捕获」：RGB 采集源；
- 「打开 IR」：仅 `SIM_IR_MODE!=off` 时出现；独立于 RGB，可单独关闭；
- 「1:1 打卡」：verify-challenge → `/v1/verify` → verify-result；
- 「1:N 识别」：identify-challenge → `/v1/identify` → identify-result；
- 「登记」：输入管理员生成的一次性 code（可选人员 uid）→ enroll-ticket → `/v1/enroll` → enroll-result；
- 「抓拍」由按钮自动完成；信息区显示连拍帧数/间隔，最近抓拍只显示尺寸/大小，不显示 base64；
  IR 已打开时**只抓第一帧的一张 IR**；
- 点击打卡/识别/登记后按 `SIM_BURST_INTERVAL_MS` 连拍 `SIM_BURST_FRAMES` 帧，结果面板显示
  `采集中 3/6`，期间按钮禁用，避免重复换票；`SIM_FRAME_MODE=off` 时只抓 1 帧并发送 `image`；
- 结果面板：绿色通过 / 红色拒绝 / 灰色错误；显示人员、decision、安全/IR、IR 是否使用、
  帧数/一致帧/共识（控制面返回时）、阶段、各阶段耗时；
- 页面不显示分数，也不把分数用于本地判断。

按钮联动规则：

| 条件 | 打卡/识别/登记 |
| --- | --- |
| L1 或 `irMode=off` | 正常；不采集、不发送 IR |
| L2 + `optional` + IR 未打开 | 允许；提示“未使用 IR”，结果 `irUsed=false` |
| L2 + `required` + IR 未打开 | 禁用；提示缺 IR 源/未打开 |
| L2 + `required` + IR 已打开 | 允许；RGB 按连拍模式发送 `image` 或 `images`，另附 1 张 `irImage` |
| 没有 RGB 采集源 | 禁用 |
| 连拍采集中 | 三个操作按钮都禁用，直到本次请求结束 |

`SIM_AUTO_CAPTURE_SEC>0` 时，采集源打开后按 `SIM_MODE` 自动执行 1:1 或 1:N；
`both` 默认自动走 1:1。自动抓拍同样走连拍配置，期间手动按钮会暂时禁用；IR required
且未打开时自动抓拍会跳过，不产生无 IR 的请求。

---

## 7. 本地 API

浏览器只和本进程同源交互；设备 token/secret 不出现于任何响应。

### `GET /api/config`

```json
{
  "label": "室内门",
  "mode": "verify",
  "personUid": "E1001",
  "controlPlane": "http://127.0.0.1:3001",
  "faceService": null,
  "autoCaptureSec": 0,
  "direction": "in",
  "securityLevel": "L2",
  "irMode": "optional",
  "irRequired": false,
  "burstFrames": 6,
  "burstIntervalMs": 120,
  "frameMode": "optional"
}
```

`securityLevel/irMode` 是**本进程 env** 的有效值（L1 时 `irMode` 恒为 `off`）。它用于页面
显示和本地上传策略，不代表票据里的等级；票据等级由控制面设备 `meta` 决定。
`burstFrames` 是有效帧数：`frameMode=off` 时固定为 1。

### `POST /api/heartbeat`

无 body。签名调控制面 `/api/device/heartbeat`，返回：

```json
{ "ok": true, "stage": "heartbeat", "serverTime": "...", "device": { "name": "..." }, "timings": { "heartbeatMs": 12, "totalMs": 12 } }
```

### `POST /api/verify`

单帧（旧终端/`frameMode=off`）：

```json
{ "image": "data:image/jpeg;base64,...", "irImage": "data:image/jpeg;base64,..." }
```

多帧 burst（`frameMode=optional|required`）：

```json
{ "images": ["data:image/jpeg;base64,...", "..."], "irImage": "data:image/jpeg;base64,..." }
```

- `images` 与 `image` 至少给一个；同时给时原样一起转发。`images` 必须是字符串数组，
  最多 12 帧，单帧上限 4 MiB，总大小受 24 MiB 请求体限制。
- `irImage` 可选：`optional` 下没有就只发 RGB；`required` 下缺失返回
  `400 sim_ir_required`（在换票前拦截，不消耗票据）；L1/`off` 直接忽略。
  多帧时 `irImage` 仍然只有一张。
- 送进 face-service 的 body 是 `{image}`、`{images}` 或再带 `irImage`，不做任何转码/改写。

返回：

```json
{
  "ok": true,
  "stage": "done",
  "verified": true,
  "decision": "match",
  "person": { "uid": "E1001", "name": "张三" },
  "message": "验证通过",
  "securityLevel": "L2",
  "irMode": "optional",
  "irUsed": true,
  "frames": { "frameCount": 6, "consistentFrames": 5, "consensus": true },
  "frameCount": 6,
  "consistentFrames": 5,
  "consensus": true,
  "timings": { "challengeMs": 8, "faceMs": 140, "resultMs": 9, "totalMs": 157 }
}
```

`frames/frameCount/consistentFrames/consensus` 只在控制面返回时出现；旧控制面不返回时
页面不显示这几项。`verified=false` 时 `ok=true`、`decision="no_match"`、页面显示红色拒绝。
上游错误时 `ok=false`、`decision="error"`、`stage` 指向出错阶段、`code` 保留
控制面 `data.code` 或 face-service `error.code`。

### `POST /api/identify`

```json
{ "images": ["data:image/jpeg;base64,...", "..."], "irImage": "data:image/jpeg;base64,..." }
```

也接受旧的 `{ "image": "..." }` 单帧。流程同上，换 identify-challenge / `/v1/identify` /
identify-result。IR 与连拍规则与 verify 相同；L2 的 1:N 由控制面关闭，本接口仍可能被
控制面 403。

### `POST /api/enroll`

```json
{ "images": ["data:image/jpeg;base64,...", "..."], "irImage": "data:image/jpeg;base64,...", "code": "A1B2C3", "personUid": "E1001" }
```

`personUid` 可省略，默认 `PERSON_UID`；也接受旧的 `image` 单帧。登记码由管理员在后台生成，
一次性使用。登记与 verify 用同一套 IR/连拍规则：L2+`required` 必须带 `irImage`，
L2+`optional` 未打开 IR 也允许登记但会标记 `irUsed=false`。L2 的卡/PIN 因子由控制面/登记码
流程保证，终端只负责采集人脸（以及 required 时的 IR）。

### 错误示例

```json
{
  "ok": false,
  "stage": "guard",
  "verified": false,
  "decision": "error",
  "person": null,
  "message": "当前安全等级为 L2 且 IR 模式为 required，必须打开 IR 摄像头并上传 irImage",
  "code": "sim_ir_required",
  "timings": {}
}
```

其他错误示例：

```json
{
  "ok": false,
  "stage": "enroll-ticket",
  "verified": false,
  "decision": "error",
  "person": null,
  "message": "登记码无效",
  "code": "invalid_enroll_code",
  "timings": { "challengeMs": 7, "totalMs": 7 }
}
```

`SIM_MODE` 不允许的操作会返回 HTTP 403 + `code=sim_mode_disabled`；
IR required 缺图返回 HTTP 400 + `code=sim_ir_required`；
`images` 超过 12 帧返回 400 `sim_too_many_frames`，单帧/总大小超限返回 413
`sim_image_too_large` / `sim_payload_too_large`；
body/JSON 错误返回 400/413/415。

---

## 8. HMAC 规范

与 [docs/device-api.md](../docs/device-api.md) 一致：

```text
METHOD
PATH_WITH_QUERY
TIMESTAMP
NONCE
SHA256_HEX(RAW_BODY)
```

- `HMAC-SHA256(secret, payload)`，小写 hex；
- 头：`authorization: Bearer <token>`、`x-timestamp`、`x-nonce`、`x-signature`；
- 心跳/identify-challenge 的 body 为空，哈希是空字符串的 SHA-256
  `e3b0c442...b855`；
- 每次请求都重新生成 timestamp 和 nonce；body 必须原样发送，不能在签名后改字段顺序。

本进程的 `signedHeaders()` 是唯一签名入口；浏览器永远拿不到 secret。

---

## 9. 与真实 face-service / face-engine 联调

### 9.1 启动控制面

按仓库原有方式启动 Nuxt 控制面（默认 `http://127.0.0.1:3001`），`.env` 至少要有：

```env
FACE_ENABLED=true
FACE_SERVICE_URL=http://127.0.0.1:3100
# FACE_DEVICE_URL 留空时使用 FACE_SERVICE_URL
FACE_TICKET_PRIVATE_KEY=...
FACE_RESULT_PUBLIC_KEY=...
FACE_IDENTIFY_ENABLED=false
```

先只开 1:1；室内门做 1:N 试点时再设 `FACE_IDENTIFY_ENABLED=true` 和 `FACE_IDENTIFY_GROUPS`。

### 9.2 启动真实 face-service + face-engine

face-engine 使用真实 SeetaFace6（ResNet50-1024），见
[face-engine/README.md](../face-engine/README.md)；face-service 使用：

```env
FACE_PROVIDER=http
FACE_ENGINE_URL=http://127.0.0.1:3200
FACE_ENGINE_TOKEN=...
FACE_HOST=127.0.0.1
FACE_PORT=3100
# L2 IR 活体 provider；不配时 required 会 503，optional 会标记 irSkipped
FACE_IR_LIVENESS_URL=http://127.0.0.1:3300
FACE_IR_LIVENESS_TOKEN=...
```

确认：

```bash
curl -fsS http://127.0.0.1:3200/healthz | python3 -m json.tool
curl -fsS http://127.0.0.1:3100/health | python3 -m json.tool
```

### 9.3 准备人员/设备

1. 后台人员库创建人员（`uid` 就是 `PERSON_UID`）；
2. 后台设备创建 3 台设备，分别把 token/secret 配给三个模拟器端口；
3. 室外/第 3 门设备 `meta.faceMode=verify`；室内大厅设 `both` + `meta.faceGroup`；
   L2 设备再设 `meta.securityLevel=L2` 和 `meta.irMode=off|optional|required`（与 terminal-sim 对齐）；
4. 管理员为人员生成一次性登记码（会记录单独同意）；
5. 页面「登记」先采集人脸；登记成功后 1:1/1:N 才有模板。

### 9.4 联调顺序

```text
1. 页面「心跳」→ 右上角在线
2. 管理员生成登记码 → 页面「登记」→ 绿色“登记成功”
3. 页面「1:1 打卡」→ 绿色“通过”
4. 换一张非本人脸/攻击图 → 红色“拒绝”（verified=false 或活体失败）
5. 室内门：确认 FACE_IDENTIFY_ENABLED、设备 faceMode、group 后测「1:N 识别」
```

1:N 分组必须与登记时一致；跨组、未开启、库超限都会由控制面/face-service 返回错误码。

### 9.5 L2 + IR 联调

1. face-service 配 `FACE_IR_LIVENESS_URL`（+ 可选 token），确认
   `GET /health` 里 `irLivenessConfigured=true`；没有 provider 时 `required` 会 503，
   不会降级成 RGB。
2. 控制面设备 `meta.securityLevel=L2`，并按需要设 `meta.irMode=optional|required`；
   terminal-sim 的 `SIM_SECURITY_LEVEL/SIM_IR_MODE` 配成同一档。
3. 页面打开 RGB；`optional/required` 时再打开 IR，确认 IR 预览有画面。
4. 打卡后看结果面板：`安全/IR` 与 `IR 采集`；`optional` 未开 IR 应显示“未使用”，
   `required` 缺 IR 在页面就应发不出去。
5. 看 face-service 审计/回执：`level=L2`、`irMode`、`irLiveness/irSkipped` 与页面一致；
   日志不得出现图像/base64。
6. 攻击集联调：打印照片/屏幕翻拍在 RGB 与 IR 下分别测；IR provider 失败时
   `required` 必须拒绝，`optional` 标记 `irSkipped` 后按 RGB 结果处理。

---

## 10. 自测

```bash
cd terminal-sim
node --check server.mjs
node --check public/app.js
```

再启动：

```bash
SIM_PORT=3210 SIM_LABEL=自测门 \
CONTROL_PLANE_URL=http://127.0.0.1:3001 \
DEVICE_TOKEN=evt_xxx DEVICE_HMAC_SECRET=evt_hmac_xxx \
PERSON_UID=E1001 SIM_MODE=both \
SIM_SECURITY_LEVEL=L2 SIM_IR_MODE=required \
SIM_FRAME_MODE=optional SIM_BURST_FRAMES=6 SIM_BURST_INTERVAL_MS=120 \
node server.mjs

curl -i http://127.0.0.1:3210/
curl -fsS http://127.0.0.1:3210/api/config | python3 -m json.tool
```

本轮开发已用 Node 内置 `http` 写了一个**临时**签名校验桩（不留在正式代码里；
face-service 也用同进程静态桩替代，只记录“是否收到 irImage”，不解码图像），覆盖：

- 静态 `/`、`/app.js`、`/style.css` 返回 200，页面含 IR 下拉/预览/按钮；
- `GET /api/config` 不含 token/secret，含 securityLevel/irMode/irRequired/
  burstFrames/burstIntervalMs/frameMode；`frameMode=off` 时 `burstFrames=1`；
- HMAC 的 method/path/timestamp/nonce/body hash 全部校验，坏签名返回 401；
- heartbeat、verify、identify、enroll 全链路；
- verify 的 match / no_match；错误保留 `invalid_enroll_code`，`stage=enroll-ticket`；
- `SIM_MODE=verify` 时 identify 返回 403 `sim_mode_disabled`；
- 多帧：`POST /api/verify` 带 `images`（3/6 帧）时，face-service 桩收到的是同一顺序的
  `images` 数组；`frameMode=off` 时页面/API 仍走 `image` 单帧；
- 多帧 + L2 IR：`images` 为 N 帧、`irImage` 仍只有 1 张，face-service 桩同时收到；
- `images` 为空、超过 12 帧、单帧超限分别返回 400/400/413，且不换票；
- 控制面桩返回 `frames` 时，结果 JSON 透传 `frames/frameCount/consistentFrames/consensus`；
- L2+`required`：缺 `irImage` 的 verify/identify/enroll 都返回 400 `sim_ir_required`，
  且**没有换票、没有调用 face-service**；带 `irImage` 时原样转发并写入 `irUsed=true`；
- L2+`optional`：无 `irImage` 的 verify/enroll 放行，结果 `irUsed=false`，
  打卡 `meta.irUsed=false`；带 `irImage` 时 face-service 收到；
- L1：即使 `SIM_IR_MODE=required`，`/api/config` 也返回 `off`，收到的 `irImage`
  被忽略、不转发，启动日志有“L1 会忽略”warning；
- L2+`off`：不要求 IR，带 `irImage` 也不转发；
- 非法 `SIM_SECURITY_LEVEL` / `SIM_IR_MODE` / `SIM_FRAME_MODE` /
  `SIM_BURST_FRAMES` / `SIM_BURST_INTERVAL_MS` 启动即失败；
- 日志不含 token/secret/图像/base64。

结果：`PASS`（IR 轮 65 项断言；本轮新增连拍透传/限制检查通过，自测桩随后删除）。

真实控制面/人脸服务的端到端联调需要现场设备凭据和已登记模板；本模拟器不内置
mock 引擎，也不代替 face-engine/face-service 的验收。浏览器摄像头/IR 预览仍需要
真机或带摄像头的桌面手动验证。

---

## 11. 故障排查

| 现象 | 排查 |
| --- | --- |
| `/api/config` 能开但心跳离线 | `CONTROL_PLANE_URL`、控制面是否启动、3210 端口是否被占用 |
| 401 | token/secret 不一致；设备被停用/吊销；本机时钟偏差 >300s；nonce 重复 |
| 403 `sim_mode_disabled` | `SIM_MODE` 不允许该操作；改 env 或换按钮 |
| 403 `face_identify_disabled_for_device` | 设备 `meta.faceMode=verify`；改成 both 或换室内门设备 |
| 403 `face_identify_disabled` | 控制面 `FACE_IDENTIFY_ENABLED=false`；L2 设备本身只允许 1:1 |
| 400 `sim_ir_required` | L2+`SIM_IR_MODE=required` 但请求没带 `irImage`；先打开 IR，检查页面按钮是否被禁用 |
| 400 `sim_too_many_frames` | `images` 超过 12 帧；连拍帧数改小，或检查自定义调用方 |
| 413 `sim_image_too_large` / `sim_payload_too_large` | 单帧超过 4 MiB 或总请求体超过 24 MiB；降低分辨率/质量或减少帧数 |
| 403 `frame_consensus_required` | 控制面/face-service 认为多帧/一致帧/consensus 不够；对齐 `SIM_FRAME_MODE`/`SIM_BURST_FRAMES` 与设备 `meta.frameMode`、`FACE_BURST_MIN_*` |
| 连拍卡在“采集中 3/6” | 检查采集源是否被停止/拔出；浏览器标签页是否被后台节流；`SIM_BURST_INTERVAL_MS` 是否过大 |
| 连拍帧数显示 1 帧 | `SIM_FRAME_MODE=off` 强制单帧；要多帧改成 `optional/required` 并重启 |
| 打卡/识别/登记按钮灰掉 | 看按钮上方提示：缺 RGB、缺 IR、SIM_MODE 不匹配，或 IR required 未打开 |
| IR 区域不显示 | `SIM_SECURITY_LEVEL=L1`（L1 忽略 IR）或 `SIM_IR_MODE=off`；重启进程改 env |
| IR 下拉为空/没有第二路 | 只检测到 1 个 videoinput；接第二路 UVC IR 摄像头，或建第二个 v4l2loopback |
| 「打开 IR」失败 | 设备被占用/权限拒绝/同一路摄像头已给 RGB；看提示，换独立 IR 摄像头；检查 `chrome://media-internals` |
| IR 预览全黑/过曝 | IR 摄像头需要 850nm 补光；镜头是否带 IR 滤光片；调整补光角度/距离，不要用白光 |
| optional 显示“未使用（optional）” | IR 未打开或未采集；允许通行，但审计会记录 `irUsed=false`，需要 IR 防伪就改 `required` |
| 503 `ir_liveness_unavailable` / `ir_required` | face-service 未配 `FACE_IR_LIVENESS_URL` 或 IR provider 不可用；L2 required fail-closed，不降级 |
| 422 `unknown_person` | `PERSON_UID` 不在人员库 |
| 422 `face_enroll_failed` / `quality_failed` | 登记码/活体/质量不通过；重新采集或换登记码 |
| 409 `enroll_code_used` / `challenge_used` | 一次性 code/回执已被消费；重新生成/重新换票 |
| 503 `engine_unavailable` / `engine_model_mismatch` | face-engine 未启动/超时/模型不一致；看 face-engine 日志 |
| 摄像头下拉框为空/名称空白 | 先授权摄像头；检查 `chrome://media-internals`；确认 UVC/v4l2loopback 设备存在 |
| 「屏幕捕获」没有 scrcpy 窗口 | 用 Chrome/Edge；scrcpy 窗口不要最小化；`getDisplayMedia` 必须用户点击 |
| v4l2loopback 不出现 | `v4l2-ctl --list-devices` 确认；刷新/重启 Chrome；检查 `exclusive_caps=1` |

---

## 12. 遗留问题

1. **只绑定 127.0.0.1**：远程使用需 SSH 隧道/反向代理；没有内置 TLS。
2. **没有真实设备安全区**：token/secret 存在本机 env；生产设备应放 TEE/SE/加密分区。
3. **不校验/解码 receipt**：按设计原样交回控制面；本地不信任回执内容。
4. **无离线队列**：每次点击都换新票；网络失败需重新操作，不做本地缓存重放。
5. **单设备单进程**：一个 server.mjs 一套凭据；3 个门用 3 个端口/3 个进程。
6. **自动抓拍只做 1:1/1:N**：不做自动登记；`both` 模式默认自动 1:1。
7. **屏幕捕获依赖浏览器**：无法由页面自动选择 scrcpy 窗口，必须用户手动选。
8. **摄像头来源受 OS/驱动限制**：Android UVC、v4l2loopback 的兼容性取决于桌面驱动；
   浏览器只看到系统暴露的 videoinput。
9. **未做浏览器自动化测试**：本轮用 Node 桩验证 API/HMAC/静态页；摄像头/屏幕捕获/IR
   需要真机或带摄像头的桌面手动验证。
10. **无分数显示**是刻意设计；排障看控制面/face-service 审计，而不是页面。
11. **IR 只是采集/转发**：terminal-sim 不判断 IR 活体、不做 IR 质量预检、不标定双目；
   真实 `irLiveness` 由 face-service 的 IR provider 判定，不能把“页面能开 IR”
   当成“已经具备 IR 防伪”。
12. **本地 IR 配置不是信任源**：`SIM_SECURITY_LEVEL/SIM_IR_MODE` 只控制本机采集策略；
   face-service 以票据里的 `level/irMode` 为准，必须与控制面设备 `meta` 对齐。
13. **IR 源仅支持摄像头**：IR 不支持屏幕捕获；两路视频源需由 OS/浏览器暴露为不同
   `videoinput`，页面不做双目同步/对齐/曝光控制。
14. **连拍只负责采集/转发**：terminal-sim 不做帧质量筛选、不计算一致帧/共识；真实
   `frameCount/consistentFrames/consensus` 由 face-service 判定并经控制面回传。
   本地 `SIM_FRAME_MODE/SIM_BURST_FRAMES` 不是信任源，必须与控制面设备
   `meta.frameMode` 和 face-service 阈值对齐，否则会出现“终端采了 N 帧但被
   `frame_consensus_required` 拒绝”。
15. **连拍期间不做逐帧上传/流式识别**：所有帧先在浏览器内存中采集完，再一次性 POST；
   本模拟器不模拟真实终端的边采边传或失败重试单帧。

## 自动核验 / 独立录入模式（2026-12）

终端页面现在默认是 **自动核验**，不再需要每识别一次点一次按钮（L2 只做卡/PIN + 1:1）：

- 填好「卡号 / 工号 / PIN」；
- 打开摄像头；
- 页面用本地 MediaPipe FaceLandmarker 连续检测，画人脸框和标签；
- 自动核验会**自动判断角度**：正面/左侧/右侧各采 2 帧，任意顺序都可以，三面齐全才提交 `/api/verify`；
- 不强制按提示顺序；只正对不转头会停在“正面 2/2 · 左侧 0/2 · 右侧 0/2”，不会直接通过；
- 失败/未登记/无人脸都不会中断循环，只更新标签并稍后重试；
- 通过后自动写打卡记录。

「进入录入模式」是单独覆盖层，不混在核验里：

1. 填登记码、卡号/工号；
2. 点「开始录入」；
3. 按提示完成：正对 → 左转 → 右转 → 微笑/张嘴；
4. 页面用 MediaPipe 头姿/表情自动判断每一步，不需要手动抓拍；
5. 采集完成后提交 `/api/enroll`。

MediaPipe 资源是本地的：

```text
public/vendor/mediapipe/vision_bundle.mjs
public/vendor/mediapipe/wasm/
public/models/face_landmarker.task
```

它只做检测、框、姿态和表情；身份/活体/回执仍由控制面 + face-service 决定。`vision_bundle.mjs` 的外网 telemetry 地址已改为本地 `/telemetry-disabled`，页面不会访问 Google。

注意：自动识别是 **1:1**，不是 1:N。L2 的 1:N 仍关闭；自动循环需要先有卡号/工号定位人员。
