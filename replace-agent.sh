#!/bin/sh
# Replace an Agent installed by the official Komari installer with the
# corresponding binary from this repository. Existing service arguments and
# configuration are kept in the service definition; only the executable is
# replaced.
set -eu

REPO="guimoyun/komari-my-agent"
SERVICE_NAME="komari-agent"
AGENT_PATH=""
VERSION="latest"
GITHUB_PROXY=""
NO_RESTART=0
DRY_RUN=0

info() { printf '[INFO] %s\n' "$*"; }
ok() { printf '[OK] %s\n' "$*"; }
warn() { printf '[WARN] %s\n' "$*" >&2; }
die() { printf '[ERROR] %s\n' "$*" >&2; exit 1; }

usage() {
    cat <<'EOF'
用法：
  sudo sh replace-agent.sh [选项]

作用：
  自动找到官方安装的 komari-agent，下载本仓库对应架构的 Agent，
  校验 SHA256 和 --version 后原子替换，并重启原服务。

选项：
  --service NAME       服务名，默认 komari-agent
  --agent-path PATH    直接指定 Agent 路径（服务参数仍会保留）
  --version VERSION    Release 标签，例如 v1.0.5；默认 latest
  --github-proxy URL   GitHub Release 代理前缀
  --no-restart         替换后不启动服务
  --dry-run            只下载和校验，不停止服务、不替换文件
  -h, --help           显示帮助
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --service)
            [ "$#" -ge 2 ] || die "--service 需要参数"
            SERVICE_NAME=$2
            shift 2
            ;;
        --agent-path)
            [ "$#" -ge 2 ] || die "--agent-path 需要参数"
            AGENT_PATH=$2
            shift 2
            ;;
        --version)
            [ "$#" -ge 2 ] || die "--version 需要参数"
            VERSION=$2
            shift 2
            ;;
        --github-proxy)
            [ "$#" -ge 2 ] || die "--github-proxy 需要参数"
            GITHUB_PROXY=${2%/}
            shift 2
            ;;
        --no-restart)
            NO_RESTART=1
            shift
            ;;
        --dry-run)
            DRY_RUN=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            die "未知参数：$1（使用 --help 查看用法）"
            ;;
    esac
done

[ "$(uname -s)" = "Linux" ] || die "此替换脚本仅支持 Linux"
[ "$(id -u)" -eq 0 ] || die "请使用 root 运行，例如：curl -fsSL URL | sudo sh"
command -v curl >/dev/null 2>&1 || die "缺少 curl"
command -v sha256sum >/dev/null 2>&1 || die "缺少 sha256sum"

case "$VERSION" in
    latest|Snapshot-*|v[0-9]*|[0-9]*) ;;
    *) die "Release 版本格式不支持：$VERSION" ;;
esac

case "$SERVICE_NAME" in
    *.service) SERVICE_UNIT=$SERVICE_NAME; SERVICE_SHORT=${SERVICE_NAME%.service} ;;
    *) SERVICE_UNIT="${SERVICE_NAME}.service"; SERVICE_SHORT=$SERVICE_NAME ;;
esac

service_manager=""
service_active=0
service_unit_file=""

extract_exec_path() {
    value=$1
    # systemctl show -p ExecStart emits: { path=/opt/komari/agent ; argv[]=... }
    path=$(printf '%s\n' "$value" | sed -n 's/.*path=\([^ ;}]*\).*/\1/p' | head -n 1)
    if [ -z "$path" ]; then
        path=$(printf '%s\n' "$value" | sed -n 's/^[[:space:]]*ExecStart=\([^[:space:]]*\).*/\1/p' | head -n 1)
    fi
    path=${path#-}
    case "$path" in
        /*) printf '%s\n' "$path" ;;
        *) printf '\n' ;;
    esac
}

start_service() {
    case "$service_manager" in
        systemd) systemctl start "$SERVICE_UNIT" ;;
        openrc) rc-service "$SERVICE_SHORT" start ;;
        procd) "/etc/init.d/$SERVICE_SHORT" start ;;
        upstart) initctl start "$SERVICE_SHORT" ;;
        *) return 0 ;;
    esac
}

stop_service() {
    case "$service_manager" in
        systemd) systemctl stop "$SERVICE_UNIT" ;;
        openrc) rc-service "$SERVICE_SHORT" stop ;;
        procd) "/etc/init.d/$SERVICE_SHORT" stop ;;
        upstart) initctl stop "$SERVICE_SHORT" ;;
        *) return 0 ;;
    esac
}

# Discover the service first. This preserves custom endpoint/token flags,
# config paths, users, and restart policy because the unit is never rewritten.
if command -v systemctl >/dev/null 2>&1; then
    if systemctl show "$SERVICE_UNIT" >/dev/null 2>&1; then
        service_manager=systemd
        exec_start=$(systemctl show "$SERVICE_UNIT" -p ExecStart --value 2>/dev/null || true)
        if [ -z "$AGENT_PATH" ]; then
            AGENT_PATH=$(extract_exec_path "$exec_start")
        fi
        service_unit_file=$(systemctl show "$SERVICE_UNIT" -p FragmentPath --value 2>/dev/null || true)
        if [ -z "$AGENT_PATH" ] && [ -f "$service_unit_file" ]; then
            AGENT_PATH=$(sed -n 's/^[[:space:]]*ExecStart=\([^[:space:]]*\).*/\1/p' "$service_unit_file" | head -n 1)
        fi
    fi
fi

if [ -z "$AGENT_PATH" ] && [ -f "/etc/init.d/$SERVICE_SHORT" ]; then
    if command -v rc-service >/dev/null 2>&1; then
        service_manager=openrc
        AGENT_PATH=$(sed -n 's/^[[:space:]]*command="\([^"]*\)".*/\1/p' "/etc/init.d/$SERVICE_SHORT" | head -n 1)
    elif command -v uci >/dev/null 2>&1; then
        service_manager=procd
        AGENT_PATH=$(sed -n 's/^[[:space:]]*PROG="\([^"]*\)".*/\1/p' "/etc/init.d/$SERVICE_SHORT" | head -n 1)
    fi
fi

if [ -z "$AGENT_PATH" ] && [ -f "/etc/init/$SERVICE_SHORT.conf" ] && command -v initctl >/dev/null 2>&1; then
    service_manager=upstart
    AGENT_PATH=$(sed -n 's/^[[:space:]]*exec[[:space:]]\+\([^[:space:]]*\).*/\1/p' "/etc/init/$SERVICE_SHORT.conf" | head -n 1)
fi

# Official installer defaults, plus common explicit installation locations.
if [ -z "$AGENT_PATH" ]; then
    for candidate in \
        /opt/komari/agent \
        /usr/local/komari/agent \
        /usr/local/bin/komari-agent \
        /usr/bin/komari-agent \
        /usr/local/sbin/komari-agent \
        /usr/sbin/komari-agent; do
        if [ -x "$candidate" ]; then
            AGENT_PATH=$candidate
            break
        fi
    done
fi

[ -n "$AGENT_PATH" ] || die "没有找到官方 Agent。可用 --agent-path /实际路径 指定。"
[ -f "$AGENT_PATH" ] || die "Agent 路径不是普通文件：$AGENT_PATH"
[ -x "$AGENT_PATH" ] || die "Agent 不可执行：$AGENT_PATH"

if [ -n "$AGENT_PATH" ] && command -v readlink >/dev/null 2>&1; then
    resolved_path=$(readlink -f "$AGENT_PATH" 2>/dev/null || true)
    [ -n "$resolved_path" ] && [ -f "$resolved_path" ] && AGENT_PATH=$resolved_path
fi

if [ -z "$service_manager" ] && command -v systemctl >/dev/null 2>&1 && systemctl show "$SERVICE_UNIT" >/dev/null 2>&1; then
    service_manager=systemd
fi

case "$service_manager" in
    systemd)
        if systemctl is-active --quiet "$SERVICE_UNIT"; then service_active=1; fi
        ;;
    openrc)
        if rc-service "$SERVICE_SHORT" status >/dev/null 2>&1; then service_active=1; fi
        ;;
    procd)
        if "/etc/init.d/$SERVICE_SHORT" status >/dev/null 2>&1; then service_active=1; fi
        ;;
    upstart)
        if initctl status "$SERVICE_SHORT" 2>/dev/null | grep -q 'start/running'; then service_active=1; fi
        ;;
    *)
        warn "未识别到 $SERVICE_UNIT 服务；只替换文件，不会停止其他进程。"
        ;;
esac

case "$(uname -m)" in
    x86_64|amd64) ARCH=amd64 ;;
    aarch64|arm64) ARCH=arm64 ;;
    armv7*|armv6*) ARCH=arm ;;
    i386|i686) ARCH=386 ;;
    loongarch64|loong64) ARCH=loong64 ;;
    mipsel) ARCH=mipsle ;;
    mips64el) ARCH=mips64le ;;
    mips|mips64) ARCH=$(uname -m) ;;
    *) die "不支持的 Linux 架构：$(uname -m)" ;;
esac

asset="komari-agent-linux-$ARCH"
if [ "$VERSION" = "latest" ]; then
    release_path="latest/download"
else
    release_path="download/$VERSION"
fi
base_url="https://github.com/$REPO/releases/$release_path"
if [ -n "$GITHUB_PROXY" ]; then base_url="$GITHUB_PROXY/$base_url"; fi

target_dir=$(dirname "$AGENT_PATH")
tmp_file=$(mktemp "$target_dir/.komari-agent-replace.XXXXXX") || die "无法在 Agent 目录创建临时文件"
sum_file="$tmp_file.sha256"
backup_file=""
was_stopped=0
restarted=0

cleanup() {
    code=$?
    if [ -f "$tmp_file" ]; then rm -f "$tmp_file"; fi
    if [ -f "$sum_file" ]; then rm -f "$sum_file"; fi
    if [ "$was_stopped" -eq 1 ] && [ "$service_active" -eq 1 ] && [ "$restarted" -eq 0 ]; then
        warn "脚本中断，尝试恢复服务"
        start_service >/dev/null 2>&1 || true
    fi
    exit "$code"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

info "目标 Agent：$AGENT_PATH"
info "架构资产：$asset"
info "下载版本：$VERSION"
curl -fL --retry 2 --connect-timeout 15 --max-time 180 \
    "$base_url/$asset" -o "$tmp_file" || die "Agent 下载失败"
curl -fL --retry 2 --connect-timeout 15 --max-time 60 \
    "$base_url/SHA256SUMS.txt" -o "$sum_file" || die "SHA256SUMS.txt 下载失败"
[ -s "$tmp_file" ] || die "下载文件为空"

# mktemp creates mode 0600; make the staged binary executable before probing it.
chmod 755 "$tmp_file" || die "无法设置临时 Agent 执行权限"

expected=$(awk -v name="$asset" '$2 == name {print $1; exit}' "$sum_file")
[ -n "$expected" ] || die "SHA256SUMS.txt 中没有 $asset"
actual=$(sha256sum "$tmp_file" | awk '{print $1}')
[ "$expected" = "$actual" ] || die "SHA256 校验失败：期望 $expected，实际 $actual"

version_output=$("$tmp_file" --version 2>&1 || true)
case "$version_output" in
    "komari-agent version "*) ;;
    *) die "新 Agent 无法执行或版本输出异常：$version_output" ;;
esac
if [ "$VERSION" != "latest" ] && [ "$version_output" != "komari-agent version $VERSION" ]; then
    die "Agent 版本与请求版本不一致：请求 $VERSION，实际 $version_output"
fi
ok "SHA256 和 --version 校验通过：$(printf '%s' "$version_output" | head -n 1)"

if [ "$DRY_RUN" -eq 1 ]; then
    ok "dry-run 完成，未修改 $AGENT_PATH"
    exit 0
fi

old_mode=$(stat -c '%a' "$AGENT_PATH" 2>/dev/null || stat -f '%Lp' "$AGENT_PATH")
old_owner=$(stat -c '%u:%g' "$AGENT_PATH" 2>/dev/null || true)
stamp=$(date -u +%Y%m%d%H%M%S)
backup_file="$AGENT_PATH.official.$stamp.bak"
cp -p "$AGENT_PATH" "$backup_file" || die "无法创建备份：$backup_file"

if [ "$service_active" -eq 1 ]; then
    info "停止 $SERVICE_UNIT"
    stop_service || die "服务停止失败，已保留原 Agent"
    was_stopped=1
fi

chmod "$old_mode" "$tmp_file"
if [ -n "$old_owner" ]; then chown "$old_owner" "$tmp_file" || die "无法保留 Agent 文件所有者"; fi
mv -f "$tmp_file" "$AGENT_PATH" || die "替换 Agent 失败，原文件仍在备份中"

if [ "$NO_RESTART" -eq 1 ]; then
    was_stopped=0
    ok "Agent 已替换；按要求未启动服务"
else
    if [ "$service_active" -eq 1 ]; then
        info "启动 $SERVICE_UNIT"
        if ! start_service; then
            warn "新 Agent 启动失败，正在回滚"
            cp -p "$backup_file" "$AGENT_PATH" || die "回滚复制失败：$backup_file"
            start_service >/dev/null 2>&1 || true
            restarted=1
            die "服务启动失败，已恢复官方 Agent；备份：$backup_file"
        fi
        restarted=1
        was_stopped=0
    fi
    ok "Agent 已替换并完成服务重启"
fi

ok "原官方 Agent 备份：$backup_file"
EOF
