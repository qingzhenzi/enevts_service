#!/usr/bin/env bash
# enevts 全栈一键启动：4 个容器（proxy → control → face-service → engine），可选 cloudflared。
#
# 本机验证（默认，明文 HTTP，只监听 127.0.0.1:8080，自行设置代理/网关时把网关反代指向它）：
#   ./scripts/stack-up.sh
#   → 打开 http://localhost:8080
#   不内置 HTTPS 是默认选择：TLS 交给你的网关终结；只有确实需要本机出证书
#   （如给网关做 HTTPS 认证转发、或浏览器直连摄像头）才用 --mode local/production 的 HTTPS。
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
# 部署入口模式（也可以直接在 --config 里选择）：
#   ./scripts/stack-up.sh --mode http                    # 本机 HTTP（默认），自行设置代理指向 127.0.0.1:8080
#   ./scripts/stack-up.sh --mode local                   # 本机 HTTPS 自签（localhost:8443）
#   ./scripts/stack-up.sh --mode production --site events.example.com
#   ./scripts/stack-up.sh --mode tunnel --site events.example.com --token-file /path/to/token.txt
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

INPUT_EOF=0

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

normalize_site() {
  local v="$1"
  v="${v#http://}"
  v="${v#https://}"
  v="${v%/}"
  printf '%s' "$v"
}

apply_deploy_mode() { # http | local | production | tunnel：写入模式对应的端口/监听地址/Caddy 协议
  local mode="$1"
  case "$mode" in
    local)
      set_env_var DEPLOY_MODE local
      set_env_var SITE_ADDRESS localhost
      set_env_var CADDY_SCHEME https
      set_env_var HTTP_PORT 8080
      set_env_var HTTPS_PORT 8443
      set_env_var PROXY_HTTP_BIND 127.0.0.1
      set_env_var PROXY_HTTPS_BIND 127.0.0.1
      ;;
    production)
      set_env_var DEPLOY_MODE production
      set_env_var CADDY_SCHEME https
      set_env_var HTTP_PORT 80
      set_env_var HTTPS_PORT 443
      set_env_var PROXY_HTTP_BIND 0.0.0.0
      set_env_var PROXY_HTTPS_BIND 0.0.0.0
      ;;
    http)
      # 默认模式：服务本身不监听 TLS，只在回环口提供明文 HTTP，由你自行设置的
      # 代理/网关终结 TLS 后转发进来；网关在本机时指向 http://127.0.0.1:8080。
      # SITE_ADDRESS 留空：Caddy 站点为 http://（catch-all :80，匹配任意 Host）。
      # 网关转发时通常保留公网域名作 Host，写死 localhost 会匹配不上（返回空 200），
      # 而 '*' 只匹配单标签主机（foo 可、a.example.com 不可），同样不行——必须留空。
      set_env_var DEPLOY_MODE http
      set_env_var SITE_ADDRESS ''
      set_env_var CADDY_SCHEME http
      set_env_var HTTP_PORT 8080
      set_env_var HTTPS_PORT 8443
      set_env_var PROXY_HTTP_BIND 127.0.0.1
      set_env_var PROXY_HTTPS_BIND 127.0.0.1
      ;;
    tunnel)
      set_env_var DEPLOY_MODE tunnel
      set_env_var CADDY_SCHEME http
      set_env_var HTTP_PORT 8080
      set_env_var HTTPS_PORT 8443
      set_env_var PROXY_HTTP_BIND 127.0.0.1
      set_env_var PROXY_HTTPS_BIND 127.0.0.1
      ;;
    *)
      die "未知部署模式：$mode（可选：http / local / production / tunnel）"
      ;;
  esac
}

select_option() { # 标题 默认序号(从 1 开始) 选项...
  local title="$1" def="$2"; shift 2
  local -a opts=("$@")
  local i input
  while true; do
    printf '\n%s\n' "$title"
    for i in "${!opts[@]}"; do
      printf '  %d) %s\n' "$((i + 1))" "${opts[$i]}"
    done
    printf '  请选择 [%s]: ' "$def"
    if ! IFS= read -r input; then
      INPUT_EOF=1
      input="$def"
    fi
    input=$(trim "$input")
    [[ -z "$input" ]] && input="$def"
    if [[ "$input" =~ ^[0-9]+$ ]] && (( input >= 1 && input <= ${#opts[@]} )); then
      SELECTED_INDEX=$((input - 1))
      return 0
    fi
    say "无效选择：请输入 1-${#opts[@]} 的数字"
  done
}

ask_yes_no() { # 问题 默认值(y/n)
  local prompt="$1" def="${2:-y}" hint ans
  if [[ "$def" == "n" ]]; then hint="[y/N]"; else hint="[Y/n]"; fi
  while true; do
    printf '%s %s: ' "$prompt" "$hint"
    if ! IFS= read -r ans; then
      INPUT_EOF=1
      ans="$def"
    fi
    ans=$(trim "${ans:-$def}")
    case "${ans,,}" in
      y|yes|是) return 0 ;;
      n|no|否) return 1 ;;
      *) say "请输入 y 或 n" ;;
    esac
  done
}

read_value() { # 提示 默认值：结果输出到 stdout；EOF 且无默认值时返回 1
  local prompt="$1" def="${2:-}" ans
  if [[ -n "$def" ]]; then
    printf '%s [%s]: ' "$prompt" "$def" >&2
  else
    printf '%s: ' "$prompt" >&2
  fi
  if ! IFS= read -r ans; then
    INPUT_EOF=1
    [[ -n "$def" ]] || return 1
    printf '%s' "$def"
    return 0
  fi
  ans=$(trim "$ans")
  printf '%s' "${ans:-$def}"
}

display_env() { # key：展示当前值
  local v
  v=$(get_env_var "$1")
  printf '%s' "${v:-（未设置）}"
}

secret_state() { # key：只显示是否已设置
  if [[ -n "$(get_env_var "$1")" ]]; then
    printf '已设置'
  else
    printf '未设置'
  fi
}

prompt_env() { # key 标题 secret 说明：交互写入 .env
  local key="$1" label="$2" secret="${3:-0}" desc="${4:-}" cur ans
  cur=$(get_env_var "$key")
  printf '\n%s\n' "$label"
  [[ -n "$desc" ]] && printf '  说明：%s\n' "$desc"
  if (( secret )); then
    if [[ -n "$cur" ]]; then
      printf '  当前：已配置（回车保留 / - 清空 / 直接粘贴新值覆盖）\n'
    else
      printf '  当前：未配置（回车跳过 / 直接粘贴新值）\n'
    fi
    printf '  > '
    IFS= read -rsp '' ans || { INPUT_EOF=1; ans=""; }
    printf '\n'
  else
    if [[ -n "$cur" ]]; then
      printf '  当前：%s\n' "$cur"
    else
      printf '  当前：未设置\n'
    fi
    printf '  > 回车保留 / - 清空 / 新值: '
    IFS= read -r ans || { INPUT_EOF=1; ans=""; }
  fi
  ans=$(trim "$ans")
  [[ -z "$ans" ]] && return 0
  if [[ "$ans" == "-" ]]; then
    set_env_var "$key" ""
    return 0
  fi
  if [[ "$key" == "SITE_ADDRESS" ]]; then
    ans=$(normalize_site "$ans")
    [[ -n "$ans" ]] || die "站点地址不能为空"
  fi
  set_env_var "$key" "$ans"
}

read_token_from_file() {
  local ans token
  while true; do
    ans=$(read_value "token 文件路径" "") || return 1
    if [[ -z "$ans" ]]; then
      say "文件路径不能为空"
      continue
    fi
    if [[ ! -f "$ans" ]]; then
      say "文件不存在：$ans"
      continue
    fi
    token=$(tr -d '[:space:]' <"$ans")
    if [[ -z "$token" ]]; then
      say "文件为空：$ans"
      continue
    fi
    set_env_var CLOUDFLARE_TUNNEL_TOKEN "$token"
    printf '  → 已从文件写入 token\n'
    return 0
  done
}

configure_interactively() {
  local current_site def_site ans
  local cur_setup cur_cf cur_ms_id
  local mode_default setup_default cf_default ms_default site redirect_uri
  local deploy_mode current_mode

  if [[ ! -f .env ]]; then
    [[ -f .env.example ]] || die ".env 与 .env.example 都不存在"
    cp .env.example .env
    chmod 600 .env
    say "已从 .env.example 创建 .env"
  fi
  printf '\n== enevts 交互配置 ==\n'
  printf '修改写入仓库根 .env（权限 600）。回车使用方括号里的默认值；输入 - 可清空对应项。\n'
  printf 'token / 密钥输入不回显。\n'

  # ---------- 部署入口 ----------
  current_site=$(get_env_var SITE_ADDRESS)
  current_mode=$(get_env_var DEPLOY_MODE)
  if [[ -z "$current_mode" ]]; then
    if [[ -n "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" \
      && -n "$current_site" && "$current_site" != "localhost" ]]; then
      current_mode=tunnel
    elif [[ -n "$current_site" && "$current_site" != "localhost" ]]; then
      current_mode=production
    else
      current_mode=http
    fi
  fi
  case "$current_mode" in
    http|local) mode_default=1 ;;
    production) mode_default=2 ;;
    tunnel) mode_default=3 ;;
    *) mode_default=1 ;;
  esac
  select_option $'部署入口（决定公网如何访问以及监听哪些地址）\n  本机 HTTP（默认）：只绑定 127.0.0.1:8080 明文 HTTP，你自行设置的代理/网关在此终结 TLS 后转发进来；服务不内置 HTTPS。\n  生产直连：绑定 0.0.0.0:80/443，Caddy 直接对公网提供 HTTPS 并申请证书（需要给网关提供本机证书做认证转发时也用这档）。\n  Cloudflare Tunnel：不开放公网端口，Caddy 只在内部提供 HTTP；\n    cloudflared 主动连 Cloudflare，由 Tunnel 把公网域名转发到 proxy:80。\n  （浏览器直连摄像头且不用网关时，可改用 --mode local 的自签 HTTPS：localhost:8443。）' "$mode_default" \
    "本机 HTTP（默认，127.0.0.1:8080，自行设置代理指向这里）" \
    "生产直连（真实域名，80/443，自动证书）" \
    "Cloudflare Tunnel（无需公网端口，内部 HTTP）"
  if (( SELECTED_INDEX == 0 )); then
    deploy_mode=http
    apply_deploy_mode http
    printf '  → 站点地址：localhost（HTTP，你自行设置的代理/网关请指向 http://127.0.0.1:8080）\n'
  else
    if (( SELECTED_INDEX == 1 )); then
      deploy_mode=production
    else
      deploy_mode=tunnel
    fi
    def_site=""
    if [[ -n "$current_site" && "$current_site" != "localhost" ]]; then
      def_site="$current_site"
    fi
    while true; do
      ans=$(read_value "站点域名（如 events.example.com，不要带 http://）" "$def_site") \
        || die "未提供站点域名，已取消"
      ans=$(normalize_site "$ans")
      if [[ -z "$ans" || "$ans" == "localhost" ]]; then
        say "该模式需要真实域名（不能是 localhost）"
        def_site=""
        continue
      fi
      if [[ "$ans" =~ [[:space:]] || "$ans" == */* ]]; then
        say "域名格式不正确，只填域名（如 events.example.com）"
        def_site=""
        continue
      fi
      if [[ ! "$ans" =~ ^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)+$ ]]; then
        say "域名格式不正确（应为字母/数字/连字符的点分标签，如 events.example.com）"
        def_site=""
        continue
      fi
      apply_deploy_mode "$deploy_mode"
      set_env_var SITE_ADDRESS "$ans"
      printf '  → 站点地址：%s\n' "$ans"
      break
    done
    if [[ "$deploy_mode" == "tunnel" ]]; then
      printf '  → 入口模式：Cloudflare Tunnel（Caddy 内部 HTTP，宿主机端口仅绑定 127.0.0.1）\n'
    else
      printf '  → 入口模式：生产直连（Caddy 监听 80/443）\n'
    fi
  fi

  # ---------- 账号与初始化 ----------
  printf '\n-- 账号与初始化 --\n'
  prompt_env ADMIN_EMAILS "管理员邮箱 ADMIN_EMAILS" 0 \
    "逗号分隔。这些邮箱登录后强制为 admin，可进入后台；留空不影响已有管理员。"
  prompt_env SUPER_ADMIN_EMAILS "超级管理员邮箱 SUPER_ADMIN_EMAILS" 0 \
    "逗号分隔。系统内不可修改角色、不可封禁；建议填你自己控制的邮箱。"

  printf '\n首次初始化令牌 SETUP_TOKEN\n'
  printf '  有什么用：users 表为空时，访问 /setup 创建第一个管理员必须输入它；创建成功后入口自动关闭。\n'
  printf '  公网部署建议设置，避免别人抢先创建管理员。\n'
  cur_setup=$(get_env_var SETUP_TOKEN)
  if [[ -n "$cur_setup" ]]; then setup_default=1; else setup_default=2; fi
  select_option "SETUP_TOKEN 选择（当前：$([[ -n "$cur_setup" ]] && printf '已设置' || printf '未设置')）" "$setup_default" \
    "保持当前" \
    "自动生成随机 token（推荐）" \
    "手动输入" \
    "不设置（清空）"
  case $SELECTED_INDEX in
    0) ;;
    1)
      set_env_var SETUP_TOKEN "$(openssl rand -hex 24)"
      printf '  → 已生成 48 位十六进制 token 并写入 .env\n'
      ;;
    2) prompt_env SETUP_TOKEN "SETUP_TOKEN" 1 "输入后保存；回车保留当前值。" ;;
    3) set_env_var SETUP_TOKEN ""; printf '  → 已清空 SETUP_TOKEN\n' ;;
  esac

  # ---------- 微软登录 ----------
  printf '\n-- 微软登录（可选） --\n'
  site=$(get_env_var SITE_ADDRESS)
  site=${site:-localhost}
  if [[ ( "$site" == "localhost" || "$site" == "*" ) && "$deploy_mode" == "local" ]]; then
    redirect_uri="https://localhost:8443/auth/microsoft"
  elif [[ "$site" == "localhost" || "$site" == "*" || -z "$site" ]]; then
    redirect_uri="http://localhost:8080/auth/microsoft"
  else
    redirect_uri="https://${site}/auth/microsoft"
  fi
  printf '  不配置也能用邮箱 + 密码 + 动态码登录。\n'
  printf '  配置后在 Azure Portal → Entra ID → 应用注册 中把 Redirect URI 设为：%s\n' "$redirect_uri"
  cur_ms_id=$(get_env_var NUXT_OAUTH_MICROSOFT_CLIENT_ID)
  if [[ -n "$cur_ms_id" ]]; then ms_default=3; else ms_default=1; fi
  select_option "微软登录选择（当前：$([[ -n "$cur_ms_id" ]] && printf '已配置' || printf '未配置')）" "$ms_default" \
    "不配置（清除，使用邮箱+密码+动态码）" \
    "配置微软登录" \
    "保持当前"
  case $SELECTED_INDEX in
    0)
      set_env_var NUXT_OAUTH_MICROSOFT_CLIENT_ID ""
      set_env_var NUXT_OAUTH_MICROSOFT_CLIENT_SECRET ""
      set_env_var NUXT_OAUTH_MICROSOFT_TENANT ""
      printf '  → 已清除微软登录配置\n'
      ;;
    1)
      prompt_env NUXT_OAUTH_MICROSOFT_CLIENT_ID "微软登录 Client ID" 0 \
        "Azure 应用注册里的 Application (client) ID。"
      prompt_env NUXT_OAUTH_MICROSOFT_CLIENT_SECRET "微软登录 Client Secret" 1 \
        "Azure 应用注册里生成的客户端密码；输入不回显。"
      prompt_env NUXT_OAUTH_MICROSOFT_TENANT "微软登录租户 Tenant" 0 \
        "填组织/目录(租户) ID 可限制只允许该组织账号；留空则使用 common（多租户）。"
      if [[ -z "$(get_env_var NUXT_OAUTH_MICROSOFT_TENANT)" ]]; then
        set_env_var NUXT_OAUTH_MICROSOFT_TENANT common
      fi
      if [[ -z "$(get_env_var NUXT_OAUTH_MICROSOFT_CLIENT_ID)" \
        || -z "$(get_env_var NUXT_OAUTH_MICROSOFT_CLIENT_SECRET)" ]]; then
        say "警告：Client ID 或 Client Secret 为空，微软登录暂不可用（可稍后再次 --config 补全）"
      fi
      ;;
    2) ;;
  esac

  # ---------- Cloudflare Tunnel ----------
  if [[ "$deploy_mode" == "tunnel" ]]; then
    printf '\n-- Cloudflare Tunnel（tunnel 模式必需） --\n'
    printf '  必须配置：Caddy 只监听内部 HTTP，公网访问完全依赖 cloudflared。\n'
  else
    printf '\n-- Cloudflare Tunnel（可选） --\n'
  fi
  printf '  是什么：cloudflared 主动连到 Cloudflare，公网请求经 Tunnel 转发给 Caddy，不必直接暴露 80/443。\n'
  printf '  准备：在 Cloudflare Zero Trust → Networks → Tunnels 创建隧道并复制 token；\n'
  printf '        该隧道的 Public Hostname → Service 填 http://proxy:80。\n'
  if [[ "$deploy_mode" == "tunnel" ]]; then
    printf '  当前模式：宿主机端口只绑定 127.0.0.1，无需开放公网 80/443。\n'
  fi
  while true; do
    cur_cf=$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)
    if [[ "$deploy_mode" == "tunnel" ]]; then
      if [[ -n "$cur_cf" ]]; then cf_default=3; else cf_default=1; fi
      select_option "Cloudflare Tunnel token（当前：$([[ -n "$cur_cf" ]] && printf '已配置' || printf '未配置')）" "$cf_default" \
        "粘贴 token" \
        "从文件读取 token" \
        "保持当前"
      case $SELECTED_INDEX in
        0)
          prompt_env CLOUDFLARE_TUNNEL_TOKEN "Cloudflare Tunnel token" 1 \
            "直接粘贴 token；输入不回显。"
          ;;
        1) read_token_from_file || die "未提供 token 文件，已取消" ;;
        2) ;;
      esac
      [[ -n "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" ]] && break
      (( INPUT_EOF )) && die "输入结束，tunnel 模式必须配置 CLOUDFLARE_TUNNEL_TOKEN"
      say "tunnel 模式必须配置 CLOUDFLARE_TUNNEL_TOKEN，请重新选择"
    else
      if [[ -n "$cur_cf" ]]; then cf_default=4; else cf_default=1; fi
      select_option "Cloudflare Tunnel 选择（当前：$([[ -n "$cur_cf" ]] && printf '已配置' || printf '未配置')）" "$cf_default" \
        "不启用（清除 token）" \
        "粘贴 token 启用" \
        "从文件读取 token 启用" \
        "保持当前"
      case $SELECTED_INDEX in
        0)
          set_env_var CLOUDFLARE_TUNNEL_TOKEN ""
          printf '  → 已清除 token，Cloudflare Tunnel 不启用\n'
          ;;
        1)
          prompt_env CLOUDFLARE_TUNNEL_TOKEN "Cloudflare Tunnel token" 1 \
            "直接粘贴 token；输入不回显。"
          ;;
        2) read_token_from_file || die "未提供 token 文件，已取消" ;;
        3) ;;
      esac
      break
    fi
  done
  if [[ -n "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" ]]; then
    printf '  → Tunnel 已配置：启动时会自动带 --profile tunnel 运行 cloudflared\n'
  fi

  if ! grep -q '^NUXT_APP_SECRET=.\+' .env 2>/dev/null; then
    set_env_var NUXT_APP_SECRET "$(openssl rand -base64 32)"
    printf '\n• 已自动生成 NUXT_APP_SECRET（会话加密密钥；丢失会导致登录态和设备凭据失效）\n'
  fi
  chmod 600 .env
  printf '\n== 配置摘要（已写入 .env） ==\n'
  site=$(get_env_var SITE_ADDRESS)
  site=${site:-localhost}
  case "$deploy_mode" in
    http)
      printf '  部署入口：本机 HTTP → http://localhost:%s（明文，只绑定 127.0.0.1；TLS 由你自行设置的代理/网关终结并指向这里）\n' "$(get_env_var HTTP_PORT)"
      ;;
    local)
      printf '  部署入口：本机验证 → https://localhost:%s（只绑定 127.0.0.1）\n' "$(get_env_var HTTPS_PORT)"
      ;;
    production)
      printf '  部署入口：生产直连 → https://%s（80/443 对公网监听）\n' "$site"
      ;;
    tunnel)
      printf '  部署入口：Cloudflare Tunnel → https://%s（Caddy 内部 HTTP，宿主机端口仅 127.0.0.1）\n' "$site"
      ;;
  esac
  printf '  管理员邮箱：%s\n' "$(display_env ADMIN_EMAILS)"
  printf '  超级管理员：%s\n' "$(display_env SUPER_ADMIN_EMAILS)"
  printf '  初始化令牌 SETUP_TOKEN：%s\n' "$(secret_state SETUP_TOKEN)"
  printf '  微软登录：%s\n' "$(secret_state NUXT_OAUTH_MICROSOFT_CLIENT_ID)"
  printf '  Cloudflare Tunnel：%s\n' "$(secret_state CLOUDFLARE_TUNNEL_TOKEN)"
  printf '  NUXT_APP_SECRET：%s\n' "$(secret_state NUXT_APP_SECRET)"
  printf '  人脸密钥 / 引擎 token：启动时自动补齐（data/face-*.env、.env）\n'
  if [[ "$deploy_mode" == "tunnel" ]]; then
    printf '  提示：在 Cloudflare 隧道里添加 Public Hostname → Service 填 http://proxy:80。\n'
  elif [[ "$site" != "localhost" && -z "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" ]]; then
    printf '  提示：生产直连模式需要服务器 80/443 能从公网访问（Caddy 申请证书和访问都依赖它）。\n'
  elif [[ -n "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" && "$deploy_mode" != "tunnel" ]]; then
    printf '  提示：非 tunnel 模式额外启用 Tunnel 时，Public Hostname 的 Service 填 https://proxy:443（并处理证书校验）。\n'
  fi
  printf '\n后台「设置」页还可调整注册域名、自动注册、限流、人脸阈值等；其他部署参数见 .env.example。\n'

  # 保存后三选一：立即启动 / 返回重新配置（循环）/ 保存退出
  while true; do
    select_option $'\n配置已保存，接下来？' 1 \
      "立即启动" \
      "返回重新配置" \
      "保存退出（稍后运行 ./scripts/stack-up.sh 启动）"
    case $SELECTED_INDEX in
      0) return 0 ;;
      1) configure_interactively; return $? ;;
      *) say "已保存配置；稍后执行 ./scripts/stack-up.sh 启动"; exit 0 ;;
    esac
  done
}

COMPOSE=(docker compose -f compose.prod.yaml)
BUILD=0
DOWN=0
VOLUMES=0
INTERACTIVE=0
MODE_ARG=""
SITE_ARG=""
TOKEN_ARG=""
TOKEN_FILE=""
while (($#)); do
  case "$1" in
    --build) BUILD=1; shift ;;
    --down)  DOWN=1; shift ;;
    -v|--volumes) VOLUMES=1; shift ;;
    --config|--configure|-i|--interactive) INTERACTIVE=1; shift ;;
    --mode) [[ $# -ge 2 ]] || die "--mode 需要 local / production / tunnel"; MODE_ARG="$2"; shift 2 ;;
    --mode=*) MODE_ARG="${1#*=}"; shift ;;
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
  if [[ -n "$MODE_ARG" || -n "$SITE_ARG" || -n "$TOKEN_ARG" || -n "$TOKEN_FILE" ]]; then
    die "--config 不能与 --mode / --site / --token / --token-file 一起使用"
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

if [[ -n "$MODE_ARG" || -n "$TOKEN_ARG" || -n "$TOKEN_FILE" || -n "$SITE_ARG" ]]; then
  [[ -f .env ]] || die ".env 不存在：运行 ./scripts/stack-up.sh --config 交互创建"
fi
if [[ -n "$MODE_ARG" ]]; then
  case "$MODE_ARG" in
    http|local|production|tunnel) ;;
    *) die "--mode 只能是 http / local / production / tunnel" ;;
  esac
  if [[ ( "$MODE_ARG" == "local" || "$MODE_ARG" == "http" ) && -n "$SITE_ARG" ]]; then
    die "--mode $MODE_ARG 固定使用 localhost，不能同时指定 --site"
  fi
  apply_deploy_mode "$MODE_ARG"
  export DEPLOY_MODE="$MODE_ARG"
  say "已把部署模式设为 $MODE_ARG（并写入对应端口/监听地址）"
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
  if [[ -z "$MODE_ARG" ]]; then
    current_mode=$(get_env_var DEPLOY_MODE)
    if [[ ( -z "$current_mode" || "$current_mode" == "local" || "$current_mode" == "http" ) && "$SITE_ARG" != "localhost" ]]; then
      apply_deploy_mode production
      export DEPLOY_MODE=production
      say "--site 填写了真实域名，已切换为 production 模式"
    fi
  fi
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
# 若本地缺 enevts-face-engine:0.2.2 镜像且 face-engine/seeta-assets/ 不存在，
# 构建会在 Dockerfile COPY 处直接失败——按 face-engine/README.md 第 8 节准备资产后重试。

# ---------- 4. 部署入口 ----------
if [[ -z "${SITE_ADDRESS:-}" ]]; then
  SITE_ADDRESS=$(get_env_var SITE_ADDRESS)
fi
deploy_mode="${DEPLOY_MODE:-$(get_env_var DEPLOY_MODE)}"
tunnel_configured=0
if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]] || [[ -n "$(get_env_var CLOUDFLARE_TUNNEL_TOKEN)" ]]; then
  tunnel_configured=1
fi
if [[ -z "$deploy_mode" ]]; then
  if (( tunnel_configured )) && [[ -n "$SITE_ADDRESS" && "$SITE_ADDRESS" != "localhost" ]]; then
    deploy_mode=tunnel
  elif [[ -n "$SITE_ADDRESS" && "$SITE_ADDRESS" != "localhost" ]]; then
    deploy_mode=production
  else
    deploy_mode=http
  fi
fi
case "$deploy_mode" in
  http)
    # 站点留空 = Caddy catch-all（:80 任意 Host）：网关转发时 Host 是公网域名，
    # localhost 站点匹配不上会返回空 200。compose 侧用 ${SITE_ADDRESS-localhost} 保留空值。
    SITE_ADDRESS=''
    ;;
  local)
    if [[ -n "$SITE_ADDRESS" && "$SITE_ADDRESS" != "localhost" ]]; then
      say "本机验证模式固定使用 localhost（忽略 SITE_ADDRESS=$SITE_ADDRESS）"
    fi
    SITE_ADDRESS=localhost
    ;;
  production|tunnel)
    [[ -n "$SITE_ADDRESS" ]] || die "$deploy_mode 模式需要 SITE_ADDRESS（运行 ./scripts/stack-up.sh --config 配置）"
    [[ "$SITE_ADDRESS" != "localhost" ]] || die "$deploy_mode 模式不能使用 localhost（本机验证请用 --mode http 或 --mode local）"
    ;;
  *)
    die "DEPLOY_MODE 无效：$deploy_mode（可选：http / local / production / tunnel）"
    ;;
esac
if [[ "$deploy_mode" == "tunnel" ]]; then
  (( tunnel_configured )) || die "tunnel 模式需要 CLOUDFLARE_TUNNEL_TOKEN（运行 ./scripts/stack-up.sh --config 配置）"
fi
export DEPLOY_MODE="$deploy_mode"
export SITE_ADDRESS

case "$deploy_mode" in
  http|local) def_http=8080; def_https=8443; def_bind=127.0.0.1 ;;
  production) def_http=80;   def_https=443;  def_bind=0.0.0.0 ;;
  tunnel)     def_http=8080; def_https=8443; def_bind=127.0.0.1 ;;
esac
http_port="${HTTP_PORT:-$(get_env_var HTTP_PORT)}"
https_port="${HTTPS_PORT:-$(get_env_var HTTPS_PORT)}"
http_bind="${PROXY_HTTP_BIND:-$(get_env_var PROXY_HTTP_BIND)}"
https_bind="${PROXY_HTTPS_BIND:-$(get_env_var PROXY_HTTPS_BIND)}"
export HTTP_PORT="${http_port:-$def_http}"
export HTTPS_PORT="${https_port:-$def_https}"
if [[ "$deploy_mode" == "tunnel" || "$deploy_mode" == "http" ]]; then
  # tunnel：公网入口只走 Cloudflare；http（默认）：TLS 由你自行设置的代理/网关终结，
  # 服务本身只在回环口提供明文 HTTP。两种情况 Caddy 都只用 HTTP 并绑定回环（除非显式改 PROXY_*_BIND）。
  export CADDY_SCHEME=http
  export PROXY_HTTP_BIND="${PROXY_HTTP_BIND:-127.0.0.1}"
  export PROXY_HTTPS_BIND="${PROXY_HTTPS_BIND:-127.0.0.1}"
  if [[ "$PROXY_HTTP_BIND" != "127.0.0.1" && "$PROXY_HTTP_BIND" != "::1" ]]; then
    say "警告：$deploy_mode 模式 proxy 绑定在 $PROXY_HTTP_BIND（非回环），明文 HTTP 会暴露到该网卡，请确认防火墙/网关范围"
  fi
else
  export CADDY_SCHEME=https
  export PROXY_HTTP_BIND="${http_bind:-$def_bind}"
  export PROXY_HTTPS_BIND="${https_bind:-$def_bind}"
fi

case "$deploy_mode" in
  http)
    HEALTH_HOST=localhost
    export FACE_DEVICE_URL="${FACE_DEVICE_URL:-/face}"
    base="http://127.0.0.1:${HTTP_PORT}"
    entry="http://localhost:${HTTP_PORT}"
    mode_desc="本机 HTTP（默认，服务不内置 HTTPS；你自行设置的代理/网关指向 http://127.0.0.1:${HTTP_PORT} 并终结 TLS，仅监听 ${PROXY_HTTP_BIND}）"
    ;;
  local)
    export FACE_DEVICE_URL="${FACE_DEVICE_URL:-/face}"
    base="https://localhost:${HTTPS_PORT}"
    entry="$base"
    mode_desc="本机验证（自签证书，仅监听 ${PROXY_HTTP_BIND}，不占用 80/443）"
    ;;
  production)
    https_suffix=""
    [[ "$HTTPS_PORT" == "443" ]] || https_suffix=":${HTTPS_PORT}"
    export FACE_DEVICE_URL="${FACE_DEVICE_URL:-/face}"
    base="https://${SITE_ADDRESS}${https_suffix}"
    entry="$base"
    mode_desc="生产直连（${SITE_ADDRESS}，Caddy 自动申请证书，监听 ${PROXY_HTTP_BIND}:${HTTP_PORT}/${HTTPS_PORT}）"
    ;;
  tunnel)
    export FACE_DEVICE_URL="${FACE_DEVICE_URL:-/face}"
    base="http://127.0.0.1:${HTTP_PORT}"
    entry="https://${SITE_ADDRESS}"
    mode_desc="Cloudflare Tunnel（${SITE_ADDRESS} → cloudflared → proxy，Caddy 内部 HTTP，宿主机端口仅 ${PROXY_HTTP_BIND}）"
    ;;
esac

say "模式：$mode_desc"
# ---------- 5. 镜像：默认复用本地镜像，只有缺失或显式 --build 才构建 ----------
images=(enevts-control:latest enevts-face-service:latest enevts-face-engine:0.2.2 enevts-caddy:2.11.9)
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
  until curl -skf -m 3 -H "Host: ${HEALTH_HOST:-$SITE_ADDRESS}" "$url" >/dev/null 2>&1; do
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

setup_state=$(curl -sk -m 5 -H "Host: ${HEALTH_HOST:-$SITE_ADDRESS}" "$base/api/auth/setup/status" || true)
echo
echo "完成："
echo "  入口          $entry"
if [[ "$base" != "$entry" ]]; then
  echo "  本机探活      $base"
fi
echo "  人脸健康      $entry/face/health"
if [[ "$setup_state" == *'"available":true'* ]]; then
  echo "  初始化管理员  $entry/setup   ← 现在还没有用户，去这里建第一个管理员"
  if [[ "$setup_state" == *'"setupTokenRequired":true'* ]]; then
    setup_token_val=$(grep -m1 '^SETUP_TOKEN=' .env 2>/dev/null | cut -d= -f2- || true)
    echo
    echo "  ★ 初始化令牌 SETUP_TOKEN（创建第一个管理员时要填，就是上面页面里那个字段）："
    if [[ -n "$setup_token_val" ]]; then
      echo "    $setup_token_val"
    fi
    echo "    忘了在哪找：本机 .env 的 SETUP_TOKEN= 一行，或 data/setup-token.txt；"
    echo "    页面表单字段下方也有提示。建好管理员后本提示不再打印，这个入口自动关闭。"
  fi
else
  echo "  登录          $entry/login   （已有管理员）"
fi
echo
echo "常用命令："
echo "  ${COMPOSE[*]} logs -f control        # 跟控制面日志"
echo "  ${COMPOSE[*]} ps"
echo "  ./scripts/stack-up.sh --down          # 停容器，保留数据卷"
echo
