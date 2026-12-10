#!/bin/bash
# Komari Agent 自用改造版 - 全平台编译脚本
# 基于官方 build_all.sh，增加 MIPS 及软浮点平台
set -u
export GOTOOLCHAIN=auto GOSUMDB=sum.golang.org GOPROXY=https://proxy.golang.org,direct
export CGO_ENABLED=0
cd "$(dirname "$0")"
OUT=dist
mkdir -p "$OUT"
# dist is a generated-artifact directory; remove previous builds so a failed
# target cannot leave a stale binary beside the new checksum manifest.
rm -f "$OUT"/komari-agent-* "$OUT/SHA256SUMS.txt"
if [ -z "${VERSION:-}" ]; then
  if git diff-index --quiet HEAD --; then
    VERSION=$(git describe --tags --exact-match HEAD 2>/dev/null || echo dev)
  else
    VERSION=dev
  fi
fi
LDFLAGS="-s -w -X github.com/komari-monitor/komari-agent/update.CurrentVersion=${VERSION}"
NAME="komari-agent"

COMBOS="
linux/amd64
linux/arm64
linux/386
linux/arm
linux/loong64
linux/mipsle
linux/mips
linux/mips64le
linux/mips64
windows/amd64
windows/arm64
windows/386
darwin/amd64
darwin/arm64
freebsd/amd64
freebsd/arm64
"
SUCCESS=0; FAIL=0
: > "$OUT/SHA256SUMS.txt"
for combo in $COMBOS; do
  GOOS=${combo%/*}; GOARCH=${combo#*/}
  EXT=""; [ "$GOOS" = "windows" ] && EXT=".exe"
  printf "building %-22s ... " "$combo"
  if GOOS=$GOOS GOARCH=$GOARCH go build -trimpath -ldflags="$LDFLAGS" -o "$OUT/${NAME}-${GOOS}-${GOARCH}${EXT}" .; then
    sha256sum "$OUT/${NAME}-${GOOS}-${GOARCH}${EXT}" | sed "s|$OUT/||" >> "$OUT/SHA256SUMS.txt"
    echo "OK"; SUCCESS=$((SUCCESS+1))
  else
    echo "FAIL"; FAIL=$((FAIL+1))
  fi
done
# MIPS 软浮点（OpenWRT 老路由器常见）
for ARCH in mipsle mips; do
  printf "building linux/%s softfloat ... " "$ARCH"
  if GOOS=linux GOARCH=$ARCH GOMIPS=softfloat go build -trimpath -ldflags="$LDFLAGS" -o "$OUT/${NAME}-linux-${ARCH}-softfloat" .; then
    sha256sum "$OUT/${NAME}-linux-${ARCH}-softfloat" | sed "s|$OUT/||" >> "$OUT/SHA256SUMS.txt"
    echo "OK"; SUCCESS=$((SUCCESS+1))
  else
    echo "FAIL"; FAIL=$((FAIL+1))
  fi
done
echo "=== SUCCESS=$SUCCESS FAIL=$FAIL ==="
[ "$FAIL" -eq 0 ]
