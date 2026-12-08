#!/bin/sh
# ============================================================
# Komari 设备电量上报脚本  v1.0
# 适用: Android / Termux / 随身WiFi(UFI-TOOLS) 等能跑 dumpsys 的设备
# 接口: POST https://jk.177999.xyz/api/cpu-model/battery
#
# 用法:
#   sh report_batt.sh            上报一次（先跑这个测试）
#   sh report_batt.sh daemon     常驻循环，每 60 秒上报一次
#   sh report_batt.sh cron       写入 Termux cron（每分钟）
#   sh report_batt.sh uninstall  移除 cron 任务
# ============================================================

# ---------- 配置区（按需修改）----------
UUID="a0a4db23-b458-466e-b5e8-978668055975"
API="https://jk.177999.xyz/api/cpu-model/battery"
TOKEN=""                 # 插件若设置了上报密钥，填这里；没设置就留空
INTERVAL=60              # daemon 模式间隔秒数
TIMEOUT=8                # 单次请求超时秒数
LOG_FILE=""              # 日志路径，留空=不写日志，如 /data/komari/batt.log
_SELF="$(cd "$(dirname "$0")" 2>/dev/null && pwd)/$(basename "$0")"
CRON_LINE="* * * * * sh $_SELF >/dev/null 2>&1"
# --------------------------------------

log() {
  [ -n "$LOG_FILE" ] || return 0
  echo "[$(date '+%m-%d %H:%M:%S')] $*" >> "$LOG_FILE" 2>/dev/null
}

# 找 curl：PATH → UFI-TOOLS 自带 → Android/系统常见路径
find_curl() {
  c=$(command -v curl 2>/dev/null)
  [ -n "$c" ] && { echo "$c"; return; }
  for c in /data/data/com.minikano.f50_sms/files/curl \
           /system/bin/curl /vendor/bin/curl /usr/bin/curl /bin/curl; do
    [ -x "$c" ] && { echo "$c"; return; }
  done
  echo ""
}

report_once() {
  CURL=$(find_curl)
  if [ -z "$CURL" ]; then
    log "未找到 curl"
    echo "错误: 未找到 curl（可把路径写进 find_curl 列表）"
    return 1
  fi

  # 一次读取，避免两次 dumpsys 结果不一致
  BATT=$(dumpsys battery 2>/dev/null)
  if [ -z "$BATT" ]; then
    log "dumpsys battery 无输出"
    echo "错误: 无法读取电池信息（dumpsys battery 无输出）"
    return 1
  fi

  LEVEL=$(echo "$BATT"  | awk -F: '/level:/{gsub(/[^0-9]/,"",$2);print $2;exit}')
  STATUS=$(echo "$BATT" | awk -F: '/status:/{gsub(/[^0-9]/,"",$2);print $2;exit}')

  case "$LEVEL" in
    ''|*[!0-9]*) log "电量数值异常: $LEVEL"; echo "错误: 电量数值异常"; return 1 ;;
  esac
  [ "$LEVEL" -ge 0 ] 2>/dev/null || LEVEL=0
  [ "$LEVEL" -le 100 ] 2>/dev/null || LEVEL=100

  # Android 充电状态: 2=充电中, 5=已充满(仍插电)
  if [ "$STATUS" = "2" ] || [ "$STATUS" = "5" ]; then
    CHARGING=true
  else
    CHARGING=false
  fi

  if [ -n "$TOKEN" ]; then
    PAYLOAD="{\"uuid\":\"$UUID\",\"level\":$LEVEL,\"charging\":$CHARGING,\"token\":\"$TOKEN\"}"
  else
    PAYLOAD="{\"uuid\":\"$UUID\",\"level\":$LEVEL,\"charging\":$CHARGING}"
  fi

  RESP=$("$CURL" -sS -m "$TIMEOUT" -X POST "$API" \
    -H "Content-Type: application/json" -d "$PAYLOAD" 2>&1)
  RC=$?
  if [ $RC -eq 0 ]; then
    log "OK level=$LEVEL charging=$CHARGING resp=$RESP"
    echo "上报成功: ${LEVEL}% charging=$CHARGING | $RESP"
  else
    log "FAIL rc=$RC resp=$RESP"
    echo "上报失败(rc=$RC): $RESP"
  fi
  return $RC
}

case "$1" in
  daemon)
    echo "常驻模式启动，每 ${INTERVAL}s 上报一次（Ctrl+C 停止）"
    while :; do
      report_once
      sleep "$INTERVAL"
    done
    ;;
  cron)
    if ! command -v crontab >/dev/null 2>&1; then
      echo "未找到 crontab，请先安装: pkg install termux-cron"; exit 1
    fi
    (crontab -l 2>/dev/null | grep -v 'report_batt.sh'; echo "$CRON_LINE") | crontab -
    echo "已写入 cron: $CRON_LINE"
    echo "启动 cron 服务: cron"
    ;;
  uninstall)
    if ! command -v crontab >/dev/null 2>&1; then exit 1; fi
    crontab -l 2>/dev/null | grep -v 'report_batt.sh' | crontab -
    echo "已移除 cron 任务"
    ;;
  *)
    report_once
    ;;
esac
