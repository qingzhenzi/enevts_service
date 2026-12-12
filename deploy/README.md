# 生产部署（Docker Compose）

四个容器：`proxy`（Caddy，TLS/反代）→ `control`（Nuxt 控制面）→ `face-service`（人脸服务）→ `engine`（真实 SeetaFace6）。

```
终端 ──TLS──▶ caddy ──▶ control:3000
                  └───▶ face-service:3100 ──▶ engine:3200（只加内存里的 /opt/seeta）
浏览器 ──TLS──▶ caddy ──▶ control:3000（含 /api/device/ws WebSocket）
```

## 前置条件

1. Docker Engine + Compose v2（`docker compose version`）。
2. SeetaFace6 真实资产：`lib/`（`libFaceAPI.so` 等）与 `models/`（`*.csta`），例如 `/opt/seeta/{lib,models}`。
   本机缓存位置是 `~/.cache/enevts/seeta`，用 `SEETA_DIR` 指过去即可。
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

```bash
# SITE_ADDRESS 用真实域名（Caddy 自动申请证书），或 localhost 用自签做本机验证
SITE_ADDRESS=events.example.com \
SEETA_DIR=/opt/seeta \
docker compose -f compose.prod.yaml up -d --build
```

本地验证（不占 80/443、自签证书）：

```bash
HTTP_PORT=8080 HTTPS_PORT=8443 SITE_ADDRESS=localhost \
FACE_DEVICE_URL=https://localhost:8443/face \
SEETA_DIR=$HOME/.cache/enevts/seeta \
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
- **引擎反复重启**：`docker compose logs engine`；通常是 `SEETA_DIR` 指错或库/模型缺失，seeta 模式不会回退 mock。
- **`/health` 503**：看 `docker compose logs control` 里的 `db check failed`；确认 `control-data` 卷可写。
- **WS 502/426**：确认反代走 HTTP/1.1 升级（浏览器天然是 HTTP/1.1）；Caddy 已自动透传 Upgrade。
