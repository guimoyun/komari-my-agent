// Komari Agent UFI Tools 助手 v1.2.1 — 基于用户原版 v1.1 修改
(async () => {
    // ========== 配置区 ==========
    const PLUGIN_VERSION = '1.2.1'
    const REPO = 'guimoyun/komari-my-agent'
    const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'"
    const KOMARI_DIR = '/data/kano_KomariAgent'
    const BIN_NAME = 'komari-agent'
    const BIN_PATH = `${KOMARI_DIR}/${BIN_NAME}`
    const SERVICE_SH = `${KOMARI_DIR}/service.sh`
    const SYSTEMD_UNIT = '/etc/systemd/system/komari-agent-ufi.service'
    const BIN_PATH_FILE = `${KOMARI_DIR}/agent_bin_path`  // 记录实际使用的二进制路径
    const DEFAULT_ENDPOINT = 'https://jk.177999.xyz'
    // base64 分块字符数（4 的倍数；边传边解码，避免一次性解码大文件被 abort）
    const UPLOAD_CHUNK = 32 * 1024
    // ============================

    let isInstalled = false
    let isRunning = false
    let Log_INTERVAL = null

    // 弱口令检测（接收token入参，修复校验失效）
    const checkWeakToken = (tokenRaw) => {
        if (typeof SHA256 !== 'function' || !tokenRaw) return false
        const weakList = ["admin", "password", "666", "123456", "root"]
        const hashInput = SHA256(tokenRaw).toUpperCase()
        return weakList.some(t => SHA256(t)?.toUpperCase() === hashInput)
    }

    // 高级功能检测
    const checkAdvance = async () => {
        const res = await runShellWithRoot('whoami')
        return res.content?.includes('root') ?? false
    }

    // 保持 v1.1 安装目录不变，识别已有 Linux 安装。
    const checkInstall = async () => {
        const res = await runShellWithRoot(`[ -x ${BIN_PATH} ] && ls -l ${BIN_PATH}`)
        isInstalled = !!res.content?.trim()
        return isInstalled
    }

    // 仅检查本插件管理的服务，避免误匹配其他 Agent。
    const checkRunning = async () => {
        const res = await runShellWithRoot(`pgrep -x komari-agent >/dev/null 2>&1 && echo running || { [ -x ${SERVICE_SH} ] && ${SERVICE_SH} status || true; }`)
        isRunning = res.content?.split(/\s+/).includes('running') ?? false
        return isRunning
    }

    // 检查开机自启
    const checkBoot = async () => {
        const res = await runShellWithRoot(`systemctl is-enabled komari-agent-ufi.service 2>/dev/null || echo no`)
        return res.content.trim().startsWith('enabled')
    }

    // ========== 新增：自定义上传 Agent 二进制 ==========
    // 读取本地文件为 base64
    const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
            const r = reader.result
            resolve(typeof r === 'string' ? (r.split(',')[1] || '') : '')
        }
        reader.onerror = () => reject(new Error('文件读取失败'))
        reader.readAsDataURL(file)
    })

    // 不修改挂载选项；先验证上传文件可以在当前 Linux 设备执行。
    const ensureExecutable = async () => {
        const result = await runShellWithRoot(`chmod 755 ${BIN_PATH} && ${BIN_PATH} --version 2>&1`)
        if (!result.success) throw new Error(result.content || 'Agent 无法执行，请检查 Linux 架构和目录权限')
        await runShellWithRoot(`printf '%s' '${BIN_PATH}' > ${BIN_PATH_FILE}`)
        return BIN_PATH
    }

    const checkedShell = async (command, timeout) => {
        const result = await runShellWithRoot(command, timeout)
        if (!result?.success) throw new Error(result?.content || '命令执行失败')
        return String(result.content || '').trim()
    }
    const detectArch = async () => {
        const info = await checkedShell('uname -s; uname -m')
        const [os, arch] = info.split(/\s+/)
        if (os !== 'Linux') throw new Error('此插件仅支持 Linux')
        const value = {x86_64:'amd64', aarch64:'arm64', arm64:'arm64', armv7l:'arm', armv6l:'arm', i686:'386', i386:'386', loongarch64:'loong64', mips:'mips', mipsel:'mipsle', mips64:'mips64', mips64el:'mips64le'}[arch]
        if (!value) throw new Error(`不支持的架构：${arch}`)
        return value
    }
    const refreshBattery = async () => {
        const result = await checkedShell(`for d in /sys/class/power_supply/*; do [ -r "$d/capacity" ] || continue; t=$(cat "$d/type" 2>/dev/null); case "$t:$(basename "$d")" in Battery:*|*:BAT*|*:battery) printf '%s|%s|%s\\n' "$(basename "$d")" "$(cat "$d/capacity")" "$(cat "$d/status" 2>/dev/null)";; esac; done; true`)
        const states = {Charging:'充电中', Discharging:'放电中', Full:'已充满', 'Not charging':'未充电', Unknown:'状态未知'}
        const values = result.split('\n').filter(Boolean).map(line => {
            const [name, raw, state] = line.split('|')
            if (!/^\d+$/.test(raw) || Number(raw) > 100) return ''
            return `${name}：${Number(raw)}%（${states[state] || state || '状态未知'}）`
        }).filter(Boolean)
        const element = document.querySelector('#komari_battery')
        if (element) element.textContent = values.join('；') || '未检测到电池'
    }
    const downloadAgent = async () => {
        const arch = await detectArch()
        const release = JSON.parse(await checkedShell(`curl -fsSL --connect-timeout 10 --max-time 30 https://api.github.com/repos/${REPO}/releases/latest`, 35000))
        if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) throw new Error('未找到正式版本')
        const assetName = `komari-agent-linux-${arch}`
        if (!(release.assets || []).some(asset => asset.name === assetName)) throw new Error(`Release 中缺少 ${assetName}`)
        const url = `https://github.com/${REPO}/releases/download/${release.tag_name}`
        await checkedShell(`mkdir -p ${KOMARI_DIR} && curl -fL --retry 2 --connect-timeout 10 --max-time 180 ${quote(url + '/' + assetName)} -o ${BIN_PATH}.new`, 190000)
        await checkedShell(`curl -fsSL --connect-timeout 10 --max-time 30 ${quote(url + '/SHA256SUMS.txt')} -o ${KOMARI_DIR}/SHA256SUMS.download`, 35000)
        await checkedShell(`expected=$(awk -v name=${quote(assetName)} '$2==name {print $1; exit}' ${KOMARI_DIR}/SHA256SUMS.download); actual=$(sha256sum ${BIN_PATH}.new | awk '{print $1}'); [ -n "$expected" ] && [ "$expected" = "$actual" ]`)
        const version = await checkedShell(`chmod 755 ${BIN_PATH}.new && ${BIN_PATH}.new --version`)
        if (version !== `komari-agent version ${release.tag_name}`) throw new Error('Agent 与 Release 版本不一致')
        await checkedShell(`printf '%s' ${quote(release.tag_name)} > ${KOMARI_DIR}/latest-version`)
        return release.tag_name
    }
    // 下载/上传完整并验证后才替换，失败保留旧程序。
    const replaceAgent = async () => {
        const wasRunning = await checkRunning()
        // Legacy v1.1 service.sh used an Android-only shebang; a failed stop must
        // not prevent the verified Linux binary from being staged into place.
        await runShellWithRoot(`[ ! -f ${SERVICE_SH} ] || ${SERVICE_SH} stop`)
        // Stop only processes whose command line contains this plugin's fixed
        // absolute paths, including a watchdog left by the v1.1 script.
        await runShellWithRoot(`pkill -f ${quote(SERVICE_SH)} 2>/dev/null || true; pkill -f ${quote(BIN_PATH)} 2>/dev/null || true; sleep 1`)
        const hadBinary = await checkedShell(`[ -f ${BIN_PATH} ] && echo yes || echo no`) === 'yes'
        try {
            if (hadBinary) await checkedShell(`cp -p ${BIN_PATH} ${BIN_PATH}.bak`)
            await checkedShell(`mv -f ${BIN_PATH}.new ${BIN_PATH}`)
            await ensureExecutable()
            if (wasRunning) await checkedShell(`${SERVICE_SH} start`)
        } catch (error) {
            if (hadBinary) await runShellWithRoot(`mv -f ${BIN_PATH}.bak ${BIN_PATH}`)
            if (wasRunning) await runShellWithRoot(`${SERVICE_SH} start`)
            throw error
        }
    }

    // 分块上传：每块 base64 立即解码追加到二进制文件，避免一次性解码被 abort
    const uploadAgentBinary = async (file) => {
        if (!await checkAdvance()) {
            createToast('❌ 未开启高级功能，无法上传！', 'red')
            return false
        }

        createToast(`📤 读取文件：${file.name}`)
        let base64
        try {
            base64 = await readFileAsBase64(file)
        } catch (e) {
            createToast('❌ 文件读取失败', 'red')
            return false
        }
        if (!base64) {
            createToast('❌ 文件内容为空', 'red')
            return false
        }

        // 初始化目录和空文件（拆开执行）
        await runShellWithRoot(`mkdir -p ${KOMARI_DIR}`)
        await checkedShell(`rm -f ${BIN_PATH}.new`)
        await checkedShell(`: > ${BIN_PATH}.new`)

        const total = Math.ceil(base64.length / UPLOAD_CHUNK)
        for (let i = 0, n = 0; i < base64.length; i += UPLOAD_CHUNK, n++) {
            const part = base64.slice(i, i + UPLOAD_CHUNK)
            // 边传边解码：单条命令只处理 32KB，不会被 abort
            const cmd = `printf '%s' '${part}' | base64 -d >> ${BIN_PATH}.new`
            let res = await runShellWithRoot(cmd)
            if (!res.success) {
                createToast(`❌ 上传失败（第 ${n + 1}/${total} 块），旧 Agent 未被替换`, 'red', 6000)
                return false
            }
            if (n % 10 === 0 || n === total - 1)
                createToast(`📤 上传中 ${n + 1}/${total} ...`)
        }

        // 单独设置权限（拆开执行）
        createToast('🔑 设置执行权限...')
        await checkedShell(`chmod 755 ${BIN_PATH}.new && ${BIN_PATH}.new --version`)
        const lsRes = await runShellWithRoot(`ls -l ${BIN_PATH}.new`)
        createToast(`📄 ${(lsRes.content || '').trim().split('\n').pop()}`, 'yellow')

        // 【修复 Permission denied】探测执行权限并自动兜底
        createToast('🔍 检测执行权限...')
        await replaceAgent()
        const finalBin = BIN_PATH

        createToast(`✅ 已上传：${file.name}（${(file.size / 1024 / 1024).toFixed(2)} MB）→ ${finalBin}`, 'green', 6000)
        return true
    }
    // ================================================

    // 沿用原 service.sh 管理方式，Linux /bin/sh + 专属 PID，避免 pkill 误杀。
    const genServiceSh = (endpoint, token) => `#!/bin/sh
AGENT_BIN="${BIN_PATH}"
PID="${KOMARI_DIR}/watchdog.pid"
CHILD="${KOMARI_DIR}/agent.pid"
case "$1" in
  start)
    if [ -s "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then echo running; exit 0; fi
    nohup "$0" run >/dev/null 2>&1 </dev/null & echo $! > "$PID"
    ;;
  run)
    trap '[ ! -s "$CHILD" ] || kill "$(cat "$CHILD")" 2>/dev/null; rm -f "$PID" "$CHILD"; exit 0' TERM INT HUP
    cd ${KOMARI_DIR} || exit 1
    while :; do
      battery_args=
      for d in /sys/class/power_supply/*; do
        [ -r "$d/capacity" ] || continue
        type=$(cat "$d/type" 2>/dev/null)
        case "$type:$(basename "$d")" in Battery:*|*:BAT*|*:battery) battery_args=--battery; break;; esac
      done
      "$AGENT_BIN" -e ${quote(endpoint)} -t ${quote(token)} --disable-auto-update $battery_args >> ${KOMARI_DIR}/agent.log 2>&1 &
      child=$!; echo "$child" > "$CHILD"; wait "$child"
      rm -f "$CHILD"; sleep 5
    done
    ;;
  stop)
    [ ! -s "$PID" ] || kill "$(cat "$PID")" 2>/dev/null
    [ ! -s "$CHILD" ] || kill "$(cat "$CHILD")" 2>/dev/null
    rm -f "$PID" "$CHILD"
    ;;
  restart) "$0" stop; sleep 1; "$0" start ;;
  status)
    if [ -s "$CHILD" ] && kill -0 "$(cat "$CHILD")" 2>/dev/null; then echo running; else echo stopped; fi
    ;;
esac
`

    // 安装按钮
    const installBtn = document.createElement('button')
    installBtn.textContent = '安装Agent'
    installBtn.onclick = async () => {
        const tokenInput = document.querySelector('#komari_token')?.value?.trim()
        if (checkWeakToken(tokenInput))
            return createToast('⚠️ 检测到弱口令，请先修改为复杂口令再操作！', 'red', 8000)
        if (!await checkAdvance())
            return createToast('❌ 未开启高级功能，无法安装！', 'red')
        if (await checkInstall())
            return createToast('✅ Agent已安装，无需重复安装', 'yellow')

        const endpoint = document.querySelector('#komari_endpoint')?.value?.trim() || DEFAULT_ENDPOINT
        const token = tokenInput
        if (!token) return createToast('⚠️ 请先填写Agent令牌！', 'red')

        createToast('📦 创建目录...')
        await runShellWithRoot(`mkdir -p ${KOMARI_DIR}`)

        const customFile = document.querySelector('#komari_agent_file')?.files?.[0]
        if (customFile) {
            if (!await uploadAgentBinary(customFile)) return
            createToast('✅ 已使用自定义上传的 Agent 二进制', 'green')
        } else {
            createToast('📥 从本仓库下载 Linux Agent...')
            await downloadAgent()
            await replaceAgent()
        }

        createToast('📝 生成服务脚本...')
        await runShellWithRoot(`
            cat > ${SERVICE_SH} << 'EOF'
${genServiceSh(endpoint, token)}
EOF
            chmod 700 ${SERVICE_SH}
        `)

        createToast('🚀 启动Agent...')
        const startRes = await runShellWithRoot(`${SERVICE_SH} start`)
        if (!startRes.success) return createToast('❌ 启动失败，请查看日志', 'red')

        createToast('✅ Komari Agent 安装并启动成功！', 'green', 5000)
        checkInstall()
        refreshUI()
    }

    // 【新增】单独上传/替换 Agent 按钮（上传后自动重写 service.sh 并重启）
    const uploadBtn = document.createElement('button')
    uploadBtn.textContent = '上传/替换Agent'
    uploadBtn.onclick = async () => {
        const file = document.querySelector('#komari_agent_file')?.files?.[0]
        if (!file) return createToast('⚠️ 请先选择本地 Agent 二进制文件！', 'yellow')
        if (await uploadAgentBinary(file)) {
            isInstalled = true
            const endpoint = document.querySelector('#komari_endpoint')?.value?.trim() || DEFAULT_ENDPOINT
            const token = document.querySelector('#komari_token')?.value?.trim()
            if (token) {
                await runShellWithRoot(`${SERVICE_SH} stop`)
                await runShellWithRoot(`
                    cat > ${SERVICE_SH} << 'EOF'
${genServiceSh(endpoint, token)}
EOF
                    chmod 700 ${SERVICE_SH}
                `)
                await runShellWithRoot(`${SERVICE_SH} start`)
                createToast('🔄 已重写服务脚本并重启', 'green')
            }
            refreshUI()
        }
    }

    const updateBtn = document.createElement('button')
    updateBtn.textContent = '检查并更新 Agent'
    updateBtn.onclick = async () => {
        if (!await checkAdvance()) return createToast('❌ 请先开启 root 权限', 'red')
        if (!await checkInstall()) return createToast('请先安装 Agent', 'yellow')
        const version = await downloadAgent()
        const current = await checkedShell(`${BIN_PATH} --version`)
        if (current === `komari-agent version ${version}`) {
            await runShellWithRoot(`rm -f ${BIN_PATH}.new`)
            return createToast(`已是最新版本 ${version}`, 'green')
        }
        await replaceAgent()
        createToast(`✅ 已更新至 ${version}`, 'green', 6000)
        await refreshUI()
    }

    // 卸载按钮
    const uninstallBtn = document.createElement('button')
    let uCount = 0, uTimer = null
    uninstallBtn.textContent = '卸载Agent'
    uninstallBtn.onclick = async () => {
        if (!await checkAdvance())
            return createToast('❌ 未开启高级功能！', 'red')
        if (uTimer) clearTimeout(uTimer)
        uTimer = setTimeout(() => { uCount = 0 }, 2000)
        if (uCount++ < 3)
            return createToast(`⚠️ 再点${3-uCount}次确认卸载`, 'yellow')

        createToast('🛑 停止服务...')
        await runShellWithRoot(`${SERVICE_SH} stop`)

        createToast('🗑️ 清理文件...')
        await runShellWithRoot(`
            rm -rf ${KOMARI_DIR}
            systemctl disable --now komari-agent-ufi.service 2>/dev/null || true
            rm -f ${SYSTEMD_UNIT}
            systemctl daemon-reload 2>/dev/null || true
        `)

        createToast('✅ 卸载成功', 'green')
        isInstalled = false
        refreshUI()
    }

    // 启动/停止按钮
    const startBtn = document.createElement('button')
    startBtn.textContent = '启动'
    startBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        const res = await runShellWithRoot(`${SERVICE_SH} start`)
        createToast(res.success ? '✅ 已启动' : '❌ 启动失败', res.success ? 'green' : 'red')
        refreshUI()
    }

    const stopBtn = document.createElement('button')
    stopBtn.textContent = '停止'
    stopBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        const res = await runShellWithRoot(`${SERVICE_SH} stop`)
        createToast(res.success ? '✅ 已停止' : '❌ 停止失败', res.success ? 'green' : 'red')
        refreshUI()
    }

    const restartBtn = document.createElement('button')
    restartBtn.textContent = '重启'
    restartBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        await runShellWithRoot(`${SERVICE_SH} stop`)
        await runShellWithRoot(`${SERVICE_SH} start`)
        createToast('✅ 已重启', 'green')
        refreshUI()
    }

    // 诊断按钮【方便排查 Permission denied】
    const diagBtn = document.createElement('button')
    diagBtn.textContent = '诊断'
    diagBtn.onclick = async () => {
        const res = await runShellWithRoot(`
            echo "=== Linux / 架构 ==="; uname -a
            echo "=== 权限 ==="; id
            echo "=== Agent 文件 ==="; ls -l ${BIN_PATH} ${SERVICE_SH} 2>&1
            echo "=== Agent 版本 ==="; ${BIN_PATH} --version 2>&1 || true
            echo "=== 服务状态 ==="; ${SERVICE_SH} status 2>&1 || true
            echo "=== 进程 ==="; pgrep -ax komari-agent || echo '无'
            echo "=== systemd ==="; systemctl status komari-agent-ufi.service --no-pager 2>&1 | tail -n 12 || true
        `)
        const log = document.querySelector('#KomariAgent_log')
        if (log) { log.value = res.content || '无输出'; log.scrollTop = log.scrollHeight }
        createToast('诊断结果已输出到日志框', 'green')
    }

    // 开机自启开关
    const bootBtn = document.createElement('button')
    bootBtn.textContent = '开机自启'
    bootBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        const isBoot = await checkBoot()
        if (isBoot) {
            await runShellWithRoot(`systemctl disable --now komari-agent-ufi.service`)
            bootBtn.style.background = ''
            createToast('已取消开机自启', 'green')
        } else {
            const unit = `[Unit]\nDescription=Komari Agent managed by UFI Tools\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=${SERVICE_SH} start\nExecStop=${SERVICE_SH} stop\n\n[Install]\nWantedBy=multi-user.target\n`
            const encoded = btoa(unescape(encodeURIComponent(unit)))
            await checkedShell(`printf '%s' '${encoded}' | base64 -d > ${SYSTEMD_UNIT} && chmod 644 ${SYSTEMD_UNIT} && systemctl daemon-reload && systemctl enable --now komari-agent-ufi.service`)
            bootBtn.style.background = 'var(--dark-btn-color-active)'
            createToast('已设置 systemd 开机自启', 'green')
        }
    }

    // 日志刷新
    const refreshLog = async () => {
        const logArea = document.querySelector('#KomariAgent_log')
        if (!logArea) return
        const res = await runShellWithRoot(`tail -n 30 ${KOMARI_DIR}/agent.log`)
        logArea.value = res.content || '暂无日志'
        logArea.scrollTop = logArea.scrollHeight
    }

    // 状态刷新
    const refreshUI = async () => {
        await checkInstall()
        await checkRunning()
        await refreshBattery()
        const versionResult = await runShellWithRoot(`[ ! -x ${BIN_PATH} ] || ${BIN_PATH} --version`)
        const status = document.querySelector('#komari_agent_status')
        if (status) status.textContent = `${versionResult.content?.trim() || '未安装'} · ${isRunning ? '运行中' : '已停止'}`
        const isBoot = await checkBoot()
        bootBtn.style.background = isBoot ? 'var(--dark-btn-color-active)' : ''
        if (isInstalled) {
            installBtn.disabled = true
            installBtn.textContent = '已安装'
        } else {
            installBtn.disabled = false
            installBtn.textContent = '安装Agent'
        }
    }

    // UFI Tools 有些版本在插件脚本执行时还没有完成主界面挂载。
    // 原版只查询一次会静默失去整个界面；等待后再挂载，并保留 body 回退。
    const waitForMount = async () => {
        for (let i = 0; i < 40; i++) {
            const element = document.querySelector('.functions-container')
            if (element) return element
            await new Promise(resolve => setTimeout(resolve, 250))
        }
        return document.body
    }
    const mount = await waitForMount()
    if (!mount) throw new Error('找不到 UFI Tools 页面容器')
    // 插入UI
    const uiHTML = `
    <div id="IFRAME_KANO_KomariAgent" style="width:100%;margin-top:10px;">
        <div class="title"><strong>Komari Agent UFI Tools 助手 v${PLUGIN_VERSION}</strong>
            <div style="display:inline-block;" id="collapse_KomariAgent_btn"></div>
        </div>
        <div class="collapse" id="collapse_KomariAgent" data-name="close" style="height:0;overflow:hidden;">
            <div class="collapse_box">
                <div id="KomariAgent_action_box" style="margin-bottom:10px;display:flex;gap:10px;flex-wrap:wrap;"></div>
                <ul class="deviceList">
                    <li style="padding:10px;display:grid;grid-template-columns:1fr 1fr;gap:8px;">
                        <div>
                            <div class="title">⚙️ 配置</div>
                            <div style="margin:5px 0;">
                                <label style="font-size:12px;">服务端地址：</label>
                                <input id="komari_endpoint" style="width:100%;padding:4px;margin-top:2px;"
                                    placeholder="https://xxx:25774" value="${DEFAULT_ENDPOINT}"/>
                            </div>
                            <div style="margin:5px 0;">
                                <label style="font-size:12px;">Agent令牌：</label>
                                <input id="komari_token" style="width:100%;padding:4px;margin-top:2px;"
                                    placeholder="从Komari管理后台获取" type="password"/>
                            </div>
                            <div style="margin:5px 0;">
                                <label style="font-size:12px;">自定义 Agent 二进制（选填）：</label>
                                <input id="komari_agent_file" type="file"
                                    style="width:100%;padding:4px;margin-top:2px;font-size:11px;" />
                                <div style="font-size:11px;color:#888;">
                                    选中后安装将使用该文件，不再从 GitHub 下载；也可单独点「上传/替换Agent」
                                </div>
                            </div>
                            <div style="margin-top:10px;font-size:11px;color:#888;">
                                💡 安装前请先填写服务端地址和令牌，再点「安装Agent」<br>
                                系统：Linux | 架构自动识别<br>
                                <span id="komari_agent_status">读取 Agent 状态中…</span><br>
                                电量：<span id="komari_battery">读取中…</span><br>
                                ✅ 自定义上传（边传边解码） | ✅ 更新按钮与校验和验证 | ✅ 禁用自动更新 | ✅ Linux systemd 自启 | ✅ 进程看门狗
                            </div>
                        </div>
                        <div>
                            <div class="title">📋 日志
                                <button onclick="refreshKomariLog()" style="margin:0 4px;padding:2px 6px;">刷新</button>
                            </div>
                            <textarea id="KomariAgent_log" readonly style="width:100%;height:200px;font-size:11px;padding:6px;border-radius:8px;background:transparent;"></textarea>
                        </div>
                    </li>
                </ul>
            </div>
        </div>
    </div>`
    mount.insertAdjacentHTML(mount === document.body ? 'beforeend' : 'afterend', uiHTML)

    const box = document.querySelector('#KomariAgent_action_box')
    ;[installBtn, uploadBtn, updateBtn, uninstallBtn, startBtn, stopBtn, restartBtn, diagBtn, bootBtn].forEach(b => box?.appendChild(b))

    let actionBusy = false
    ;[installBtn, uploadBtn, updateBtn, uninstallBtn, startBtn, stopBtn, restartBtn, diagBtn, bootBtn].forEach(button => {
        const handler = button.onclick
        button.onclick = async () => {
            if (actionBusy) return
            actionBusy = true
            try { await handler() }
            catch (error) { createToast(`❌ ${error.message || error}`, 'red', 8000) }
            finally { actionBusy = false }
        }
    })

    const onCollapse = async (open) => {
        if (open) {
            refreshUI()
            if (Log_INTERVAL) clearInterval(Log_INTERVAL)
            Log_INTERVAL = setInterval(() => { refreshLog().catch(() => {}); refreshUI().catch(() => {}) }, 3000)
        } else {
            clearInterval(Log_INTERVAL)
            Log_INTERVAL = null
        }
    }
    if (typeof collapseGen === 'function') {
        collapseGen('#collapse_KomariAgent_btn', '#collapse_KomariAgent', '#collapse_KomariAgent', onCollapse)
    } else {
        // Older/minimal UFI Tools builds may not expose collapseGen.
        const toggle = document.querySelector('#collapse_KomariAgent_btn')
        const panel = document.querySelector('#collapse_KomariAgent')
        if (toggle && panel) {
            toggle.textContent = '展开'
            toggle.style.cursor = 'pointer'
            toggle.onclick = async () => {
                const open = panel.dataset.name === 'close'
                panel.dataset.name = open ? 'open' : 'close'
                panel.style.height = open ? 'auto' : '0'
                toggle.textContent = open ? '收起' : '展开'
                await onCollapse(open)
            }
        }
    }

    window.refreshKomariLog = refreshLog
    window.uploadKomariAgent = () => uploadBtn.onclick()

    await refreshUI()
})().catch(error => { if (typeof createToast === 'function') createToast(`插件加载失败：${error.message || error}`, 'red', 8000) })
