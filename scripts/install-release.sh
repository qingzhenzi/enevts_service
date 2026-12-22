#!/usr/bin/env bash
# enevts 离线安装包安装脚本（在目标机上运行，scripts/package-release.sh 打包时拷为 install.sh）。
#
# 做的事：环境检测+预检（架构/AVX2、Docker 缺了在 Debian/Ubuntu 自动安装、系统工具、磁盘/内存、
#         端口、域名解析、外网连通）→ 引导选择部署方式（本机验证 / 网关直连 / Cloudflare Tunnel）→
#         docker load 镜像 → 生成人脸密钥（缺 Node 时借控制面镜像里的 node）→
#         生成 .env 秘密（NUXT_APP_SECRET / SETUP_TOKEN）→ 交给 scripts/stack-up.sh 启动。
# 无 --mode/--site 参数且在交互终端时，走三步向导：1) 部署方式 2) 账号与初始化令牌 3) 可选集成，
# 最后打印配置摘要确认（可返回修改/取消，取消在真正安装前退出、不写入任何东西）。
#
# 用法：
#   ./install.sh --site events.example.com            # 生产直连（80/443，域名需解析到本机）
#   ./install.sh --mode production --site events.example.com
#   ./install.sh --mode local                         # 本机验证（localhost:8443，自签）
#   ./install.sh --mode tunnel --site events.example.com --token-file /path/to/token.txt
#   ./install.sh --mode http     # 默认：本机明文 HTTP(127.0.0.1:8080)，自行设置代理/网关终结 TLS（不加参交互时菜单第 1 项）
#   ./install.sh --mode local    # 本地 HTTPS 自签(localhost:8443)，浏览器直连摄像头时才需要
#
# 可选：--skip-load 已 docker load 过时跳过镜像导入；--setup-token <值> 指定初始化令牌；
#       --skip-docker-install 不自动安装 Docker/系统工具（缺失时报错退出）；
#       --check-only 只检测环境（架构/AVX2/Docker/compose/daemon/系统工具）并报告，不安装不启动。
# 前置：Linux x86_64 + CPU 支持 AVX2。Docker 可自动安装仅限 Debian/Ubuntu(apt 系)，其它发行版按提示手动装。
set -euo pipefail

cd "$(dirname "$0")"

say() { printf '• %s\n' "$*"; }
ok()  { printf '✓ %s\n' "$*"; }
warn() { printf '  ! %s\n' "$*" >&2; }
die() { printf '✗ %s\n' "$*" >&2; exit 1; }

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

ORIG_ARGS=("$@")
MODE=""
SITE=""
TOKEN_FILE=""
SKIP_LOAD=0
SKIP_DOCKER_INSTALL=0
CHECK_ONLY=0
SETUP_TOKEN_ARG=""
GUIDE_ADMIN_EMAILS=""
GUIDE_TUNNEL_TOKEN=""
GUIDE_SETUP_TOKEN_MODE=""
GUIDE_SETUP_TOKEN_VALUE=""
GUIDE_MS_CLIENT_ID=""
GUIDE_MS_CLIENT_SECRET=""
GUIDE_MS_TENANT=""
while (($#)); do
  case "$1" in
    --mode) [[ $# -ge 2 ]] || die "--mode 需要 local / production / tunnel"; MODE="$2"; shift 2 ;;
    --mode=*) MODE="${1#*=}"; shift ;;
    --site) [[ $# -ge 2 ]] || die "--site 需要域名"; SITE="$2"; shift 2 ;;
    --site=*) SITE="${1#*=}"; shift ;;
    --token-file) [[ $# -ge 2 ]] || die "--token-file 需要路径"; TOKEN_FILE="$2"; shift 2 ;;
    --token-file=*) TOKEN_FILE="${1#*=}"; shift ;;
    --setup-token) [[ $# -ge 2 ]] || die "--setup-token 需要值"; SETUP_TOKEN_ARG="$2"; shift 2 ;;
    --setup-token=*) SETUP_TOKEN_ARG="${1#*=}"; shift ;;
    --skip-load) SKIP_LOAD=1; shift ;;
    --skip-docker-install) SKIP_DOCKER_INSTALL=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

set_env_var() { # key value：更新 .env（不存在则追加）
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

get_env_var() {
  awk -v k="$1" '
    index($0, k "=") == 1 { v = substr($0, length(k) + 2) }
    END { print v }
  ' .env 2>/dev/null || true
}

# ---------- 1. 环境检测（含 Docker 自动安装，Debian/Ubuntu） ----------
SUDO=()
if [[ "$(id -u)" -ne 0 ]]; then
  command -v sudo >/dev/null 2>&1 && SUDO=(sudo)
fi

check_docker() { # 只报告不动作；返回是否可直接用 docker 命令（守护进程可达）
  local ok_flag=1
  if ! command -v docker >/dev/null 2>&1; then
    say "docker：未安装"; ok_flag=0
  elif ! docker compose version >/dev/null 2>&1; then
    say "docker：已安装，但缺 compose v2 插件"; ok_flag=0
  elif ! docker info >/dev/null 2>&1; then
    say "docker：已安装，但守护进程不可达（未启动/无权限）"; ok_flag=0
  else
    say "docker：$(docker --version 2>/dev/null | head -1)；$(docker compose version 2>/dev/null | head -1)"
  fi
  return $((1 - ok_flag))
}

install_docker_apt() { # Debian/Ubuntu：Docker 官方 apt 源
  local distro_id="" codename=""
  if [[ -r /etc/os-release ]]; then
    distro_id=$(. /etc/os-release && printf '%s' "${ID:-}")
    codename=$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")
  fi
  case "$distro_id" in
    ubuntu|debian) ;;
    *) die "当前系统（ID=${distro_id:-unknown}）不支持自动安装 Docker；请手动安装 Docker Engine + Compose v2 后重跑：https://docs.docker.com/engine/install/" ;;
  esac
  [[ -n "$codename" ]] || die "无法识别发行版代号（VERSION_CODENAME），请手动安装 Docker"
  (( ${#SUDO[@]} )) || [[ "$(id -u)" -eq 0 ]] || die "安装 Docker 需要 root 或 sudo，当前用户两者都没有"
  say "自动安装 Docker（官方 apt 源，$distro_id $codename）…"
  export DEBIAN_FRONTEND=noninteractive
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update -y
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y ca-certificates curl gnupg
  "${SUDO[@]}" install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/$distro_id/gpg" | "${SUDO[@]}" gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "$distro_id" "$codename" | "${SUDO[@]}" tee /etc/apt/sources.list.d/docker.list >/dev/null
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update -y
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  if [[ "$(id -u)" -ne 0 ]]; then
    "${SUDO[@]}" usermod -aG docker "$(id -un)" || true
  fi
  ok "Docker 已安装"
}

install_compose_plugin() {
  command -v apt-get >/dev/null 2>&1 || die "缺 docker compose v2，且非 apt 系系统无法自动补装，请手动安装"
  export DEBIAN_FRONTEND=noninteractive
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update -y
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y docker-compose-plugin \
    || "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y docker-compose-v2
}

ensure_docker() {
  if ! command -v docker >/dev/null 2>&1; then
    if (( SKIP_DOCKER_INSTALL )); then
      die "未安装 docker（--skip-docker-install：不自动安装）。手动装好 Docker Engine + Compose v2 后重跑"
    fi
    install_docker_apt
  fi
  # 守护进程：未跑就拉起来（systemd 或 service 命令）
  if ! docker info >/dev/null 2>&1; then
    say "拉起 docker 守护进程…"
    if command -v systemctl >/dev/null 2>&1; then
      "${SUDO[@]}" systemctl enable --now docker 2>/dev/null || true
    fi
    if ! docker info >/dev/null 2>&1 && command -v service >/dev/null 2>&1; then
      "${SUDO[@]}" service docker start 2>/dev/null || true
    fi
    local i
    for ((i = 0; i < 15; i++)); do
      docker info >/dev/null 2>&1 && break
      sleep 2
    done
  fi
  # 当前用户不在 docker 组（刚装好/刚 usermod）时，用 sg 换组重跑一次本脚本
  if ! docker info >/dev/null 2>&1 && [[ "$(id -u)" -ne 0 ]] && [[ -z "${INSTALL_DOCKER_REEXEC:-}" ]] \
     && command -v sg >/dev/null 2>&1 && id -nG | grep -qw docker; then
    say "当前会话不在 docker 组，用 sg 换组重新执行安装…"
    export INSTALL_DOCKER_REEXEC=1
    exec sg docker -c "$(printf '%q ' "$0" "${ORIG_ARGS[@]}")"
  fi
  docker info >/dev/null 2>&1 \
    || die "docker 守护进程不可达（未启动或当前用户无权限）：先确认 systemctl status docker；如刚装好请重新登录后重跑"
  # compose v2 插件
  if ! docker compose version >/dev/null 2>&1; then
    if (( SKIP_DOCKER_INSTALL )); then
      die "docker 已安装但缺 compose v2 插件（--skip-docker-install：不自动安装）"
    fi
    say "补装 docker compose v2 插件…"
    install_compose_plugin
    docker compose version >/dev/null 2>&1 || die "docker compose v2 仍不可用，请手动安装 docker-compose-plugin"
  fi
}

# ---------- 工具 / 预检 / 引导选择部署方式 ----------
trim() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

normalize_site() {
  local v="$1"
  v="${v#http://}"
  v="${v#https://}"
  v="${v%/}"
  printf '%s' "$v"
}

missing_tools() {
  local t
  for t in curl openssl awk tar gzip; do
    command -v "$t" >/dev/null 2>&1 || printf '%s\n' "$t"
  done
}

ensure_tools() {
  local missing
  missing=$(missing_tools)
  [[ -z "$missing" ]] && return 0
  say "缺少系统工具：$(printf '%s' "$missing" | tr '\n' ' ')"
  if (( SKIP_DOCKER_INSTALL )); then
    die "缺少：$missing（--skip-docker-install 不自动安装；Debian/Ubuntu 可执行 sudo apt-get install -y curl openssl）"
  fi
  command -v apt-get >/dev/null 2>&1 || die "缺少：$missing，且非 apt 系统无法自动安装，请手动安装后重跑"
  say "自动补装系统工具…"
  export DEBIAN_FRONTEND=noninteractive
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 update -y
  "${SUDO[@]}" apt-get -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30 -o Acquire::Retries=2 install -y curl ca-certificates openssl
  missing=$(missing_tools)
  [[ -z "$missing" ]] || die "补装后仍缺少：$missing"
  ok "系统工具已补齐（curl/openssl）"
}

port_in_use() { # port；返回 0=被占用 1=空闲 2=无法检测
  local port="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -ltn 2>/dev/null | grep -qE ":${port}[[:space:]]"
    return $?
  fi
  if command -v python3 >/dev/null 2>&1; then
    python3 - "$port" <<'PY'
import socket, sys, errno
port = int(sys.argv[1])
s = socket.socket()
s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
try:
    s.bind(("0.0.0.0", port))
except OSError as e:
    sys.exit(0 if e.errno == errno.EADDRINUSE else 2)
sys.exit(1)
PY
    return $?
  fi
  return 2
}

check_port_free() { # port label
  local rc=0
  port_in_use "$1" || rc=$?
  case "$rc" in
    0) warn "端口 $1（$2）已被占用，启动前请先停掉占用进程" ;;
    1) ok "端口 $1（$2）空闲" ;;
    *) warn "无法检测端口 $1（$2）是否空闲（缺 ss/python3），启动时若失败请排查" ;;
  esac
}

dns_resolves() {
  getent hosts "$1" >/dev/null 2>&1 && return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import socket,sys; socket.gethostbyname(sys.argv[1])' "$1" >/dev/null 2>&1
    return $?
  fi
  return 1
}

generic_preflight() {
  echo "== 环境预检 =="
  local avail_kb mem_kb
  avail_kb=$(df -Pk . 2>/dev/null | awk 'NR==2{print $4}')
  if [[ "$avail_kb" =~ ^[0-9]+$ ]]; then
    if (( avail_kb < 3145728 )); then
      die "安装目录可用空间不足 3GB（约 $((avail_kb / 1024))MB）：镜像导入约需 2-3GB，另需预留数据卷/日志增长，请清理磁盘或换目录重跑"
    elif (( avail_kb < 10485760 )); then
      warn "安装目录可用空间约 $((avail_kb / 1024))MB，建议至少预留 10GB（镜像+数据+日志）"
    else
      ok "磁盘可用约 $((avail_kb / 1024))MB"
    fi
  else
    warn "无法检测磁盘空间"
  fi
  if [[ -r /proc/meminfo ]]; then
    mem_kb=$(awk '/MemAvailable/{print $2}' /proc/meminfo)
    [[ -n "$mem_kb" ]] || mem_kb=$(awk '/MemTotal/{print $2}' /proc/meminfo)
    if [[ "$mem_kb" =~ ^[0-9]+$ ]]; then
      if (( mem_kb < 1048576 )); then
        die "可用内存不足 1GB（约 $((mem_kb / 1024))MB），无法运行人脸引擎，请至少准备 2GB（推荐 4GB 以上）"
      elif (( mem_kb < 2097152 )); then
        warn "可用内存约 $((mem_kb / 1024))MB，偏小（推荐 4GB 以上）"
      else
        ok "可用内存约 $((mem_kb / 1024))MB"
      fi
    fi
  fi
}

mode_preflight() {
  case "$MODE" in
    http)
      say "部署方式：本机 HTTP（默认，http://127.0.0.1:8080 明文，仅回环；由你自行设置的代理/网关终结 TLS 后指向这里）"
      check_port_free 8080 "本机 HTTP"
      ;;
    local)
      say "部署方式：本机验证（https://localhost:8443，仅监听 127.0.0.1）"
      check_port_free 8080 "本机验证 HTTP"
      check_port_free 8443 "本机验证 HTTPS"
      ;;
    production)
      say "部署方式：网关服务器直连（https://$SITE，Caddy 在 80/443 监听并自动申请证书）"
      check_port_free 80 "网关 HTTP"
      check_port_free 443 "网关 HTTPS"
      if dns_resolves "$SITE"; then
        ok "域名 $SITE 可以解析"
      else
        warn "域名 $SITE 暂时解析不到：申请证书前请把 A 记录指向本机公网 IP（或经你的网关转发到本机）"
      fi
      if curl -sk -m 5 -o /dev/null https://acme-v02.api.letsencrypt.org/directory 2>/dev/null; then
        ok "可达 Let's Encrypt（HTTPS 证书可自动申请）"
      else
        warn "连不上 Let's Encrypt：证书自动申请会失败，请确认本机能访问外网（或改用网关终结 TLS）"
      fi
      ;;
    tunnel)
      say "部署方式：Cloudflare Tunnel（https://$SITE 经 cloudflared 隧道进入，本机不开放公网端口）"
      check_port_free 8080 "隧道回环 HTTP"
      if dns_resolves "$SITE"; then
        ok "域名 $SITE 可以解析"
      else
        warn "域名 $SITE 暂时解析不到：tunnel 模式要求域名托管在 Cloudflare 并已建好隧道 Public Hostname"
      fi
      if dns_resolves region1.v2.argotunnel.com; then
        ok "可达 Cloudflare Tunnel 边缘（cloudflared 出网条件基本满足）"
      else
        warn "解析不到 region1.v2.argotunnel.com：cloudflared 需要能出网连 Cloudflare 边缘（TCP 7844）"
      fi
      ;;
  esac
}

valid_site() {
  [[ -n "$1" && "$1" != "localhost" && "$1" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$ ]]
}

valid_email_list() { # 逗号分隔邮箱列表，逐个校验格式
  local list="$1" item
  local IFS=','
  for item in $list; do
    item=$(trim "$item")
    [[ "$item" =~ ^[^@[:space:],]+@[^@[:space:],]+\.[^@[:space:],]+$ ]] || return 1
  done
  return 0
}

print_wizard_summary() {
  local entry=""
  case "$MODE" in
    http) entry="http://localhost:8080（经你的代理/网关对外）" ;;
    local) entry="https://localhost:8443" ;;
    production|tunnel) entry="https://$SITE" ;;
  esac
  echo
  echo "== 配置摘要（确认前可返回修改）=="
  printf '  部署方式    %s\n' "$MODE"
  printf '  站点        %s\n' "$SITE"
  printf '  入口        %s\n' "$entry"
  printf '  管理员邮箱  %s\n' "${GUIDE_ADMIN_EMAILS:-（未填，可稍后在后台设置）}"
  case "$GUIDE_SETUP_TOKEN_MODE" in
    auto) printf '  SETUP_TOKEN 自动生成（安装时打印并保存，不在此回显）\n' ;;
    manual) printf '  SETUP_TOKEN 已设置（手动输入，不回显）\n' ;;
    skip) printf '  SETUP_TOKEN 未设置\n' ;;
    *) printf '  SETUP_TOKEN 自动生成（安装时打印并保存）\n' ;;
  esac
  if [[ -n "$GUIDE_MS_CLIENT_ID" ]]; then
    printf '  微软登录    已配置（Tenant：%s）\n' "${GUIDE_MS_TENANT:-common}"
  else
    printf '  微软登录    未配置（可用邮箱+密码登录）\n'
  fi
  if [[ "$MODE" == "tunnel" ]]; then
    printf '  Tunnel      token 已设置（不回显）\n'
  fi
  if [[ "$GUIDE_SETUP_TOKEN_MODE" == "skip" && ( "$MODE" == "production" || "$MODE" == "tunnel" ) ]]; then
    warn "公网模式未设置 SETUP_TOKEN：users 表为空时任何人都能在 /setup 抢注第一个管理员，强烈建议自动生成"
  fi
  if [[ ( "$MODE" == "production" || "$MODE" == "tunnel" ) ]] && ! dns_resolves "$SITE"; then
    warn "域名 $SITE 目前解析不到：安装后、正式对外前请确保解析已生效（ip 指向本机或经网关接入）"
  fi
}

prompt_site() { # 设置全局 SITE（循环直到合法或输入结束）
  while true; do
    printf '站点域名（如 events.example.com，不要带 http://）: '
    IFS= read -r SITE || die "未输入域名，已取消"
    SITE=$(normalize_site "$(trim "$SITE")")
    valid_site "$SITE" && break
    echo "  域名无效（不能为空、不能是 localhost、不能带空格或路径），重输："
  done
}

select_deploy_mode_interactive() {
  local ans="" confirm_ans=""
  GUIDE_ADMIN_EMAILS=""; GUIDE_TUNNEL_TOKEN=""
  GUIDE_SETUP_TOKEN_MODE=""; GUIDE_SETUP_TOKEN_VALUE=""
  GUIDE_MS_CLIENT_ID=""; GUIDE_MS_CLIENT_SECRET=""; GUIDE_MS_TENANT=""
  echo
  echo "== 第 1/3 步：选择部署方式（均为本机部署）=="
  echo " 1) 本机 HTTP + 自行设置代理（默认）：服务只在 127.0.0.1:8080 提供明文 HTTP、不内置 HTTPS，"
  echo "    由你的网关/代理终结 TLS 后转发到 http://127.0.0.1:8080"
  echo " 2) 网关服务器直连 HTTPS：你自行配置网关——域名解析到本机公网 IP（或你的网关反代到本机）"
  echo "    并放行 80/443；本机 Caddy 在 80/443 对外提供 HTTPS 并自动申请证书（需要给网关出证书认证时用这档）"
  echo " 3) Cloudflare Tunnel：不开放公网端口、域名无需解析到本机；需你在 Cloudflare 控制台"
  echo "    创建隧道并把 Public Hostname 指向 http://proxy:80，然后把隧道 token 粘贴给我"
  echo " 4) 本机 HTTPS 自签：localhost:8443，仅浏览器直连摄像头且不用网关时才需要（默认不选）"
  printf '请选择 [1]: '
  IFS= read -r ans || ans=""
  ans=$(trim "$ans")
  [[ -z "$ans" ]] && ans="1"
  case "$ans" in
    1)
      MODE=http; SITE="localhost"
      echo "  自行设置的代理/网关请指向：http://127.0.0.1:8080（在网关侧终结 TLS，再转发进来）"
      ;;
    4)
      MODE=local; SITE="localhost"
      echo "  自签 HTTPS 模式：浏览器需手动信任 Caddy 本地 CA 证书"
      ;;
    2)
      MODE=production
      prompt_site
      echo "  网关侧清单：① 域名 A 记录指向本机公网 IP（或经你的网关转发到本机 80/443）"
      echo "              ② 云防火墙/安全组放行 80、443  ③ 终端能打开 https://$SITE"
      ;;
    3)
      MODE=tunnel
      prompt_site
      echo "  Cloudflare 侧清单：① 域名已托管在 Cloudflare  ② Zero Trust → Networks → Tunnels 创建隧道"
      echo "                      ③ Public Hostname 加一条：$SITE → Service http://proxy:80  ④ 复制 connector 的 token"
      while [[ -z "$GUIDE_TUNNEL_TOKEN" ]]; do
        printf 'Tunnel token（输入不回显）: '
        IFS= read -rsp '' GUIDE_TUNNEL_TOKEN || GUIDE_TUNNEL_TOKEN=""
        printf '\n'
        [[ -n "$GUIDE_TUNNEL_TOKEN" ]] || die "未提供 Tunnel token，已取消（之后也可用 --token-file <文件> 方式启动）"
      done
      ;;
    *) die "无效选择：$ans（请输入 1 / 2 / 3 / 4）" ;;
  esac
  echo
  echo "== 第 2/3 步：账号与初始化 =="
  while true; do
    printf '管理员邮箱 ADMIN_EMAILS（逗号分隔，可留空回车跳过）: '
    IFS= read -r GUIDE_ADMIN_EMAILS || GUIDE_ADMIN_EMAILS=""
    GUIDE_ADMIN_EMAILS=$(trim "$GUIDE_ADMIN_EMAILS")
    [[ -z "$GUIDE_ADMIN_EMAILS" ]] && break
    valid_email_list "$GUIDE_ADMIN_EMAILS" && break
    echo "  邮箱格式不正确，请检查后重输（或留空跳过）："
  done
  echo "SETUP_TOKEN：首次访问 /setup 创建第一个管理员时校验的一次性令牌（创建成功后入口关闭）。"
  echo "  1) 自动生成随机令牌【推荐】（安装时打印，并存 data/setup-token.txt）"
  echo "  2) 手动输入（至少 16 位）"
  echo "  3) 不设置（仅本机验证可接受；公网模式可能被抢注）"
  while true; do
    printf '请选择 [1]: '
    IFS= read -r ans || ans=""
    ans=$(trim "${ans:-1}")
    case "$ans" in
      1) GUIDE_SETUP_TOKEN_MODE=auto; break ;;
      2)
        while [[ ${#GUIDE_SETUP_TOKEN_VALUE} -lt 16 ]]; do
          printf '  SETUP_TOKEN（输入不回显，至少 16 位）: '
          IFS= read -rsp '' GUIDE_SETUP_TOKEN_VALUE || GUIDE_SETUP_TOKEN_VALUE=""
          printf '\n'
          [[ ${#GUIDE_SETUP_TOKEN_VALUE} -ge 16 ]] || echo "  太短：至少 16 位，重输："
        done
        GUIDE_SETUP_TOKEN_MODE=manual; break ;;
      3) GUIDE_SETUP_TOKEN_MODE=skip; break ;;
      *) echo "  无效选择，请输入 1 / 2 / 3" ;;
    esac
  done
  echo
  echo "== 第 3/3 步：可选集成 =="
  printf '配置微软 OAuth 登录？（可留空跳过：输入 y 配置，直接回车跳过）[y/N]: '
  IFS= read -r ans || ans=""
  ans=$(trim "$ans")
  if [[ "$ans" == "y" || "$ans" == "yes" ]]; then
    while [[ -z "$GUIDE_MS_CLIENT_ID" ]]; do
      printf '  Microsoft Client ID: '
      IFS= read -r GUIDE_MS_CLIENT_ID || GUIDE_MS_CLIENT_ID=""
      GUIDE_MS_CLIENT_ID=$(trim "$GUIDE_MS_CLIENT_ID")
    done
    while [[ -z "$GUIDE_MS_CLIENT_SECRET" ]]; do
      printf '  Microsoft Client Secret（不回显）: '
      IFS= read -rsp '' GUIDE_MS_CLIENT_SECRET || GUIDE_MS_CLIENT_SECRET=""
      printf '\n'
    done
    printf '  Tenant（组织/目录 ID；留空用 common）: '
    IFS= read -r GUIDE_MS_TENANT || GUIDE_MS_TENANT=""
    GUIDE_MS_TENANT=$(trim "${GUIDE_MS_TENANT:-common}")
    echo "  回调地址（Azure 应用注册里要填）：$(case "$MODE" in local) echo 'https://localhost:8443/auth/microsoft';; http) echo 'http://localhost:8080/auth/microsoft';; *) echo "https://$SITE/auth/microsoft";; esac)"
  fi
  # 摘要确认：可返回重配（循环），也可取消（此时尚未下载/写入任何东西）
  while true; do
    print_wizard_summary
    printf '\n请选择：1) 确认并开始安装  2) 返回重新配置  3) 取消退出 [1]: '
    IFS= read -r confirm_ans || confirm_ans=""
    confirm_ans=$(trim "${confirm_ans:-1}")
    case "$confirm_ans" in
      1) echo "已选择部署方式：$MODE${SITE:+，站点 $SITE}"; return 0 ;;
      2) select_deploy_mode_interactive; return 0 ;;
      3) echo "已取消，未做任何更改（尚未开始安装）"; exit 0 ;;
      *) echo "  无效选择，请输入 1 / 2 / 3" ;;
    esac
  done
}

resolve_deploy_mode() {
  if [[ -n "$MODE" ]]; then
    return 0
  fi
  if [[ -n "$SITE" ]]; then
    MODE=production
    return 0
  fi
  if [[ -t 0 || "${ENEVTS_INSTALL_FORCE_INTERACTIVE:-}" == "1" ]]; then
    select_deploy_mode_interactive
  else
    MODE=http; SITE="localhost"
    say "非交互环境且未指定部署方式，默认本机 HTTP（--mode http，自行设置代理指向 127.0.0.1:8080）；HTTPS 请加 --mode production --site <域名>，隧道请加 --mode tunnel --site <域名> --token-file <文件>"
  fi
}

case "$(uname -m)" in
  x86_64|amd64) ;;
  *) die "只支持 Linux x86_64（镜像与 SeetaFace6 库都是 amd64），当前 $(uname -m)" ;;
esac
if [[ -r /proc/cpuinfo ]] && ! grep -qm1 'avx2' /proc/cpuinfo; then
  die "CPU 不支持 AVX2（libtennis_haswell.so 必需），请换一台带 AVX2 的 x86_64 机器"
fi
ok "架构检查通过（Linux x86_64 / AVX2）"

if (( CHECK_ONLY )); then
  tools_missing=$(missing_tools)
  if [[ -n "$tools_missing" ]]; then
    say "系统工具缺失：$(printf '%s' "$tools_missing" | tr '\n' ' ')"
  fi
  if check_docker && [[ -z "$tools_missing" ]]; then
    ok "环境就绪：docker + compose v2 + daemon + 系统工具均可用"
    exit 0
  fi
  die "环境不完整（见上）。正式安装时删掉 --check-only 即可自动安装 Docker 与系统工具（Debian/Ubuntu；其它系统请手动补齐）"
fi
ensure_tools
ensure_docker
ok "Docker 就绪"

# 引导选择部署方式（已有 --mode/--site 时跳过），并做磁盘/内存/端口/域名/外网预检（只警告、不阻断，磁盘/内存不足才停）
resolve_deploy_mode
generic_preflight
mode_preflight

# ---------- 2. 导入镜像 ----------
if (( SKIP_LOAD )); then
  say "跳过镜像导入（--skip-load）"
else
  [[ -f images.tar.gz ]] || die "images.tar.gz 不存在：安装包不完整，请重新打包"
  say "导入镜像（约 1-2 分钟）…"
  gunzip -c images.tar.gz | docker load >/dev/null
  ok "镜像导入完成"
fi

# ---------- 3. 人脸密钥 ----------
mkdir -p data
if [[ ! -f data/face-control.env || ! -f data/face-service.env ]]; then
  say "生成人脸票据/回执/主密钥…"
  if command -v node >/dev/null 2>&1; then
    node scripts/face-keys.mjs
  else
    say "本机无 Node，借控制面镜像里的 node 生成密钥"
    docker run --rm --entrypoint node -u "$(id -u):$(id -g)" \
      -v "$PWD/scripts/face-keys.mjs:/tmp/face-keys.mjs:ro" \
      -v "$PWD/data:/work/data" \
      enevts-control:latest /tmp/face-keys.mjs --out /work/data/face-keys.env
  fi
  rm -f data/face-keys.env # 完整参考文件含两边私钥，stack-up 不用它，生成后立即删
  ok "人脸密钥已生成（data/face-*.env，权限 600）"
fi

# ---------- 4. .env ----------
if [[ ! -f .env ]]; then
  [[ -f .env.example ]] || die ".env.example 不存在：安装包不完整"
  cp .env.example .env
  chmod 600 .env
  say "已从 .env.example 创建 .env"
fi
if ! grep -q '^NUXT_APP_SECRET=.\+' .env; then
  set_env_var NUXT_APP_SECRET "$(openssl rand -base64 32 | tr -d '\n')"
  ok "已生成 NUXT_APP_SECRET（请备份 .env，丢失后登录态与设备凭据失效）"
fi
if [[ -n "$GUIDE_ADMIN_EMAILS" ]]; then
  set_env_var ADMIN_EMAILS "$GUIDE_ADMIN_EMAILS"
  ok "已写入 ADMIN_EMAILS 到 .env"
fi
if [[ -n "$GUIDE_TUNNEL_TOKEN" ]]; then
  set_env_var CLOUDFLARE_TUNNEL_TOKEN "$GUIDE_TUNNEL_TOKEN"
  ok "已写入 Cloudflare Tunnel token 到 .env（权限 600）"
fi
if [[ -n "$GUIDE_MS_CLIENT_ID" ]]; then
  set_env_var NUXT_OAUTH_MICROSOFT_CLIENT_ID "$GUIDE_MS_CLIENT_ID"
  set_env_var NUXT_OAUTH_MICROSOFT_CLIENT_SECRET "$GUIDE_MS_CLIENT_SECRET"
  set_env_var NUXT_OAUTH_MICROSOFT_TENANT "${GUIDE_MS_TENANT:-common}"
  ok "已写入微软登录配置到 .env（权限 600）"
fi
if [[ "$GUIDE_SETUP_TOKEN_MODE" == "manual" && -n "$GUIDE_SETUP_TOKEN_VALUE" ]]; then
  set_env_var SETUP_TOKEN "$GUIDE_SETUP_TOKEN_VALUE"
  ok "已写入手动设置的 SETUP_TOKEN 到 .env"
elif [[ "$GUIDE_SETUP_TOKEN_MODE" == "skip" ]]; then
  warn "按你的选择未设置 SETUP_TOKEN；users 表为空时 /setup 可被直接访问，公网模式请尽快在后台设置页补上管理员后改密"
fi
if [[ -n "$SETUP_TOKEN_ARG" ]]; then
  set_env_var SETUP_TOKEN "$SETUP_TOKEN_ARG"
fi
if [[ -z "$(get_env_var SETUP_TOKEN)" && "$GUIDE_SETUP_TOKEN_MODE" != "skip" ]]; then
  token=$(openssl rand -hex 24)
  set_env_var SETUP_TOKEN "$token"
  printf '%s\n' "$token" >data/setup-token.txt
  chmod 600 data/setup-token.txt
  echo
  echo "  ★ 首次初始化令牌 SETUP_TOKEN（已写入 .env，同时存 data/setup-token.txt）："
  echo "    $token"
  echo "    打开站点 /setup 创建第一个管理员时需要它；创建成功后请删除该文件。"
fi

# ---------- 5. 交给 stack-up 启动 ----------
if [[ -z "$MODE" ]]; then
  if [[ -n "$SITE" ]]; then MODE=production; else MODE=http; fi
fi
args=(--mode "$MODE")
if [[ "$MODE" != "local" && "$MODE" != "http" ]]; then
  [[ -n "$SITE" ]] || die "$MODE 模式需要 --site 域名"
  args+=(--site "$SITE")
fi
if [[ -n "$TOKEN_FILE" ]]; then
  args+=(--token-file "$TOKEN_FILE")
fi

echo
ok "启动 enevts（模式 $MODE${SITE:+，站点 $SITE}）…"
exec ./scripts/stack-up.sh "${args[@]}"
