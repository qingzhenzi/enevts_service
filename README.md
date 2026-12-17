# Enevts 设备事件与人脸核验服务

> 文档：
> - 设备接入完整指南：[docs/device-integration.md](docs/device-integration.md)
> - API 参考：[docs/device-api.md](docs/device-api.md)
> - 人脸服务分离：[docs/face-service.md](docs/face-service.md)
> - 独立人脸服务器完整设计：[docs/face-platform-design.md](docs/face-platform-design.md)
> - 门禁联动与可视化编排设计：[docs/automation-linkage-design.md](docs/automation-linkage-design.md)
> - 多帧 burst/共识：[docs/face-service.md](docs/face-service.md) 第 4.7 节
>
> 本地演示：`pnpm demo:seed` 写入演示设备和 3 天历史，然后按 `data/demo-device.env` 运行 `pnpm device:sim`。
> 测试：`pnpm test:unit`（纯逻辑）、`pnpm test:e2e`（真实 HTTP）、`pnpm test`（全部）。
> 启动后访问 `/docs` 查看网页版文档。
> 环境变量示例见 `.env.example`。

## 登录与账号安全

默认用**本地账号**登录，不依赖微软：

- 邮箱 + 密码（scrypt 加盐哈希，密码至少 10 位且含字母和数字）。
- 可选 TOTP 二次认证（任意验证器 App），并生成一次性恢复码；动态码会记录已用时间步，同一组码不能重放。
- 首次部署打开 `/setup` 创建第一个账号，它就是**超级管理员**（系统内不可降级/封禁）；创建后入口自动关闭。公开部署建议先设置 `SETUP_TOKEN`，初始化时必须带上。通过微软登录首次落库的第一个用户同样会成为超级管理员。
- 登录后到 `/account` 修改密码、开启/关闭 TOTP、查看剩余恢复码。
- 管理员在 `/admin/users` 可以直接「新增用户」（用户名/邮箱 + 初始密码，选普通用户或管理员），并改角色、封禁/解封。
- 管理员可调 `POST /api/admin/users/:id/password` 为成员重置密码（超管不可被重置）。
- Microsoft 登录仍然保留，作为可选的第二入口；两种方式共用同一套用户与会话。
- 防爆破：连续失败第 3 次起要求图形验证码，第 5 次起指数锁定（1/2/4/8/15 分钟封顶，落库、跨 IP 累计）；动态码/恢复码连续失败同样锁定。
- 改密接口限流 5 次/10 分钟；全 API 有 per-IP 兜底限流（`API_RATE_LIMIT_PER_MIN`，默认 300/分钟），设备与登录接口另有更细的桶。

## 人脸服务

控制面（本 Nuxt 应用）负责人脸同意、subject 映射和审计；独立的 `face-service/` 负责活体、特征提取、1:1 比对和加密模板。**图像不经过控制面。**

```bash
pnpm face:keys
# → data/face-control.env（只给控制面）、data/face-service.env（只给人脸服务）、
#   data/face-keys.env（完整参考，不要整份同时注入两个服务）

# 终端 0：真实引擎 face-engine（SeetaFace6）
cd face-engine
FACE_ENGINE_PROVIDER=seeta \
FACE_ENGINE_SEETA_LIB_DIR=/path/to/seeta/lib \
FACE_ENGINE_SEETA_MODEL_DIR=/path/to/seeta/model \
python3 main.py
# 或用 docker compose -f compose.example.yaml up -d

# 终端 1：人脸服务
cd ..
set -a; . data/face-service.env; set +a
pnpm face:start

# 终端 2：控制面（把 data/face-control.env 的内容合并进 .env 后重启）
pnpm dev
```

没有真实库/模型时只能显式 `FACE_PROVIDER=mock` 做协议联调，**不代表能识别人脸**。

默认 `FACE_PROVIDER=http`，接独立 `face-engine`（真实 SeetaFace6 ResNet50-1024）；`mock` 只用于单测/协议联调，生产禁止。全局 1:N 默认关闭，纯刷脸场景可开启分组 1:N（设备 `meta.faceGroup` 指定分组）；后台新建设备默认人脸模式为「1:1 + 1:N」，仍可再收紧。1:N 开关和分组白名单可以直接在后台 `/admin/settings` → 「人脸服务 → 1:N 识别设置」里改（保存即签名推送人脸服务、持久化到两边并记审计；`FACE_IDENTIFY_ENABLED` / `FACE_IDENTIFY_GROUPS` 只作为默认值）。详见 [docs/face-service.md](docs/face-service.md) 和 [face-engine/README.md](face-engine/README.md)。

## L2-Basic（卡/PIN + 1:1 + RGB 活体）

设备 `meta.securityLevel=L2` 时：卡/PIN 必选、只做 1:1、关闭 1:N，再叠加 RGB 活体强校验（回执 `liveness!=true` 直接拒绝）和等级一致性校验（回执 `level` 必须与设备当前 meta 一致）。这就是本系统的 L2，不再往上扩展：

- **不做 IR 活体**：不接 IR 摄像头/SDK，也不宣称 IR 防伪；票据/回执没有 irMode 等 IR 字段，旧设备 meta 里残留的 `irMode` 会被直接忽略。
- **不做设备证书/mTLS**：设备身份靠令牌 + HMAC，传输靠反代（Caddy）终止 TLS；没有客户端证书签发/吊销这回事。
- 多帧（下节）只增加单帧注入成本，不等于活体；高安全点位要靠卡/PIN + 1:1 + RGB 活体 + 多帧 `required` 组合，室外卡方案优先非接触 DESFire EV3 + SAM（接触式 ISO7816 插槽怕水/灰尘/磨损，不建议作室外主方案）。

## 多帧 burst/共识（可选）

设备 `meta.frameMode` 控制多帧策略，默认建议 `optional`；旧设备不配置即 `off`，升级后继续单帧工作：

| `frameMode` | 含义 | 建议 |
| --- | --- | --- |
| `off` | 单帧，兼容旧终端 | 存量设备保持 |
| `optional` | 能多帧就多帧；单帧也放行 | 新终端默认建议 |
| `required` | 必须达到 `minFrames/minConsistent` 且共识通过 | 高安全点位，先实测采集帧率 |

- 终端把连续多帧放进 `images[]` 发给人脸服务；旧字段 `image` 单帧在 `off`/`optional` 下仍兼容。`off` 发多帧会 400 `multi_frame_not_allowed`；`optional` 允许只发单帧，所以它是兼容策略，不是安全边界。
- `minFrames` 默认 6、`minConsistent` 默认 4，由控制面 `FACE_BURST_MIN_FRAMES/FACE_BURST_MIN_CONSISTENT` 配置并签进票据。
- 回执带 `frameCount/consistentFrames/consensus`，控制面按设备当前模式复核；不满足返回 `403 frame_consensus_required`。
- `required` 帧数不足时人脸服务返回 `400 insufficient_frames`，票据未消费，可同票补帧；旧终端只发单帧不能用 `required`。
- 1:1 多帧与同一模板比对，失败走卡/PIN/人工；1:N 多帧要求首位候选稳定，失败退回 1:1；L2 仍关闭 1:N。
- 多帧只是增加单帧注入成本，**不等于活体，也不能替代 L2 的卡/PIN + 活体校验**。高安全点位用 `required`，并先确认终端能稳定采到帧。

协议、判定细节和错误码见 [docs/face-service.md](docs/face-service.md) 第 4.6、5、7 节；终端接入见 [docs/device-integration.md](docs/device-integration.md) 第 17.1 节。

## 假打卡机（3 门试点）

`terminal-sim/` 是一个零依赖的浏览器终端模拟器：本地 Node 进程持设备 token/secret，页面选摄像头或 scrcpy 窗口，完成“取票 → 图像直传 face-service → 回执交回控制面”，显示通过/拒绝。

docker 栈起来后，假打卡机也有一条命令（它会自动把演示设备写进控制面、导出 Caddy 自签 CA，再起模拟器）：

```bash
./scripts/sim-up.sh                          # 3210，both（1:N + 1:1）
./scripts/sim-up.sh --port 3211 --mode verify --label '室外门'
./scripts/sim-up.sh --no-seed                # 复用已有演示凭据
```

打开 `http://127.0.0.1:3210`。手工启动等价形式：

```bash
# 每台模拟器一套设备凭据，对应控制面里的一个设备
SIM_PORT=3210 SIM_LABEL='室内大厅门' \
CONTROL_PLANE_URL='http://127.0.0.1:3001' \
DEVICE_TOKEN='evt_...' DEVICE_HMAC_SECRET='evt_hmac_...' \
PERSON_UID='E1001' SIM_MODE='both' \
pnpm terminal:sim
```

![假打卡机页面](docs/images/terminal-sim.png)

3 个门建议：

| 门 | 端口 | 模式 |
| --- | --- | --- |
| 室内大厅 | 3210 | `both`（1:N + 1:1 兜底） |
| 室外门 | 3211 | `verify`（1:1 + 卡/PIN） |
| 第 3 个门 | 3212 | `verify` 或卡/PIN |

摄像头来源：本机 webcam、Android USB webcam、scrcpy 窗口“屏幕捕获”、或 v4l2loopback 虚拟摄像头。scrcpy 摄像头示例：

```bash
scrcpy --video-source=camera --camera-facing=front --v4l2-sink=/dev/video2 --no-playback
```

然后在页面里选 `/dev/video2`。详见 [terminal-sim/README.md](terminal-sim/README.md)。

## 网页刷脸终端（/device/face）

控制面内置一个全屏摄像头终端页面：`https://<域名>/device/face`（本机为 `https://localhost:8443/device/face`），不需要另外启动 terminal-sim。

- 首次打开会要求填写 **设备 Token** 和 **设备 HMAC 密钥**（后台「设备」页创建或重置凭据时显示一次），验证通过后把配置保存在**当前浏览器**；不同浏览器互不影响，可分别注册。
- 终端显示名称读取后台「设备」页的设备名称，浏览器端不自定义。
- 注册完成后默认自动启用：全屏显示摄像头，自动检测正脸、取票、直传人脸服务、交回执并写入打卡记录。页面只保留左上角名称和紧凑参数（例如 `1:N · L1 · optional`），右上角时间放大显示。
- 隐藏快捷键：3 秒内连续按 `L` 5 次进入人脸录入模式（只需输入一次性登记码，不需要人员 UID）；连续按 `S` 5 次打开设置。
- 底部提示区默认隐藏，占屏幕最下面四分之一，左对齐、半透明、仍可看到下方摄像头画面；所有状态的人名统一为白色，打卡成功时姓名更大，下面依次是绿色「打卡成功」和灰色 uid，并播放「叮咚」；重复打卡显示白色姓名、黄色大提示和灰色 uid 并播放「咚咚」；未识别/失败显示大字红色「错误」和红色原因并播放「咚咚」。
- 终端注册、设置保存、录入成功等系统提示使用右下角 toast，不占用底部提示区。
- 音效由浏览器 Web Audio 本地生成，不依赖音频文件；浏览器自动播放策略要求页面先有一次点击/按键解锁，页面检测到被拦截时会显示“提示音未启用 / 点击屏幕任意位置启用提示音”。Chromium kiosk 可加 `--autoplay-policy=no-user-gesture-required`；Firefox 可在 `about:config` 将 `media.autoplay.default` 设置为 `0` 后重启。
- 默认是「自动识别（1:N）」，需要后台开启 1:N 识别且设备 `meta.faceMode` 允许；也可以切到「人员 UID 核验（1:1）」并填写人员 uid。
- **同一时段查重（服务端）**：`POST /api/device/events` 对 `meta.method=face` 按时段查重；同一设备、同一人员、同一时段重复刷脸（不区分进入/离开）返回 `200`、`alreadyScanned: true` 和 `slot` 信息，不写入新记录。时段直接复用考勤表已有的全局时段，不单独设置；在后台「考勤表」→「时段设置」里配置。
- 摄像头只能在 HTTPS 或 localhost 使用；HMAC 密钥存在浏览器 localStorage，建议只在受控的终端浏览器上注册，不要把浏览器给不可信人员使用。
- 摄像头断开、轨道结束、设备变化或画面停顿时会自动重连；重连成功后右下角提示“摄像头已重新连接”。
- 人脸检测模型加载失败会自动在页内重试，多次失败后自动刷新页面恢复；本地 WASM/模型资源按 1 天缓存，避免每次打开重复传输。
- 启动时模型和摄像头并行加载，模型不等待摄像头或人脸出现；模型加载期间显示不透明蓝色全屏遮罩、Google 风格三个跳动点和进度条，加载完成后再进入休眠或扫描页面。
- 摄像头打开/断开、模型加载失败等状态提示统一显示在右下角，和重连/注册提示使用同一区域。
- 连续 30 秒没有明显画面变化且未检测到人脸时进入纯蓝色休眠页，显示大号时间、日期、设备名称和模式参数；180 秒后进入全黑待机页（仍保持在线和检测）。
- 休眠页中间显示品牌标识，扫描页底部以灰色显示同一品牌标识；`Powered by QEStudio` 前缀固定显示，后台「设置 → 站点附加标识」只追加后面的内容（例如填 `示例学校` 会显示为 `Powered by QEStudio × 示例学校`）；终端约每 5 秒读取一次轻量配置，修改后无需等 60 秒心跳。
- 人脸出现、画面明显变化、点击或按键时从休眠/黑屏状态自动唤醒。
- 底部结果提示在没有检测到人脸约 2.5 秒后自动清除，超时也会自动隐藏。
- 识别失败（未识别、识别异常、打卡失败）后即使人脸没有离开，10 秒后也会强制重置扫描状态，允许再次采集。


Look at the [Nuxt documentation](https://nuxt.com/docs/getting-started/introduction) to learn more.

## 考勤离场模式

- 后台「设置」→「设备与打卡」里的 **离场打卡（进出双向）** 控制考勤语义，默认开启。
- 现场只有入口打卡终端、没有离场终端时，关闭该开关；看板/考勤表会切换为「仅签到」模式：不显示在场/未签退，离场列显示「不支持」，状态显示「已签到」。
- 要真正记录离场，需要有终端上报 `direction=out`；单台默认方向为进入的终端无法自动推断人员是否离场。
- 门禁联动的两台门锁/门禁只是动作目标，不能替代带方向的离场打卡数据。
- 历史 `direction=out` 事件不会被删除；开关关闭时只是在考勤视图中按仅签到解释。环境变量 `ATTENDANCE_EXIT_ENABLED=false` 可作为首次默认值。

## Setup

Make sure to install dependencies:

```bash
# npm
npm install

# pnpm
pnpm install

# yarn
yarn install

# bun
bun install
```

## Development Server

Start the development server on `http://localhost:3000`:

```bash
# npm
npm run dev

# pnpm
pnpm dev

# yarn
yarn dev

# bun
bun run dev
```

## 生产部署（Docker Compose）

控制面 + 人脸服务 + 真实 SeetaFace6 引擎 + Caddy 反代有一套完整编排，步骤、验证清单、备份和回滚见 [deploy/README.md](deploy/README.md)。

正式发布建议使用预构建镜像和私有仓库，构建保护与发布步骤见 [docs/release.md](docs/release.md)。生产镜像只运行编译/压缩后的代码：控制面不携带 source map，人脸服务运行 bytenode 字节码，人脸引擎运行 Nuitka 原生二进制。

```bash
./scripts/stack-up.sh                     # 本机验证 → https://localhost:8443（自签）
./scripts/stack-up.sh --config            # 交互式写入 .env 后启动
./scripts/stack-up.sh --build             # 改过代码、要重建镜像
./scripts/stack-up.sh --down              # 停容器，保留数据卷
./scripts/stack-up.sh --down -v           # 停容器并删除数据卷

# 生产
./scripts/stack-up.sh --mode production --site events.example.com

# Cloudflare Tunnel：不开放公网端口，自动启用 cloudflared
./scripts/stack-up.sh --mode tunnel --site events.example.com \
  --token-file /path/to/token.txt

./scripts/stack-up.sh --help              # 查看全部参数
```

`--mode` / `--site` / `--token` 会持久化到 `.env`，之后直接 `./scripts/stack-up.sh` 即可。脚本会补齐 `data/face-*.env`、`FACE_ENGINE_TOKEN`，起容器后轮询 `/health`、`/face/health` 和引擎 `healthz`（要求 `mock:false`）。Seeta 库/模型已打包进引擎镜像（约 197MB），目标机 `docker load` 后直接可跑，无需单独准备资产。等价的手工命令是 `DEPLOY_MODE=production SITE_ADDRESS=... docker compose -f compose.prod.yaml up -d --build`。

- 只有 `proxy` 发布端口；`local` / `tunnel` 模式只绑定 `127.0.0.1`，`production` 才绑定公网；`control`、`face-service`、`engine` 都在内部网络。
- 引擎按 seeta 运行，`/healthz` 必须 `"mock": false`；库/模型缺失会直接启动失败，不回退 mock。
- 控制面是单实例架构（WebSocket、开锁去重、限流都在进程内），不要扩副本。
- 探活：`GET /health`（DB + 进程）。

本地预览构建产物仍然是 `pnpm preview`。
