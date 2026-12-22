# 生产部署（Docker Compose）

> 不用 Docker、直接在宿主机上跑三个进程的等价路径见 [源码部署](../docs/source-deploy.md)（密钥规则与本页一致）。

四个容器：`proxy`（Caddy，TLS/反代）→ `control`（Nuxt 控制面）→ `face-service`（人脸服务）→ `engine`（真实 SeetaFace6）；另可选 `cloudflared`（Cloudflare Tunnel）。

```
默认（http）：你的网关/代理 ──TLS 终结于网关──▶ http://127.0.0.1:8080 ──▶ caddy ──▶ control:3000
                                              └──╶ face-service:3100 ──▶ engine:3200（Seeta 已打包在 /opt/seeta）
生产直连：终端/浏览器 ──TLS──▶ caddy（80/443，自动证书）──▶ control:3000（含 /api/device/ws WebSocket）
本机 HTTPS：浏览器 ──https://localhost:8443──▶ caddy（自签，只绑定 127.0.0.1）
Tunnel  ：公网 ──TLS──▶ Cloudflare ──Tunnel──▶ cloudflared ──▶ proxy:80（Caddy 内部 HTTP，无公网端口）
```

**HTTPS 默认不在服务内终结**：本机部署默认走明文 HTTP 回环口，由你自行设置的代理/网关终结 TLS。
只有需要本机出证书的场景才开内置 HTTPS——生产直连（Caddy 自动申请证书，可给网关做 HTTPS 认证转发）
或本机自签（浏览器直连摄像头时）。注意浏览器摄像头（`getUserMedia`）只在安全上下文可用：
经网关 HTTPS 访问、或 `http://localhost` 没问题，但用局域网 IP 纯 HTTP 直连打不开摄像头。

## 前置条件

1. Docker Engine + Compose v2（`docker compose version`）。Debian/Ubuntu 裸机可直接 `curl -fsSL https://get.docker.com | sh` 安装官方稳定版；装完确认当前用户在 `docker` 组或用 sudo 跑本页命令。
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
./scripts/stack-up.sh                                   # 默认：本机 HTTP http://localhost:8080（自行设置代理指向这里）
./scripts/stack-up.sh --mode local                      # 本机 HTTPS 自签：https://localhost:8443
./scripts/stack-up.sh --config                          # 交互式配置 .env 后启动
./scripts/stack-up.sh --mode production --site events.example.com   # 生产直连 80/443
./scripts/stack-up.sh --mode tunnel --site events.example.com --token-file /path/to/token.txt
./scripts/stack-up.sh --site events.example.com         # 等同切到 production（原模式为 http/local/未设置时）
./scripts/stack-up.sh --token <CLOUDFLARE_TUNNEL_TOKEN> # 写入 .env 并启用 cloudflared
./scripts/stack-up.sh --token-file /path/to/token.txt   # 从文件读 token
./scripts/stack-up.sh --build                           # 改过代码、要重建镜像时
./scripts/stack-up.sh --down                            # 停容器（保留数据卷）
./scripts/stack-up.sh --down -v                         # 连数据卷一起删
./scripts/stack-up.sh --help                            # 全部参数
```

`--mode` / `--site` / `--token` 会写进 `.env`（保留文件其余内容，权限 600），之后的启动无需重复传参；同名环境变量 `DEPLOY_MODE` / `SITE_ADDRESS` / `CLOUDFLARE_TUNNEL_TOKEN` 优先级更高。`--mode` 会同时写入对应的端口、监听地址和 `CADDY_SCHEME`。

交互式配置 `--config`（也可用 `--configure` / `-i`）会带说明逐项询问，每项都显示当前值、默认选择和用途；回车保留当前值，输入 `-` 清空，token/密钥输入不回显。`.env` 不存在时自动从 `.env.example` 创建，生成缺失的 `NUXT_APP_SECRET`，保存前打印配置摘要，最后询问是否立即启动。全新 clone、尚无 `.env` 时，直接运行 `./scripts/stack-up.sh` 也会在终端里自动进入同一套交互流程。

| 配置项 | 作用 |
| --- | --- |
| 部署入口 / `SITE_ADDRESS` | 四选一：本机 HTTP（默认，服务不内置 HTTPS，`127.0.0.1:8080` 明文、自行设置代理终结 TLS）、本机 HTTPS 自签（`127.0.0.1:8443`）、生产直连（真实域名，`0.0.0.0:80/443` + 自动证书）、Cloudflare Tunnel（域名 + 无公网端口，Caddy 内部 HTTP） |
| `ADMIN_EMAILS` | 这些邮箱登录后强制为管理员 |
| `SUPER_ADMIN_EMAILS` | 系统内不可改角色、不可封禁的超级管理员 |
| `SETUP_TOKEN` | 首次 `/setup` 创建管理员时校验的一次性令牌，可选择自动生成/手动输入/不设置 |
| 微软登录 | 可选；填写 Client ID / Secret / Tenant，不配也能用邮箱+密码+动态码登录 |
| `CLOUDFLARE_TUNNEL_TOKEN` | Tunnel 模式必填；其它模式可选额外启用。Tunnel 模式 Public Hostname 指向 `http://proxy:80` |
| `NUXT_APP_SECRET` | 会话与设备凭据加密密钥，缺失时自动生成并提示妥善保存 |

人脸票据/回执密钥与 `FACE_ENGINE_TOKEN` 不在这里询问，启动时会自动检查并补齐。注册域名、自动注册策略、限流、人脸识别阈值等在管理员后台「设置」页调整；其余部署参数见 `.env.example`。

脚本做的事：检查 `.env`/`NUXT_APP_SECRET` → 缺 `data/face-*.env` 就 `node scripts/face-keys.mjs` → 缺 `FACE_ENGINE_TOKEN` 就生成并写进 `.env` → `up -d`（默认复用本地镜像，缺镜像才构建；引擎镜像已打包 Seeta 资产）→ 轮询 `/health`、`/face/health`、引擎 `healthz` 并确认 `mock:false`。

手工等价命令：

```bash
# 生产直连：Caddy 自动申请证书；默认监听 0.0.0.0:80/443
DEPLOY_MODE=production SITE_ADDRESS=events.example.com \
docker compose -f compose.prod.yaml up -d --build
```

本地验证（不占 80/443、自签证书）：

```bash
DEPLOY_MODE=local SITE_ADDRESS=localhost CADDY_SCHEME=https \
HTTP_PORT=8080 HTTPS_PORT=8443 \
PROXY_HTTP_BIND=127.0.0.1 PROXY_HTTPS_BIND=127.0.0.1 \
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

5. 选择部署入口并启动（CLI 会持久化到 `.env`）：

```bash
# 本机验证（127.0.0.1:8080/8443，自签）
./scripts/stack-up.sh --mode local

# 生产直连（80/443，Caddy 自动申请证书）
./scripts/stack-up.sh --mode production --site events.example.com

# Cloudflare Tunnel（不开放公网端口，Caddy 内部 HTTP）
./scripts/stack-up.sh --mode tunnel --site events.example.com \
  --token-file /path/to/token.txt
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

## Cloudflare Tunnel（不开放公网端口）

不想直接暴露 80/443 时，把部署入口选为 Cloudflare Tunnel：

```bash
./scripts/stack-up.sh --config
# 部署入口选：3) Cloudflare Tunnel，然后填公网域名和隧道 token
```

或纯命令行：

```bash
./scripts/stack-up.sh --mode tunnel --site events.example.com \
  --token-file /path/to/token.txt
```

该模式会自动写入并保证：

- `DEPLOY_MODE=tunnel`、`CADDY_SCHEME=http`
- `PROXY_HTTP_BIND=127.0.0.1`、`PROXY_HTTPS_BIND=127.0.0.1`（宿主机端口只监听回环，不暴露公网）
- Caddy 只在内部监听 `80`，公网 TLS 由 Cloudflare 边缘终止
- `stack-up.sh` 自动带 `--profile tunnel` 启动 `cloudflared`

Cloudflare 侧：在 Zero Trust → Networks → Tunnels 创建隧道并复制 token；给隧道的 Public Hostname 添加域名，**Service 填 `http://proxy:80`**（`proxy` 是 compose 内网服务名，不是宿主机端口）。

说明：

- `tunnel` 模式必须有 `CLOUDFLARE_TUNNEL_TOKEN`，启动脚本会校验；token 以 `TUNNEL_TOKEN` 环境变量传给 `cloudflared`，不会出现在命令行里。
- `cloudflared` 只加入专用 `tunnel` 网络（`10.90.0.0/24`），不加入应用网络；`proxy` 同时加入两个网络。
- **真实客户端 IP**：Caddy 只信任 `tunnel` 网段（`10.90.0.0/24`）发来的 `CF-Connecting-IP` / `X-Forwarded-For`，并用解析结果覆写转发给 `control` / `face-service` 的 `X-Forwarded-For`；边缘限流键用 `{client_ip}`。这样日志、登录防爆破、设备/API 限流看到的是公网用户真实 IP，而不是 `cloudflared` 的容器 IP；同时其它容器或直接访问 Caddy 的请求无法伪造这些头。
- 首次启动仍会在本机 `http://127.0.0.1:8080`（带 `Host` 头）做探活；最终入口显示为 `https://<域名>`。
- 生产直连模式如果也额外配置了 `CLOUDFLARE_TUNNEL_TOKEN`，`cloudflared` 同样会启动，此时 Public Hostname 的 Service 应填 `https://proxy:443` 并处理好 Caddy 证书校验；要“不开放公网端口”请直接用 `tunnel` 模式。

## 首次初始化管理员

栈起来后访问 `https://<域名>/setup`（默认 http 模式为 `http://localhost:8080/setup`，自签模式为 `https://localhost:8443/setup`）创建第一个管理员：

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
- 应用网络固定为 `10.89.0.0/16`；`http` / `local` / `tunnel` 模式下 `proxy` 端口只绑定 `127.0.0.1`，`production` 模式才绑定 `0.0.0.0`。默认 `http` 模式下 proxy 只监听回环明文端口，你自行设置的代理/网关应指向 `http://127.0.0.1:8080` 并在网关侧终结 TLS（此时边缘限流看到的源 IP 是网关地址，`X-Forwarded-For` 只信任 Tunnel 网段）。该模式 Caddy 站点留空为 catch-all（`:80` 任意 Host），网关保留公网域名 Host 转发进来也能匹配，无需在网关改写 Host；不要把站点写成 `*`（只匹配单标签主机）或 `localhost`（公网域名 Host 匹配不上、返回空 200）。
- `cloudflared` 在专用 `tunnel` 网络（`10.90.0.0/24`），Caddy 只信任该网段发来的 `CF-Connecting-IP` / `X-Forwarded-For`；并覆写下游 `X-Forwarded-For` 为解析后的真实客户端 IP。`control` 的 `TRUSTED_PROXIES` 只信任 compose 网络中的 Caddy，`CLIENT_IP_HEADER` 留空。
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

## 离线安装包（打包发给别人）

```bash
./scripts/package-release.sh                # 镜像缺了先构建，然后打包（--skip-build 复用本地镜像）
# 产物 dist/enevts-<版本>.tar：4 个镜像 tar.gz + compose.prod.yaml + deploy/ + scripts/ + .env.example
```

目标机（Linux x86_64 + AVX2 + Docker/Compose v2）上解压后一条命令：

```bash
tar xf enevts-*.tar && cd enevts-*
./install.sh --site events.example.com      # 或 ./install.sh --mode http 本机 HTTP（默认，代理指向 127.0.0.1:8080）
```

`install.sh` 会做环境检测与预检（架构/AVX2、Docker 缺了在 Debian/Ubuntu 自动安装、系统工具、磁盘/内存、端口占用、域名解析、Let's Encrypt/Cloudflare 边缘连通性），并在交互终端下引导选择部署方式：本机验证、网关服务器直连（自行备好域名/网关/80-443 放行）、Cloudflare Tunnel（需在控制台建隧道、Public Hostname 指向 `http://proxy:80` 并粘贴 token）；随后 `docker load` 镜像、生成人脸密钥（目标机没装 Node 也行，借控制面镜像里的 node）、
生成 `NUXT_APP_SECRET` 和 `SETUP_TOKEN`（SETUP_TOKEN 打印出来并存 `data/setup-token.txt`），
最后交给 `scripts/stack-up.sh` 启动。安装包不含真实 `.env`、密钥和数据卷，全部在目标机现生成。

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
