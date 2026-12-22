#!/usr/bin/env bash
# 打 enevts 离线分发安装包：4 个 docker 镜像（Seeta 库/模型已打包在引擎镜像里）+ compose + 脚本。
#
# 产物（默认 dist/enevts-<时间>.tar）解压到目标机后一条命令安装：
#   tar xf enevts-*.tar && cd enevts-* && ./install.sh --site events.example.com
# （外层不压缩：里面的 images.tar.gz 已是 gzip，再压一遍只费时不省空间。）
# 安装包不含任何已有密钥/数据（无 .env、无 data/、无数据卷），目标机上现生成。
#
# 用法：
#   ./scripts/package-release.sh                  # 镜像缺了就先构建，再打包
#   ./scripts/package-release.sh --skip-build     # 复用本地已有镜像直接打包
#   ./scripts/package-release.sh --out /path/to/dist --version v1.2.3
set -euo pipefail

cd "$(dirname "$0")/.."

say() { printf '• %s\n' "$*"; }
ok()  { printf '✓ %s\n' "$*"; }
die() { printf '✗ %s\n' >&2; exit 1; }

usage() {
  awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"
}

OUT="dist"
VERSION=""
SKIP_BUILD=0
while (($#)); do
  case "$1" in
    --out) [[ $# -ge 2 ]] || die "--out 需要目录"; OUT="$2"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --version) [[ $# -ge 2 ]] || die "--version 需要名称"; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) die "未知参数：$1（--help 查看用法）" ;;
  esac
done

images=(enevts-control:latest enevts-face-service:latest enevts-face-engine:0.2.1 enevts-caddy:2.11.9)

command -v docker >/dev/null 2>&1 || die "未安装 docker"
docker compose version >/dev/null 2>&1 || die "需要 docker compose v2"

missing=0
for img in "${images[@]}"; do
  docker image inspect "$img" >/dev/null 2>&1 || missing=1
done
if (( missing )) && ! (( SKIP_BUILD )); then
  say "本地缺镜像，先构建 4 个服务（首次较慢）"
  docker compose -f compose.prod.yaml build
fi
for img in "${images[@]}"; do
  docker image inspect "$img" >/dev/null 2>&1 \
    || die "镜像缺失：$img（去掉 --skip-build 让脚本构建，或先手动 docker compose build）"
done

[[ -n "$VERSION" ]] || VERSION="$(date +%Y%m%d-%H%M)"
PKG="enevts-$VERSION"
mkdir -p "$OUT"
STAGE="$OUT/$PKG"
[[ ! -e "$STAGE" ]] || die "$STAGE 已存在，换个 --version 或删掉它"
trap 'rm -rf "$STAGE"' EXIT

mkdir -p "$STAGE/scripts" "$STAGE/deploy"
say "导出镜像到 images.tar.gz（4 个镜像，含 Seeta 资产，约 1GB 级别）…"
docker save "${images[@]}" | gzip >"$STAGE/images.tar.gz"

say "拷贝 compose / 脚本 / 文档（不含 .env 与任何密钥/数据）…"
cp compose.prod.yaml .env.example "$STAGE/"
cp deploy/Caddyfile deploy/README.md "$STAGE/deploy/"
cp scripts/stack-up.sh scripts/face-keys.mjs "$STAGE/scripts/"
cp scripts/install-release.sh "$STAGE/install.sh"
chmod +x "$STAGE/install.sh" "$STAGE/scripts/stack-up.sh"
[[ -f LICENSE ]] && cp LICENSE "$STAGE/"
[[ -f README.md ]] && cp README.md "$STAGE/"

# 安装包内不许混入真实密钥：.env 只能是模板，data/ 不进包。
[[ ! -e "$STAGE/.env" ]] || die "内部错误：暂存目录混入了 .env，已中止打包"
[[ ! -e "$STAGE/data" ]] || die "内部错误：暂存目录混入了 data/，已中止打包"

{
  echo "enevts offline release $VERSION"
  echo "built: $(date -Is 2>/dev/null || date)"
  echo "git: $(git rev-parse --short HEAD 2>/dev/null || echo unknown) $(git status --porcelain 2>/dev/null | grep -q . && echo '(dirty)' || echo '')"
  echo "target: linux/amd64, AVX2 CPU, Docker Engine + Compose v2"
  echo
  for img in "${images[@]}"; do
    printf '%-32s %s\n' "$img" "$(docker image inspect "$img" --format '{{index .RepoDigests 0}}' 2>/dev/null || docker image inspect "$img" --format '{{.Id}}')"
  done
} >"$STAGE/VERSION.txt"

(cd "$STAGE" && sha256sum images.tar.gz >SHA256SUMS)

say "打安装包…"
(cd "$OUT" && tar -cf "$PKG.tar" "$PKG")
rm -rf "$STAGE"
trap - EXIT

pkg_path="$OUT/$PKG.tar"
ok "完成：$pkg_path"
printf '  大小：%s\n' "$(du -h "$pkg_path" | cut -f1)"
printf '  sha256：%s\n' "$(sha256sum "$pkg_path" | cut -d' ' -f1)"
echo
echo "分发到目标机："
echo "  scp $pkg_path user@目标机:/opt/"
echo "  ssh user@目标机 'cd /opt && tar xf $PKG.tar && cd $PKG'"
echo "  ./install.sh --site 你的域名   # 或 ./install.sh --mode local 本机验证"
