# 源码部署（无 Docker）

不用 Docker、在宿主机上直接跑三个进程：人脸引擎（Python，SeetaFace6）→ 人脸服务（Node）→ 控制面（Nuxt 构建产物）。只有控制面需要对外（经你自己的反代出证书），人脸服务和引擎只绑定回环。

有现成的四容器编排时优先用 [Docker 部署](../deploy/README.md)；本文是源码直跑的等价路径，环境变量与密钥规则和 Docker 版完全一致。

## 前置条件

| 组件 | 要求 |
| --- | --- |
| 系统 | Linux x86_64（Seeta 库需要 AVX2），glibc ≥ 2.41 |
| Node | ≥ 22.18（控制面 + 人脸服务，`engines` 字段硬性要求） |
| pnpm | ≥ 10（`corepack enable` 自带，或 `npm i -g pnpm`；仓库未锁定版本） |
| 系统库 | `libgomp1`（OpenMP 运行时，Seeta 的 `libtennis` 依赖它，缺失时引擎 `--check` 直接报错） |

Debian/Ubuntu 最小镜像先补齐工具链（一次）：

```bash
apt-get update && apt-get install -y git python3-venv python3-pip sqlite3 curl ca-certificates xz-utils libgomp1
```
| Python | ≥ 3.12（已验证 3.12 / 3.14）；依赖见 `face-engine/requirements.txt`（numpy、opencv-python-headless） |
| SeetaFace6 | SDK 库与模型目录（约 197MB），只有 `face-engine/seeta-assets/` 或你自己的路径；不能进 git |
| 磁盘 | 代码 + 依赖约数 GB，模型另计 |

## 1. 拉代码并安装依赖

```bash
git clone <仓库> enevts && cd enevts
pnpm install            # 控制面 + 人脸服务源码运行的依赖（含 better-sqlite3）
mkdir -p data
```

## 2. 生成人脸密钥并分发（只做一次，勿重复生成）

```bash
pnpm face:keys
# → data/face-keys.env      完整参考（主密钥+全部密钥对），离线保管，不要整份注入任何服务
# → data/face-control.env   只给控制面（公钥与票据配置）
# → data/face-service.env   只给人脸服务（私钥与主密钥）
chmod 600 data/face-*.env
```

规则与 Docker 版相同：控制面只认公钥验票、签发票据；人脸服务持私钥验票并用 `FACE_MASTER_KEY` 加密模板。两边不成对会导致所有人脸请求失败。已在运行的部署不要重新执行本步（会换掉密钥，旧模板无法解密）。

## 3. 配置控制面环境变量

```bash
cp .env.example .env
# 必填：NUXT_APP_SECRET=$(openssl rand -hex 32)   # 设备密钥/凭据加密用，丢了无法恢复旧数据
# 数据库：默认 sqlite（DATABASE_URL=./data/dev.db）；PG 时改 DB_DIALECT=pg 并填 postgres:// 连接串
# 管理员：ADMIN_EMAILS=you@example.com（可选，登录后自动成为管理员）
# 首次初始化：SETUP_TOKEN=$(openssl rand -hex 16)（仅创建第一个管理员时用，建完可删除）
# 把 data/face-control.env 的内容原样合并进 .env（不要合并 face-service.env 或 face-keys.env）
set -a; . ./.env; set +a   # 之后每个进程启动前都要让环境变量进进程（见第 5 节）
```

## 4. 构建

```bash
pnpm build   # 控制面生产构建 → .output/server/index.mjs
```

人脸服务源码直跑不需要构建（Node 22.18+ 可直接执行 TS）。可选的字节码构建（与正式镜像同款，防源码泄露）：

```bash
cd face-service && pnpm install && pnpm build && cd ..   # 产物 dist/server.cjs（bytenode）
```

## 5. 启动三个进程（顺序：引擎 → 人脸服务 → 控制面）

### 5.1 人脸引擎

```bash
cd face-engine
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
python3 main.py --check   # 先自检：库/模型/配置可用后才监听（mock:false 才是真实引擎）

FACE_ENGINE_PROVIDER=seeta \
FACE_ENGINE_SEETA_LIB_DIR=/path/to/seeta/lib \
FACE_ENGINE_SEETA_MODEL_DIR=/path/to/seeta/model \
FACE_ENGINE_PORT=3200 \
FACE_ENGINE_TOKEN=$(openssl rand -hex 32) \
python3 main.py
```

无真实库/模型时只有 `FACE_ENGINE_PROVIDER=mock` 能跑，那是协议联调模式，**不会真实识别人脸**，生产禁止。更多细节见 [face-engine/README.md](../face-engine/README.md)。

### 5.2 人脸服务

```bash
cd <仓库根>
set -a; . data/face-service.env; set +a
FACE_PROVIDER=http \
FACE_ENGINE_URL=http://127.0.0.1:3200 \
FACE_PORT=3100 \
pnpm face:start
# 字节码版：set -a; . data/face-service.env; set +a; cd face-service && FACE_ENGINE_URL=http://127.0.0.1:3200 pnpm start
```

`FACE_PROVIDER=http`（默认）必须配 `FACE_ENGINE_URL`；`mock` 仅开发。`FACE_ENGINE_TOKEN` 要与引擎侧设成同一个值（至少 16 字符；都绑回环时不设也能跑，但引擎会告警、且一旦改绑非回环地址会被拒绝启动）。

### 5.3 控制面

```bash
set -a; . ./.env; set +a
PORT=3000 node .output/server/index.mjs
```

SQLite 数据库文件自动创建，迁移随启动自动执行（`server/plugins/00.init.ts`）。开发调试用 `pnpm dev`（3000 端口热重载），不要用于生产。

## 6. 用 systemd 托管（推荐）

```ini
# /etc/systemd/system/enevts-engine.service
[Unit]
Description=Enevts face engine
After=network.target
[Service]
WorkingDirectory=/opt/enevts/face-engine
Environment=FACE_ENGINE_PROVIDER=seeta
Environment=FACE_ENGINE_SEETA_LIB_DIR=/path/to/seeta/lib
Environment=FACE_ENGINE_SEETA_MODEL_DIR=/path/to/seeta/model
ExecStart=/opt/enevts/face-engine/.venv/bin/python3 main.py
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/enevts-face.service
[Unit]
Description=Enevts face service
After=network.target enevts-engine.service
[Service]
WorkingDirectory=/opt/enevts
EnvironmentFile=/opt/enevts/data/face-service.env
Environment=FACE_PROVIDER=http
Environment=FACE_ENGINE_TOKEN=<与引擎相同的 token>
Environment=FACE_ENGINE_URL=http://127.0.0.1:3200
ExecStart=/usr/bin/pnpm face:start
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

```ini
# /etc/systemd/system/enevts-control.service
[Unit]
Description=Enevts control plane
After=network.target enevts-face.service
[Service]
WorkingDirectory=/opt/enevts
EnvironmentFile=/opt/enevts/.env
Environment=PORT=3000
ExecStart=/usr/bin/node .output/server/index.mjs
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

`pnpm` / `node` / `python3` 的绝对路径按目标机 `which <命令>` 的结果改。

```bash
systemctl daemon-reload
systemctl enable --now enevts-engine enevts-face enevts-control
journalctl -u enevts-control -f
```

注意：`EnvironmentFile` 里的值不要带引号、不要有空行注释之外的怪字符；含 `#` 的密钥生成时已避开。

## 7. 对外反代（只需暴露控制面）

人脸服务（3100）和引擎（3200）默认只绑 `127.0.0.1`，不要暴露公网。用你已有的 Caddy/Nginx 把域名指到控制面 3000，并终结 TLS。以 Caddy 为例：

```caddyfile
events.example.com {
	reverse_proxy 127.0.0.1:3000
}
```

Caddy 自动透传 WebSocket（`/api/device/ws` 设备长连接）。用 Nginx 时需手动加升级头：

```nginx
location / {
  proxy_pass http://127.0.0.1:3000;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
}
```

浏览器摄像头只在安全上下文可用：经 HTTPS 域名或 `http://localhost` 没问题，局域网 IP 纯 HTTP 打不开。真实客户端 IP：控制面只信任 `TRUSTED_PROXIES` 配置的代理（见 `.env.example` 注释），按你的拓扑收紧。

## 8. 首次初始化管理员

访问 `https://<域名>/setup` 创建第一个管理员（仅 `users` 表为空时可用；设了 `SETUP_TOKEN` 需填同一个值）。之后在 `/account` 开启动态码（TOTP）并离线保存恢复码。

## 9. 验证清单

```bash
curl http://127.0.0.1:3000/health        # {"ok":true,...}（DB + 进程）
curl http://127.0.0.1:3100/health        # provider=http，resources 为三进程占用汇总
curl http://127.0.0.1:3200/healthz       # 必须 "mock":false、"provider":"seeta"
curl -k https://<域名>/health            # 经反代一遍
```

## 10. 升级与备份

```bash
# 升级前先备份（SQLite 用 .backup 生成一致快照，不要直接 cp 运行中的库文件）
sqlite3 data/dev.db ".backup data/backup-$(date +%F).db"
cp .env data/face-control.env data/face-service.env /离线备份目录/   # 密钥与备份分开存放

git pull && pnpm install && pnpm build
systemctl restart enevts-engine enevts-face enevts-control   # 按依赖顺序重启；迁移随控制面启动自动执行
```

回滚：`git checkout <旧版本>` 后重跑构建并重启（迁移只向前兼容，回滚前先确认备份可用）。人脸模板库 `face.db` 独立备份，同样用 `.backup`。

## 常见问题

- **`FACE_PROVIDER=mock` 警告 / 识别全是假数据**：漏配 `FACE_ENGINE_URL` 或误设 mock；生产必须 `http` 且引擎 `/healthz` 为 `mock:false`。
- **引擎启动即退出**：先跑 `python3 main.py --check` 看具体缺什么（库路径、模型路径、AVX2、依赖版本）；seeta 模式不回退 mock。
- **`ERR_UNKNOWN_FILE_EXTENSION: .ts`**（人脸服务起不来）：Node 版本低于 22.18，源码直跑 `.ts` 需要类型剥离默认开启（≥22.18）；升级 Node，或临时用 `node --experimental-strip-types face-service/src/server.ts`（仅 22.6–22.17）。
- **`libgomp.so.1` 缺失**：装系统库 `libgomp1`（见前置条件）后重试 `--check`。
- **控制面 500 / DB 错误**：确认 `DATABASE_URL` 目录可写、`.env` 已注入进程（第 3 节的 `set -a` 或 systemd `EnvironmentFile`）；看 `journalctl -u enevts-control`。
- **端口占用**：3000/3100/3200 被占时改 `PORT` / `FACE_PORT` / `FACE_ENGINE_PORT`，并同步改上面三处引用。
- **网页摄像头打不开**：只有非安全上下文（局域网 IP 纯 HTTP）会这样，走 HTTPS 域名或 localhost。
- 单实例约束：WebSocket、开锁去重、限流都在控制面进程内存，**只跑一个控制面进程**，不要多开副本。
