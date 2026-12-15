#!/usr/bin/env bash
# enevts 全栈一键启动：4 个容器（proxy → control → face-service → engine），可选 cloudflared。
#
# 本机验证（默认，8080/8443，自签证书）：
#   ./scripts/stack-up.sh
#   → 打开 https://localhost:8443
#
# 生产（Caddy 自动申请证书，需要 80/443 可达）：
#   ./scripts/stack-up.sh --site events.example.com
#   # 或 SITE_ADDRESS=events.example.com ./scripts/stack-up.sh
#
# Cloudflare Tunnel（写入 .env 并自动启用 tunnel profile）：
#   ./scripts/stack-up.sh --token <CLOUDFLARE_TUNNEL_TOKEN>
#   # 或从文件读，避免 token 进 shell 历史：
#   ./scripts/stack-up.sh --token-file /path/to/token.txt
#
# 交互式配置（提示输入站点/管理员/Setup token/Tunnel token，可立即启动）：
#   ./scripts/stack-up.sh --config
#
# 改了代码要重新构建镜像时：
#   ./scripts/stack-up.sh --build
#
# 停止：./scripts/stack-up.sh --down         （保留数据卷）
#       ./scripts/stack-up.sh --down -v      （连数据一起删）
#
# 可选环境变量：HTTP_PORT / HTTPS_PORT / FACE_BURST_MIN_FRAMES / FACE_ENGINE_WORKERS
# --site / --token 会持久化到 .env；SITE_ADDRESS / CLOUDFLARE_TUNNEL_TOKEN 环境变量仍可覆盖。
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '• %s\n' "$*"; }
ok()  { printf '✓ %s\n' "$*"; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

set_env_var() { # key value：更新 .env（不存在则追加），保留文件其余内容
  local key="$1" value="$2" tmp
  tmp=$(mktemp .env.XXXXXX)
  if ! awk -v k="$key" -v v="$value" '
    index($0, k "=") == 1 { print k "=" v; found = 1; next }
    { print }
    END { if (!found) print k "=" v }
  ' .env >"$tmp"; then
    rm -f "$tmp"
    die "写入 .env 失败"
  fi
  chmod 600 "$tmp"
  mv "$tmp" .env
}

get_env_var() { # key：读取 .env 中最后一个同名项
  local key="$1"
  awk -v k="$key" '
    index($0, k "=") == 1 { v = substr($0, length(k) + 2) }
    END { print v }
  ' .env 2>/dev/null || true
}

trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

prompt_env() { # key 说明 [secret]：交互写入 .env
  local key="$1" label="$2" secret="${3:-0}" cur ans
  cur=$(get_env_var "$key")
  if (( secret )); then
    if [[ -n "$cur" ]]; then
      printf '%s：已配置（回车保留，输入 - 清空，直接粘贴新值覆盖）\n' "$label"
    else
      printf '%s：未配置（回车跳过，直接粘贴新值）\n' "$label"
    fi
    IFS= read -rsp '  > ' ans || ans=""
    printf '\n'
  else
    if [[ -n "$cur" ]]; then
      printf '%s（当前：%s）\n' "$label" "$cur"
    else
      printf '%s（当前未设置）\n' "$label"
    fi
    IFS= read -rp '  > 回车保留 / - 清空 / 新值: ' ans || ans=""
  fi
  ans=$(trim "$ans")
  [[ -z "$ans" ]] && return 0
  if [[ "$ans" == "-" ]]; then
    set_env_var "$key" ""
    return 0
  fi
  if [[ "$key" == "SITE_ADDRESS" ]]; then
    ans="${ans#http://}"
    ans="${ans#https://}"
    ans="${ans%/}"
    [[ -n "$ans" ]] || die "站点地址不能为空"
  fi
  set_env_var "$key" "$ans"
}

configure_interactively() {
  local start
  if [[ ! -f .env ]]; then
    [[ -f .env.example ]] || die ".env 与 .env.example 都不存在"
    cp .env.example .env
    chmod 600 .env
    say "已从 .env.example 创建 .env"
  fi
  printf '\n== enevts 交互配置 ==\n'
  printf '回车保留当前值；输入 - 清空。token 类输入不回显。\n\n'
  prompt_env SITE_ADDRESS "站点地址（留空=localhost 本机验证）"
  prompt_env ADMIN_EMAILS "管理员邮箱（逗号分隔）"
  prompt_env SETUP_TOKEN "首次初始化令牌 SETUP_TOKEN（可选）" 1
  prompt_env CLOUDFLARE_TUNNEL_TOKEN "Cloudflare Tunnel token（可选）" 1

  if ! grep -q '^NUXT_APP_SECRET=.\+' .env 2>/dev/null; then
    set_env_var NUXT_APP_SECRET "$(openssl rand -base64 32)"
    say "已生成 NUXT_APP_SECRET"
  fi
  chmod 600 .env
  say "配置已写入 .env"

  IFS= read -rp $'\n现在启动？[Y/n] ' start || start=""
  case "${start:-Y}" in
    [Yy]|[Yy][Ee][Ss]) ;;
    *) say "已保存配置；稍后执行 ./scripts/stack-up.sh 启动"; exit 0 ;;
  esac
}

COMPOSE=(docker compose -f compose.prod.yaml)
BUILD=0
DOWN=0
VOLUMES=0
INTERACTIVE=0
SITE_ARG=""
TOKEN_ARG=""
TOKEN_FILE=""
while (($#)); do
  case "$1" in
    --build) BUILD=1; shift ;;
    --down)  DOWN=1; shift ;;
    -v|--volumes) VOLUMES=1; shift ;;
    --config|--configure|-i|--interactive) INTERACTIVE=1; shift ;;
    --site) [[ $# -ge 2 ]] || die "--site 需要域名"; SITE_ARG="$2"; shift 2 ;;
    --site=*) SITE_ARG="${1#*=}"; shift ;;
    --token) [[ $# -ge 2 ]] || die "--token 需要 token 值"; TOKEN_ARG="$2"; shift 2 ;;
    --token=*) TOKEN_ARG="${1#*=}"; shift ;;
    --token-file) [[ $# -ge 2 ]] || die "--token-file 需要文件路径"; TOKEN_FILE="$2"; shift 2 ;;
    --token-file=*) TOKEN_FILE="${1#*=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

if (( VOLUMES && ! DOWN )); then
  die "-v 只能与 --down 一起使用"
fi
if (( INTERACTIVE )); then
  (( DOWN )) && die "--config 不能与 --down 一起使用"
  if [[ -n "$SITE_ARG" || -n "$TOKEN_ARG" || -n "$TOKEN_FILE" ]]; then
    die "--config 不能与 --site / --token / --token-file 一起使用"
  fi
fi
if [[ -n "$TOKEN_ARG" && -n "$TOKEN_FILE" ]]; then
  die "--token 与 --token-file 只能二选一"
fi

# 交互配置：显式 --config，或缺 .env 且在终端里直接启动。
if (( INTERACTIVE )); then
  configure_interactively
elif (( ! DOWN )) && [[ ! -f .env ]] && [[ -t 0 ]] && [[ -z "$SITE_ARG$TOKEN_ARG$TOKEN_FILE" ]]; then
  say "未找到 .env，进入交互配置"
  configure_interactively
fi

if [[ -n "$TOKEN_ARG" || -n "$TOKEN_FILE" || -n "$SITE_ARG" ]]; then
  [[ -f .env ]] || die ".env 不存在：运行 ./scripts/stack-up.sh --config 交互创建"
fi
if [[ -n "$TOKEN_FILE" ]]; then
  [[ -f "$TOKEN_FILE" ]] || die "--token-file 不存在：$TOKEN_FILE"
  TOKEN_ARG=$(tr -d '[:space:]' <"$TOKEN_FILE")
fi
if [[ -n "$TOKEN_ARG" ]]; then
  [[ -n "${TOKEN_ARG// /}" ]] || die "--token 不能为空"
  set_env_var CLOUDFLARE_TUNNEL_TOKEN "$TOKEN_ARG"
  export CLOUDFLARE_TUNNEL_TOKEN="$TOKEN_ARG"
  say "已把 CLOUDFLARE_TUNNEL_TOKEN 写入 .env"
fi
if [[ -n "$SITE_ARG" ]]; then
  [[ -n "${SITE_ARG// /}" ]] || die "--site 不能为空"
  set_env_var SITE_ADDRESS "$SITE_ARG"
  export SITE_ADDRESS="$SITE_ARG"
  say "已把 SITE_ADDRESS=$SITE_ARG 写入 .env"
fi

command -v docker >/dev/null 2>&1 || die "未安装 docker"
docker compose version >/dev/null 2>&1 || die "需要 docker compose v2（docker compose version）"

# 配了 Cloudflare Tunnel token 才启用 cloudflared（compose profile: tunnel）。
if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]] || grep -q '^CLOUDFLARE_TUNNEL_TOKEN=.\+' .env 2>/dev/null; then
  COMPOSE+=(--profile tunnel)
  say "已启用 Cloudflare Tunnel（CLOUDFLARE_TUNNEL_TOKEN 已配置）"
fi

if (( DOWN )); then
  if (( VOLUMES )); then
    say "停止容器并删除数据卷"
    "${COMPOSE[@]}" down -v
  else
    say "停止容器（数据卷保留，--down -v 才删数据）"
    "${COMPOSE[@]}" down
  fi
  ok "已停止"
  exit 0
fi

# ---------- 1. 控制面 .env ----------
[[ -f .env ]] || die ".env 不存在：运行 ./scripts/stack-up.sh --config 交互创建"
grep -q '^NUXT_APP_SECRET=.\+' .env \
  || die ".env 缺少 NUXT_APP_SECRET（openssl rand -base64 32，或运行 ./scripts/stack-up.sh --config）"

# ---------- 2. 人脸票据/回执密钥 ----------
if [[ ! -f data/face-control.env || ! -f data/face-service.env ]]; then
  say "data/face-*.env 缺失，生成一套人脸密钥"
  command -v node >/dev/null 2>&1 \
    || die "缺少 data/face-*.env，且未安装 Node（生成密钥需要 node；也可从旧机器拷贝这两个文件）"
  node scripts/face-keys.mjs
fi

# ---------- 3. 引擎 token（engine 与 face-service 必须是同一个值）----------
# compose 用 ${FACE_ENGINE_TOKEN:?} 做变量替换，只能从 .env（或被 --env-file 指定的文件）读到；
# 只写 data/face-service.env 不够——那只注入容器，不参与 compose 的变量替换。
if ! grep -q '^FACE_ENGINE_TOKEN=.\+' .env 2>/dev/null; then
  token=$(openssl rand -hex 32)
  if grep -q '^FACE_ENGINE_TOKEN=' .env; then
    sed -i "s|^FACE_ENGINE_TOKEN=.*|FACE_ENGINE_TOKEN=$token|" .env
  else
    printf '\n# face-engine 与 face-service 共用；compose 变量替换靠这一行\nFACE_ENGINE_TOKEN=%s\n' "$token" >> .env
  fi
  say "已把新生成的 FACE_ENGINE_TOKEN 写入 .env"
fi

# SeetaFace6 库/模型已随 face-engine 镜像打包（/opt/seeta），目标机无需 SEETA_DIR。
# 若本地缺 enevts-face-engine:0.2.1 镜像且 face-engine/seeta-assets/ 不存在，
# 构建会在 Dockerfile COPY 处直接失败——按 face-engine/README.md 第 8 节准备资产后重试。

# ---------- 4. 对外地址 ----------
if [[ -z "${SITE_ADDRESS:-}" ]]; then
  SITE_ADDRESS=$(get_env_var SITE_ADDRESS)
fi
export SITE_ADDRESS="${SITE_ADDRESS:-}"
if [[ "${SITE_ADDRESS:-localhost}" == "localhost" ]]; then
  export SITE_ADDRESS=localhost
  export HTTP_PORT="${HTTP_PORT:-8080}"
  export HTTPS_PORT="${HTTPS_PORT:-8443}"
  export FACE_DEVICE_URL="${FACE_DEVICE_URL:-https://localhost:${HTTPS_PORT}/face}"
  base="https://localhost:${HTTPS_PORT}"
  mode="本机验证（自签证书，不影响其它 80/443 服务）"
else
  export SITE_ADDRESS
  export HTTP_PORT="${HTTP_PORT:-80}"
  export HTTPS_PORT="${HTTPS_PORT:-443}"
  export FACE_DEVICE_URL="${FACE_DEVICE_URL:-https://${SITE_ADDRESS}/face}"
  base="https://${SITE_ADDRESS}"
  mode="生产（$SITE_ADDRESS，Caddy 自动申请证书）"
fi

say "模式：$mode"
# ---------- 5. 镜像：默认复用本地镜像，只有缺失或显式 --build 才构建 ----------
images=(enevts-control:latest enevts-face-service:latest enevts-face-engine:0.2.1 enevts-caddy:2.11.9)
missing=0
for img in "${images[@]}"; do
  docker image inspect "$img" >/dev/null 2>&1 || missing=1
done
if (( BUILD )); then
  build_args=(--build)
  say "构建镜像（首次较慢：engine 装 opencv，proxy 用 xcaddy 拉 Go 模块）"
elif (( missing )); then
  build_args=(--build)
  say "本地缺镜像，先构建"
else
  build_args=()
  say "复用本地镜像（改了代码请加 --build）"
fi

if (( ${#build_args[@]} )); then
  # 构建需要能访问 docker.io / registry.npmjs.org / proxy.golang.org；
  # 本机若配了不可用的 registry-mirrors 会直接失败，这里提前提示。
  mirror=$(docker info --format '{{json .RegistryConfig.Mirrors}}' 2>/dev/null || echo '[]')
  [[ "$mirror" == "[]" ]] || say "注意：当前 registry-mirrors=$mirror，不可达会让构建失败（改 /etc/docker/daemon.json）"
fi

"${COMPOSE[@]}" up -d "${build_args[@]}"

# ---------- 6. 等待健康 ----------
wait_http() { # url timeout_sec
  local url=$1 deadline=$((SECONDS + $2))
  until curl -skf -m 3 "$url" >/dev/null 2>&1; do
    (( SECONDS < deadline )) || return 1
    sleep 2
  done
}

wait_http "$base/health" 180      || die "控制面 /health 未就绪：${COMPOSE[*]} logs --tail=50 control"
ok "控制面 /health"
wait_http "$base/face/health" 180 || die "人脸服务 /face/health 未就绪：${COMPOSE[*]} logs --tail=50 face-service"
ok "人脸服务 /face/health"

engine_json=$("${COMPOSE[@]}" exec -T engine python3 -c \
  "import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:3200/healthz',timeout=3).read().decode())" 2>/dev/null) \
  || die "引擎 /healthz 不可达：${COMPOSE[*]} logs --tail=50 engine"
[[ "$engine_json" == *'"mock":false'* ]] \
  || die "引擎不是真实 seeta（或未就绪）：$engine_json"
ok "真实引擎 seeta 就绪（mock:false, dim=1024）"

# ---------- 7. 收尾 ----------
"${COMPOSE[@]}" ps

setup_state=$(curl -sk -m 5 "$base/api/auth/setup/status" || true)
echo
echo "完成："
echo "  入口          $base"
echo "  人脸健康      $base/face/health"
if [[ "$setup_state" == *'"available":true'* ]]; then
  echo "  初始化管理员  $base/setup   ← 现在还没有用户，去这里建第一个管理员"
else
  echo "  登录          $base/login   （已有管理员）"
fi
echo
echo "常用命令："
echo "  ${COMPOSE[*]} logs -f control        # 跟控制面日志"
echo "  ${COMPOSE[*]} ps"
echo "  ./scripts/stack-up.sh --down          # 停容器，保留数据卷"
echo
echo "假打卡机（terminal-sim）："
echo "  ./scripts/sim-up.sh            # 自动写演示设备 + 导出自签 CA，然后开 http://127.0.0.1:3210"
echo "  ./scripts/sim-up.sh --port 3211 --mode verify --label '室外门'"
