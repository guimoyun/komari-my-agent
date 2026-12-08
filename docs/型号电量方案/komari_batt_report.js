//<script>
// ============================================================
// Komari 电量上报插件 (UFI-TOOLS)
// 设备端生成 daemon 脚本，每 60 秒上报一次电量到 Komari
// 接口: POST https://jk.177999.xyz/api/cpu-model/battery
// ============================================================
(async () => {
    if (document.querySelector('#KANO_KOMARI_BATT_PANEL')) return

    // ===================== 配置区 =====================
    const UUID = 'a0a4db23-b458-466e-b5e8-978668055975'
    const API = 'https://jk.177999.xyz/api/cpu-model/battery'
    const TOKEN = ''          // 插件若设置了上报密钥，填这里
    const INTERVAL = 60       // 后台上报间隔（秒）
    const DIR = '/data/komari_batt'
    const DAEMON = DIR + '/report.sh'
    const LOG = DIR + '/report.log'
    const CURL = '/data/data/com.minikano.f50_sms/files/curl'
    const BOOT = '/sdcard/ufi_tools_boot.sh'
    // ===================================================

    // daemon 脚本内容（写入设备后常驻循环）
    const DAEMON_SH = `#!/bin/sh
UUID=${UUID}
API=${API}
TOKEN=${TOKEN}
CURL=${CURL}
LOG=${LOG}
INTERVAL=${INTERVAL}
[ -x "$CURL" ] || CURL=$(command -v curl)
while :; do
  BATT=$(dumpsys battery 2>/dev/null)
  LEVEL=$(echo "$BATT" | awk -F: '/level:/{gsub(/[^0-9]/,"",$2);print $2;exit}')
  STATUS=$(echo "$BATT" | awk -F: '/status:/{gsub(/[^0-9]/,"",$2);print $2;exit}')
  if [ -n "$LEVEL" ]; then
    if [ "$STATUS" = "2" ] || [ "$STATUS" = "5" ]; then CH=true; else CH=false; fi
    if [ -n "$TOKEN" ]; then
      PAYLOAD="{\\"uuid\\":\\"$UUID\\",\\"level\\":$LEVEL,\\"charging\\":$CH,\\"token\\":\\"$TOKEN\\"}"
    else
      PAYLOAD="{\\"uuid\\":\\"$UUID\\",\\"level\\":$LEVEL,\\"charging\\":$CH}"
    fi
    RESP=$("$CURL" -sS -m 8 -X POST "$API" -H "Content-Type: application/json" -d "$PAYLOAD" 2>&1)
    echo "[$(date '+%m-%d %H:%M:%S')] level=$LEVEL charging=$CH => $RESP" >> "$LOG"
  fi
  sleep $INTERVAL
done
`

    const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

    const info = document.querySelector('#kano_batt_info')
    const setInfo = (html) => { if (info) info.innerHTML = html }

    // 读取当前电量
    const readBattery = async () => {
        const r = await runShellWithRoot(`dumpsys battery 2>/dev/null | grep -E 'level:|status:'`)
        const txt = r.content || ''
        const lm = txt.match(/level:\s*(\d+)/)
        const sm = txt.match(/status:\s*(\d+)/)
        return {
            level: lm ? parseInt(lm[1], 10) : null,
            status: sm ? parseInt(sm[1], 10) : 0,
            charging: sm ? (parseInt(sm[1], 10) === 2 || parseInt(sm[1], 10) === 5) : false
        }
    }

    // 守护进程是否在运行
    const isDaemonRunning = async () => {
        const r = await runShellWithRoot(`ps | grep '[k]omari_batt/report.sh' | head -n1`)
        return !!(r.content || '').trim()
    }

    // 刷新状态行
    const refreshStatus = async () => {
        const b = await readBattery()
        const running = await isDaemonRunning()
        const batt = b.level == null
            ? '<span style="color:#8a93a6;">读取失败</span>'
            : `<span style="color:${b.charging ? '#7ce38b' : '#9fe8ff'};font-weight:600;">${b.level}%</span>`
            + (b.charging ? ' <span style="color:#7ce38b;">⚡充电中</span>' : '')
        setInfo('电量 ' + batt + '　后台 ' + (running
            ? '<span style="color:#7ce38b;">● 运行中（每 ' + INTERVAL + 's 上报）</span>'
            : '<span style="color:#8a93a6;">○ 未启动</span>'))
    }

    // 立即上报一次
    const reportNow = async () => {
        const b = await readBattery()
        if (b.level == null) return createToast('读取电量失败，请检查 dumpsys battery', 'red')
        const obj = { uuid: UUID, level: b.level, charging: b.charging }
        if (TOKEN) obj.token = TOKEN
        const payload = JSON.stringify(obj)
        createToast('正在上报...')
        const r = await runShellWithRoot(
            `${CURL} -sS -m 8 -X POST '${API}' -H 'Content-Type: application/json' -d '${payload}'`, 15000)
        createToast((r.content || '').trim() || '上报完成（无返回）', 'green', 5000)
        refreshStatus()
    }

    // 安装并启动后台 daemon
    const startDaemon = async () => {
        createToast('正在写入后台脚本...')
        await runShellWithRoot(`mkdir -p ${DIR}`)
        const ok = await saveConfig(new File([DAEMON_SH], 'report.sh', { type: 'text/plain' }), DAEMON)
        if (!ok) return createToast('写入脚本失败', 'red')
        await runShellWithRoot(`chmod 755 ${DAEMON}`)
        const r = await runShellWithRoot(
            `pkill -f 'komari_batt/report.sh' 2>/dev/null; sleep 1; nohup sh ${DAEMON} >/dev/null 2>&1 & echo STARTED`)
        createToast((r.content || '').includes('STARTED') ? '后台上报已启动' : '启动失败', 'green', 5000)
        refreshStatus()
    }

    // 停止后台 daemon
    const stopDaemon = async () => {
        await runShellWithRoot(`pkill -f 'komari_batt/report.sh' 2>/dev/null; echo OK`)
        createToast('后台上报已停止', 'green')
        refreshStatus()
    }

    // 开机自启开关
    const toggleBoot = async () => {
        const r = await runShellWithRoot(`grep -qF '${DAEMON}' ${BOOT} 2>/dev/null; echo $?`)
        const on = (r.content || '').trim() === '0'
        if (on) {
            await runShellWithRoot(`sed -i '\\|${DAEMON}|d' ${BOOT} 2>/dev/null`)
            createToast('已取消开机自启', 'green')
        } else {
            await runShellWithRoot(`grep -qxF 'nohup sh ${DAEMON} >/dev/null 2>&1 &' ${BOOT} 2>/dev/null || echo 'nohup sh ${DAEMON} >/dev/null 2>&1 &' >> ${BOOT}`)
            createToast('已设置开机自启', 'green')
        }
    }

    // 查看日志
    const showLog = async () => {
        const r = await runShellWithRoot(`tail -n 60 ${LOG} 2>/dev/null`)
        const ta = document.querySelector('#kano_batt_log')
        if (ta) { ta.value = r.content || '（暂无日志，先点“立即上报”或启动后台）'; ta.scrollTop = ta.scrollHeight }
    }

    // ===================== 界面 =====================
    const mmContainer = document.querySelector('.functions-container')
    if (!mmContainer) return
    mmContainer.insertAdjacentHTML('afterend', `
        <div id="KANO_KOMARI_BATT_PANEL" style="width:100%;margin-top:10px;">
            <div class="title" style="margin:6px 0;">
                <strong>Komari 电量上报</strong>
                <div style="display:inline-block;" id="collapse_batt_btn"></div>
            </div>
            <div class="collapse" id="collapse_batt" data-name="close" style="height:0px;overflow:hidden;">
                <div class="collapse_box">
                    <div id="kano_batt_action_box" style="margin-bottom:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;"></div>
                    <div id="kano_batt_info" style="font-size:.72rem;color:#8a93a6;margin-bottom:8px;">读取中...</div>
                    <ul class="deviceList">
                        <li style="padding:10px;">
                            <div style="font-size:.64rem;color:#8a93a6;line-height:1.7;">
                                UUID: <b style="color:#9fe8ff;">${esc(UUID)}</b><br>
                                接口: ${esc(API)}<br>
                                说明：点【启动后台】后设备每 ${INTERVAL} 秒自动上报一次；页面关闭也持续运行。先点【立即上报】可测试接口是否通。
                            </div>
                            <div class="title" style="margin-top:8px;">
                                <span>运行日志</span>
                                <button style="margin:0 !important;padding:2px 6px;" id="kano_batt_refresh_log">刷新</button>
                            </div>
                            <textarea id="kano_batt_log" readonly style="margin-top:4px;font-size:12px !important;border:none;padding:4px;width:100%;height:140px;border-radius:10px;overflow-x:hidden;background:rgba(0,0,0,.2);color:#9fe8ff;resize:none;"></textarea>
                        </li>
                    </ul>
                </div>
            </div>
        </div>
    `)

    // ===================== 按钮挂载 =====================
    const actionBox = document.querySelector('#kano_batt_action_box')
    const mkBtn = (text, fn, title) => {
        const b = document.createElement('button')
        b.textContent = text
        if (title) b.title = title
        b.onclick = fn
        actionBox.appendChild(b)
    }
    mkBtn('立即上报', reportNow, '读取当前电量并 POST 一次')
    mkBtn('启动后台', startDaemon, '写入守护脚本并每 60 秒上报')
    mkBtn('停止后台', stopDaemon)
    mkBtn('开机自启', toggleBoot)
    mkBtn('查看日志', showLog)

    const rl = document.querySelector('#kano_batt_refresh_log')
    if (rl) rl.onclick = showLog

    // 折叠状态轮询
    let poll = null
    collapseGen('#collapse_batt_btn', '#collapse_batt', '#collapse_batt', (newVal) => {
        if (poll) { poll(); poll = null }
        if (newVal == 'open') {
            refreshStatus()
            poll = requestInterval(refreshStatus, 5000)
        }
    })
    if (localStorage.getItem('#collapse_batt') == 'open') {
        refreshStatus()
        poll = requestInterval(refreshStatus, 5000)
    }

    refreshStatus()
})()
//</script>
