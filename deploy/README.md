# 生产部署（Docker Compose）

四个容器：`proxy`（Caddy，TLS/反代）→ `control`（Nuxt 控制面）→ `face-service`（人脸服务）→ `engine`（真实 SeetaFace6）；另可选 `cloudflared`（Cloudflare Tunnel）。

```
终端 ──TLS──▶ caddy ──▶ control:3000
                  └───▶ face-service:3100 ──▶ engine:3200（Seeta 库/模型已打包在镜像 /opt/seeta）
浏览器 ──TLS──▶ caddy ──▶ control:3000（含 /api/device/ws WebSocket）
公网 ──▶ Cloudflare ──Tunnel──▶ cloudflared ──▶ proxy:80
```

## 前置条件

1. Docker Engine + Compose v2（`docker compose version`）。
2. SeetaFace6 真实资产已随 `enevts-face-engine:0.2.1` 镜像打包（`/opt/seeta/{lib,models}`，约 197MB），目标机只需 `docker load` 镜像，无需单独准备、`SEETA_DIR` 已不需要。
   只有在本机构建该镜像时才需要资产就位：把本机缓存 `~/.cache/enevts/seeta/{lib,models}` 拷进 `face-engine/seeta-assets/`（该目录不进 git，清单与哈希见 `face-engine/README.md` 第 8 节），缺失时构建在 Dockerfile COPY 处直接失败。
3. 控制面 `.env`（`NUXT_APP_SECRET`、OAuth、`ADMIN_EMAILS` 等）。
4. `pnpm face:keys` 生成的 `data/face-control.env`、`data/face-service.env`。
5. **引擎 token**：`data/face-service.env` 里的 `FACE_ENGINE_TOKEN` 可能是空的，需要补一个并写进 `.env`：

```bash
# 生成一次，两个服务共用同一个值
TOKEN=$(openssl rand -hex 32)
sed -i "s#^FACE_ENGINE_TOKEN=.*#FACE_ENGINE_TOKEN=$TOKEN#" data/face-service.env
echo "FACE_ENGINE_TOKEN=$TOKEN" >> .env
```

## 首次启动

最快路径是仓库根的脚本，它把上面能自动补的前置条件检查/补齐（含引擎 token），然后等三个健康检查通过：

```bash
./scripts/stack-up.sh                                   # 本机验证：https://localhost:8443（自签）
./scripts/stack-up.sh --config                          # 交互式配置 .env 后启动
./scripts/stack-up.sh --site events.example.com         # 生产：80/443 + Caddy 自动证书
./scripts/stack-up.sh --token <CLOUDFLARE_TUNNEL_TOKEN> # 写入 .env 并启用 cloudflared
./scripts/stack-up.sh --token-file /path/to/token.txt   # 从文件读 token
./scripts/stack-up.sh --build                           # 改过代码、要重建镜像时
./scripts/stack-up.sh --down                            # 停容器（保留数据卷）
./scripts/stack-up.sh --down -v                         # 连数据卷一起删
./scripts/stack-up.sh --help                            # 全部参数
```

`--site` 和 `--token` 会写进 `.env`（保留文件其余内容，权限 600），之后的启动无需重复传参；同名环境变量 `SITE_ADDRESS` / `CLOUDFLARE_TUNNEL_TOKEN` 优先级更高。

交互式配置 `--config`（也可用 `--configure` / `-i`）会带说明逐项询问，每项都显示当前值、默认选择和用途；回车保留当前值，输入 `-` 清空，token/密钥输入不回显。`.env` 不存在时自动从 `.env.example` 创建，生成缺失的 `NUXT_APP_SECRET`，保存前打印配置摘要，最后询问是否立即启动。全新 clone、尚无 `.env` 时，直接运行 `./scripts/stack-up.sh` 也会在终端里自动进入同一套交互流程。

| 配置项 | 作用 |
| --- | --- |
| 部署入口 / `SITE_ADDRESS` | 本机验证（`localhost:8080/8443` 自签）或生产（真实域名，80/443 自动证书） |
| `ADMIN_EMAILS` | 这些邮箱登录后强制为管理员 |
| `SUPER_ADMIN_EMAILS` | 系统内不可改角色、不可封禁的超级管理员 |
| `SETUP_TOKEN` | 首次 `/setup` 创建管理员时校验的一次性令牌，可选择自动生成/手动输入/不设置 |
| 微软登录 | 可选；填写 Client ID / Secret / Tenant，不配也能用邮箱+密码+动态码登录 |
| `CLOUDFLARE_TUNNEL_TOKEN` | 可选；开启后启动时自动运行 `cloudflared`，Public Hostname 指向 `http://proxy:80` |
| `NUXT_APP_SECRET` | 会话与设备凭据加密密钥，缺失时自动生成并提示妥善保存 |

人脸票据/回执密钥与 `FACE_ENGINE_TOKEN` 不在这里询问，启动时会自动检查并补齐。注册域名、自动注册策略、限流、人脸识别阈值等在管理员后台「设置」页调整；其余部署参数见 `.env.example`。

脚本做的事：检查 `.env`/`NUXT_APP_SECRET` → 缺 `data/face-*.env` 就 `node scripts/face-keys.mjs` → 缺 `FACE_ENGINE_TOKEN` 就生成并写进 `.env` → `up -d`（默认复用本地镜像，缺镜像才构建；引擎镜像已打包 Seeta 资产）→ 轮询 `/health`、`/face/health`、引擎 `healthz` 并确认 `mock:false`。

手工等价命令：

```bash
# SITE_ADDRESS 用真实域名（Caddy 自动申请证书），或 localhost 用自签做本机验证
SITE_ADDRESS=events.example.com \
docker compose -f compose.prod.yaml up -d --build
```

本地验证（不占 80/443、自签证书）：

```bash
HTTP_PORT=8080 HTTPS_PORT=8443 SITE_ADDRESS=localhost \
FACE_DEVICE_URL=https://localhost:8443/face \
docker compose -f compose.prod.yaml up -d --build
curl -k https://localhost:8443/health
```

首次启动会自动跑迁移（日志出现 `[db] 自动迁移完成 (sqlite)`），数据落在命名卷：

| 卷 | 内容 |
| --- | --- |
| `enevts_control-data` | 控制面 SQLite（`control.db`，WAL） |
| `enevts_control-logs` | 访问日志 |
| `enevts_face-data` | 人脸服务加密模板库（`face.db`） |
| `enevts_caddy-data` | Caddy 证书 |

## 克隆到新机器部署

以下内容**不进 git**，clone 后必须单独准备：`.env`、`data/face-*.env`、`face-engine/seeta-assets/`、数据库卷。

### 全新部署（不需要旧数据）

1. 安装 Docker Engine + Compose v2；另需 Node（只用于生成人脸密钥，`node scripts/face-keys.mjs` 不依赖 `pnpm install`）。
2. `git clone` 后进入仓库，交互式生成 `.env`（或手工从示例复制）：

```bash
./scripts/stack-up.sh --config
# 此时还没有引擎镜像/资产，最后一句“现在启动？”可以答 n；稍后按第 4 步启动。
# 或手工：cp .env.example .env，再填 NUXT_APP_SECRET、ADMIN_EMAILS 等
```

3. 生成人脸密钥：

```bash
node scripts/face-keys.mjs        # 或 pnpm face:keys
# 生成 data/face-keys.env（完整备份，勿同时挂给两个服务）以及
# data/face-control.env、data/face-service.env
```

4. 准备真实引擎。二选一：

```bash
# A. 本机构建镜像：准备 SeetaFace6 资产（约 197MB，不在 git）
mkdir -p face-engine/seeta-assets
cp -a ~/.cache/enevts/seeta/lib ~/.cache/enevts/seeta/models face-engine/seeta-assets/
./scripts/stack-up.sh --build

# B. 从旧机器导出现成镜像（不需要 seeta-assets，也不加 --build）
# 旧机器：docker save enevts-control:latest enevts-face-service:latest \
#           enevts-face-engine:0.2.1 enevts-caddy:2.11.9 | gzip > enevts-images.tgz
# 新机器：
docker load -i enevts-images.tgz
./scripts/stack-up.sh
```

5. 生产对外地址与隧道（CLI 会持久化到 `.env`）：

```bash
./scripts/stack-up.sh --site events.example.com
# 需要 Cloudflare Tunnel 时：
./scripts/stack-up.sh --token <CLOUDFLARE_TUNNEL_TOKEN>
# 或用文件避免 token 进 shell 历史：
./scripts/stack-up.sh --token-file /path/to/token.txt
```

`FACE_ENGINE_TOKEN` 由 `stack-up.sh` 自动生成并写入 `.env`，无需手工处理。

### 迁移旧部署的数据

如果新机器要沿用原来的用户、设备和人脸模板，**必须原样带走** `.env`、`data/face-control.env`、`data/face-service.env` 以及 `control-data` / `face-data` 两个卷，不要重新生成密钥：

- `NUXT_APP_SECRET` 变了：旧会话失效，设备密钥/凭据无法解密；
- `FACE_MASTER_KEY` 变了：`face.db` 里的模板无法解密；
- `FACE_TICKET_*` / `FACE_RESULT_*` 必须成对保留，控制面和人脸服务要匹配。

旧机器先停栈并备份（停容器后打包，避免 SQLite WAL 不一致）：

```bash
docker compose -f compose.prod.yaml down
docker run --rm -v enevts_control-data:/src -v "$PWD":/out alpine \
  tar czf /out/control-data.tgz -C /src .
docker run --rm -v enevts_face-data:/src -v "$PWD":/out alpine \
  tar czf /out/face-data.tgz -C /src .
# 同时用 scp/rsync 加密传输：.env、data/face-control.env、data/face-service.env
```

新机器用相同的 `.env` 和 `data/face-*.env`，先建卷再恢复，然后启动（镜像按上面 A/B 准备）：

```bash
docker volume create enevts_control-data
docker volume create enevts_face-data
docker run --rm -v enevts_control-data:/dst -v "$PWD":/in alpine \
  tar xzf /in/control-data.tgz -C /dst
docker run --rm -v enevts_face-data:/dst -v "$PWD":/in alpine \
  tar xzf /in/face-data.tgz -C /dst
SITE_ADDRESS=events.example.com ./scripts/stack-up.sh
```

迁移完成后检查 `./scripts/stack-up.sh` 的探活结果，并确认旧机器已 `--down`，避免两台机器同时写入各自独立的数据库。敏感文件传输后保持 `chmod 600`。

## Cloudflare Tunnel（可选）

不想直接暴露 80/443 时，可以把入口交给 Cloudflare Tunnel：

1. 在 Cloudflare Zero Trust → Networks → Tunnels 创建隧道，复制 token；
2. 用 CLI 写入仓库根 `.env`（不要提交），或直接进入下一步让脚本写入：

```bash
./scripts/stack-up.sh --token <你的 token>
# 或从文件读取：
./scripts/stack-up.sh --token-file /path/to/token.txt
```

3. 启动（`stack-up.sh` 会自动识别 token 并启用 `tunnel` profile）：

```bash
./scripts/stack-up.sh
# 或手工：docker compose -f compose.prod.yaml --profile tunnel up -d
```

4. 在隧道里添加 Public Hostname，Service 填 `http://proxy:80`。

说明：

- `cloudflared` 只随 `--profile tunnel` 启动；不配 token 时默认编排完全不受影响。
- token 以 `TUNNEL_TOKEN` 环境变量传给 `cloudflared`（compose 里的变量名是 `CLOUDFLARE_TUNNEL_TOKEN`），不会出现在命令行里。
- 走隧道后不需要公网 80/443；如需只保留本机端口，可把 `proxy` 的端口映射改成 `127.0.0.1:${HTTP_PORT:-80}:80` / `127.0.0.1:${HTTPS_PORT:-443}:443`。
- Caddy 信任 compose 网段（`10.89.0.0/16`）传来的 `X-Forwarded-For`，应用层仍能拿到真实客户端 IP；`control` 的 `TRUSTED_PROXIES` 保持不变。

## 首次初始化管理员

栈起来后访问 `https://<域名>/setup`（或本地 `https://localhost:8443/setup`）创建第一个管理员：

- 只在 `users` 表为空时可用，创建成功后入口自动关闭；
- 如果设置了 `SETUP_TOKEN`，页面会要求填写同一个值（放在 `.env` 或 compose 环境里）；
- 创建后到 `/account` 开启动态码（TOTP），并把恢复码离线保存。

之后登录走 `https://<域名>/login`：邮箱 + 密码（+ 动态码），不再依赖微软。

## 验证清单

```bash
curl -k https://<域名>/health          # {"ok":true,"status":"ok","db":"sqlite",...}
curl -k https://<域名>/face/health     # {"ok":true,"service":"enevts-face-service","provider":"http",...}
docker compose -f compose.prod.yaml exec engine python3 -c \
  "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:3200/healthz').read().decode())"
# 必须是 "provider":"seeta" 且 "mock":false
```

WebSocket 握手（应返回 `101 Switching Protocols`）：

```bash
curl -k -i -N --http1.1 -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
  -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' \
  https://<域名>/api/device/ws
```

## 网络与安全

- 只有 `proxy` 发布端口；`control`、`face-service`、`engine` 只在内部网络。
- compose 网络固定为 `10.89.0.0/16`，`TRUSTED_PROXIES` 只信任该网段，避免伪造 XFF。
- `face-service` 设置了 `FACE_TRUST_PROXY=true`（仅 Caddy 可达），保留终端真实 IP 的限流。
- 引擎以 `read_only` + `cap_drop: ALL` + 只读卷运行；库/模型不进镜像。
- 登录防爆破：第 3 次失败起图形验证码、第 5 次起指数锁定（上限 15 分钟）；动态码失败也计数。
- 多帧阈值默认 `FACE_BURST_MIN_FRAMES=3 / FACE_BURST_MIN_CONSISTENT=2`（模拟器 4 姿势各 1 帧也能过 `required`）；生产可调回 `6/4` 增强防伪。
- 全 API 兜底限流 `API_RATE_LIMIT_PER_MIN`（默认 300 次/分钟/IP），设备与登录接口用自己的桶。
- **边缘限流**（`deploy/Caddyfile`，需要带 `caddy-ratelimit` 插件的自定义镜像 `deploy/Dockerfile.caddy`）：
  登录 60/min、后台 API 600/min、人脸 600/min、其余页面 1200/min（按来源 IP，滑动窗口）；
  静态资源与 `/api/device/*` 不参与边缘限流；`/.env`、`/.git/*`、`/wp-*` 等扫描路径直接 404。
  请求体上限：人脸 2MB、其余 1MB。原则是“宽松但始终生效”，账号级防爆破仍在应用层。
- **控制面只能单副本**：WebSocket、开锁去重、限流都在进程内存。不要 `replicas>1`，也不要在反代后做多实例负载均衡。

## 备份

```bash
# SQLite 不要直接 cp（WAL）；用 .backup
docker compose -f compose.prod.yaml exec control \
  sh -c 'node -e "const D=require(\"/app/.output/server/node_modules/better-sqlite3\");const d=new D(\"/app/data/control.db\",{readonly:true});d.backup(\"/app/data/backup.db\").then(()=>console.log(\"ok\"))"'
docker compose -f compose.prod.yaml cp control:/app/data/backup.db ./backup-$(date +%F).db
```

- 同时备份 `.env` 里的 `NUXT_APP_SECRET`（设备 HMAC 密钥靠它解密）。
- 人脸数据单独备份 `enevts_face-data`；人脸主密钥（`FACE_MASTER_KEY`）必须与备份分开存放。
- 升级先备份，再 `docker compose ... up -d --build`；迁移随启动自动执行。

## 升级 / 回滚

```bash
git pull
docker compose -f compose.prod.yaml up -d --build
```

回滚：保留上一个镜像 tag，`docker tag` 回去后 `up -d`；SQLite 迁移只向前兼容，回滚前先备份。

## 常见问题

- **`FACE_ENGINE_TOKEN 未设置`**：按“前置条件 5”写入 `.env` 后重跑。
- **引擎反复重启**：`docker compose logs engine`；资产已在镜像内，若误用旧的 `0.2.0` 镜像或挂了空目录遮蔽 `/opt/seeta` 会缺库，seeta 模式不会回退 mock。
- **`/health` 503**：看 `docker compose logs control` 里的 `db check failed`；确认 `control-data` 卷可写。
- **WS 502/426**：确认反代走 HTTP/1.1 升级（浏览器天然是 HTTP/1.1）；Caddy 已自动透传 Upgrade。
