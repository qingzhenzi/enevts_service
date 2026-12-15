#!/usr/bin/env bash
# 假打卡机（terminal-sim）一键启动：自动准备控制面里的演示设备凭据，然后用真实 HMAC 走一遍协议。
#
# 前提：docker 栈已起来（./scripts/stack-up.sh）。脚本会自己检查，没起来就提示。
#
#   ./scripts/sim-up.sh                          # 3210 端口，both（1:N + 1:1），演示设备
#   ./scripts/sim-up.sh --port 3211 --mode verify --label '室外门'
#   ./scripts/sim-up.sh --no-seed                # 复用 data/demo-device.env 里的旧凭据
#   ./scripts/sim-up.sh --stack                  # 顺带先起 docker 栈
#
# 说明：
# - 模拟器只跑在 127.0.0.1，浏览器打开 http://127.0.0.1:<port>；摄像头/屏幕捕获需要安全上下文，
#   localhost 算安全上下文，所以本机可以用。
# - 设备凭据来自「演示打卡机」dev_demo_checkin：开机会把它写进控制面数据库（幂等，只覆盖 demo 数据）。
# - 本机自签证书：自动从 Caddy 容器导出 local CA 到 data/caddy-root.crt，用 NODE_EXTRA_CA_CERTS 信任。
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '• %s\n' "$*"; }
ok()  { printf '✓ %s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

PORT=3210
MODE=both
LABEL='室内大厅门'
UID_=DEMO-001
SEED=1
STACK=0
CONTROL_PLANE_URL="${CONTROL_PLANE_URL:-https://localhost:8443}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --port)  PORT=$2; shift 2 ;;
    --mode)  MODE=$2; shift 2 ;;
    --label) LABEL=$2; shift 2 ;;
    --uid)   UID_=$2; shift 2 ;;
    --url)   CONTROL_PLANE_URL=$2; shift 2 ;;
    --no-seed) SEED=0; shift ;;
    --stack) STACK=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "未知参数：$1" ;;
  esac
done

case "$MODE" in both|verify|identify) ;; *) die "--mode 只能是 both / verify / identify" ;; esac
[[ "$PORT" =~ ^[0-9]+$ ]] || die "--port 需要数字"

command -v docker >/dev/null 2>&1 || die "未安装 docker"
COMPOSE=(docker compose -f compose.prod.yaml)

# ---------- 1. 控制面必须先活着 ----------
if ! curl -skf -m 3 "$CONTROL_PLANE_URL/health" >/dev/null 2>&1; then
  if (( STACK )); then
    say "控制面没起来，先启动 docker 栈"
    ./scripts/stack-up.sh
  else
    die "控制面 $CONTROL_PLANE_URL 不可达：先跑 ./scripts/stack-up.sh（或加 --stack 让本脚本代跑）"
  fi
fi
"${COMPOSE[@]}" ps --status running --format '{{.Name}}' | grep -q 'enevts-control-1' \
  || die "enevts-control-1 不在运行中，凭据无法写库：./scripts/stack-up.sh"

# ---------- 2. 自签证书：把 Caddy 本地 CA 导出来给 Node fetch 用 ----------
if [[ "$CONTROL_PLANE_URL" == https://* ]]; then
  if [[ ! -s data/caddy-root.crt ]] || ! openssl x509 -in data/caddy-root.crt -noout >/dev/null 2>&1; then
    docker cp enevts-proxy-1:/data/caddy/pki/authorities/local/root.crt data/caddy-root.crt >/dev/null
    say "已导出 Caddy 本地 CA → data/caddy-root.crt"
  fi
  export NODE_EXTRA_CA_CERTS="$PWD/data/caddy-root.crt"
fi

# ---------- 3. 演示设备凭据（写进控制面 DB，并从容器里带出 token/secret）----------
if (( SEED )) || [[ ! -s data/demo-device.env ]]; then
  say "准备演示设备 dev_demo_checkin（幂等：只覆盖 demo 数据）"
  "${COMPOSE[@]}" exec -T -u 0 control sh -c \
    'rm -rf /tmp/seed && mkdir -p /tmp/seed/node_modules /tmp/seed/data \
     && ln -s /app/.output/server/node_modules/better-sqlite3 /tmp/seed/node_modules/better-sqlite3'
  "${COMPOSE[@]}" cp scripts/seed-demo.mjs control:/tmp/seed/seed-demo.mjs
  "${COMPOSE[@]}" exec -T -u 0 control chown -R node:node /tmp/seed
  "${COMPOSE[@]}" exec -T -w /tmp/seed control node seed-demo.mjs
  "${COMPOSE[@]}" cp control:/tmp/seed/data/demo-device.env data/demo-device.env
  "${COMPOSE[@]}" exec -T -u 0 control rm -rf /tmp/seed
  chmod 600 data/demo-device.env
  ok "演示设备凭据已写入 data/demo-device.env"
fi

set -a
# shellcheck disable=SC1091
. data/demo-device.env
set +a
[[ -n "${DEVICE_TOKEN:-}" && -n "${DEVICE_HMAC_SECRET:-}" ]] \
  || die "data/demo-device.env 缺少 DEVICE_TOKEN/DEVICE_HMAC_SECRET"

# ---------- 4. 起模拟器 ----------
# 设备 meta 里的 faceMode 决定 1:N 能不能用；demo 设备默认没配，both 模式时顺手补上。
if [[ "$MODE" == both ]]; then
  "${COMPOSE[@]}" exec -T control node -e "
    const D=require('/app/.output/server/node_modules/better-sqlite3');
    const d=new D('/app/data/control.db');
    const row=d.prepare(\"select id, meta from devices where public_id='dev_demo_checkin'\").get();
    if(row){ const m=JSON.parse(row.meta||'{}'); if(!m.faceMode){ m.faceMode='both'; d.prepare('update devices set meta=? where id=?').run(JSON.stringify(m), row.id); } }
    d.close();
  " >/dev/null 2>&1 || true
fi

echo
ok "控制面 $CONTROL_PLANE_URL"
ok "设备 $DEVICE_TOKEN 人员 $UID_ 模式 $MODE"
echo "  打开 http://127.0.0.1:$PORT"
echo
echo "  首次还需要：后台给 $UID_ 生成登记码 → 页面「登记」采一张人脸 → 再点「1:1 打卡」。"
echo "  1:N 到后台 /admin/settings →「人脸服务 → 1:N 识别设置」开启（保存即同步两边；环境变量默认 $(grep -q '^FACE_IDENTIFY_ENABLED=true' data/face-control.env && echo 已开启 || echo 未开启)）。"
echo

SIM_PORT="$PORT" SIM_LABEL="$LABEL" SIM_MODE="$MODE" PERSON_UID="$UID_" \
  CONTROL_PLANE_URL="$CONTROL_PLANE_URL" \
  exec node terminal-sim/server.mjs
