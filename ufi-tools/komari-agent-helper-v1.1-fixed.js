// Komari Agent UFI Tools 助手 — 修复版 v1.1（增强）
// 以用户原版 Android 脚本为主体（/system/bin/sh、remount exec、/data/local/tmp 兜底、
// /sdcard/ufi_tools_boot.sh 自启、arm64/展锐、-u 忽略证书、看门狗），在其上新增：
//   1) 架构识别（uname -m → 本仓库 Release 资产名）
//   2) 下载源改为本仓库 guimoyun/komari-my-agent，并做 SHA256 + 版本双重校验
//   3) 「检查并更新 Agent」按钮（下载校验通过后才替换，失败保留旧程序）
//   4) 电量检测：检测 /sys/class/power_supply 自动加 --battery，界面显示电量
//   5) 温度检测保持 Agent 默认行为（CPU/SoC 温度默认采集，无需参数）
// 同时修复：命令注入转义、上传中断损坏旧程序、SHA256 未定义抛错、
// UI 挂载时机、按钮并发竞态、静默失败等原版问题。
(async () => {
    // ========== 配置区 ==========
    const PLUGIN_VERSION = '1.1-fixed'
    const REPO = 'guimoyun/komari-my-agent'              // 本仓库：下载与更新均来自这里
    const KOMARI_DIR = '/data/kano_KomariAgent'
    const BIN_NAME = 'komari-agent'
    const BIN_PATH = `${KOMARI_DIR}/${BIN_NAME}`
    const NEW_BIN = `${BIN_PATH}.new`
    const BAK_BIN = `${BIN_PATH}.bak`
    const SERVICE_SH = `${KOMARI_DIR}/service.sh`
    const WATCHDOG_PID = `${KOMARI_DIR}/watchdog.pid`
    const FALLBACK_BIN = '/data/local/tmp/komari-agent'   // Android 标准可执行目录兜底
    const BIN_PATH_FILE = `${KOMARI_DIR}/agent_bin_path`  // 记录实际使用的二进制路径
    const DEFAULT_ENDPOINT = 'https://jk.177999.xyz'
    // base64 分块字符数（4 的倍数；边传边解码，避免一次性解码大文件被 abort）
    const UPLOAD_CHUNK = 32 * 1024
    // ============================

    let isInstalled = false
    let isRunning = false
    let Log_INTERVAL = null

    // shell 单引号转义：把值安全嵌入 shell 命令（防止 endpoint/token 特殊字符注入）
    const quote = value => "'" + String(value).replace(/'/g, "'\\''") + "'"

    // 统一执行命令：失败即抛错，返回去空白输出
    const checkedShell = async (command, timeout) => {
        const res = await runShellWithRoot(command, timeout)
        if (!res?.success) throw new Error(String(res?.content || '命令执行失败').trim().slice(0, 200))
        return String(res.content || '').trim()
    }

    // 弱口令检测（接收token入参，修复校验失效：SHA256 未定义时不再抛 ReferenceError）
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

    // 读取实际生效的二进制路径（优先 agent_bin_path 记录，兼容兜底目录）
    const getActiveBin = async () => {
        const recorded = await runShellWithRoot(`[ -f ${quote(BIN_PATH_FILE)} ] && cat ${quote(BIN_PATH_FILE)} || true`)
        const p = String(recorded.content || '').trim().split(/\s+/)[0]
        return p || BIN_PATH
    }

    // 检查是否已安装（同时考虑备用路径，且必须可执行）
    const checkInstall = async () => {
        const res = await runShellWithRoot(
            `for p in ${quote(BIN_PATH)} ${quote(FALLBACK_BIN)}; do [ -x "$p" ] && { ls -l "$p"; break; }; done`
        )
        isInstalled = !!String(res.content || '').trim()
        return isInstalled
    }

    // 仅检查本插件的进程（匹配实际二进制绝对路径），避免 pgrep -f "komari-agent" 误匹配
    const checkRunning = async () => {
        const activeBin = await getActiveBin()
        const res = await runShellWithRoot(
            `pgrep -f ${quote(activeBin)} >/dev/null 2>&1 && echo running || echo stopped`
        )
        isRunning = String(res.content || '').trim().split(/\s+/).includes('running')
        return isRunning
    }

    // 检查开机自启
    const checkBoot = async () => {
        const line = quote(`${SERVICE_SH} start`)
        const res = await runShellWithRoot(`grep -qxF ${line} /sdcard/ufi_tools_boot.sh 2>/dev/null && echo yes || echo no`)
        return String(res.content || '').trim() === 'yes'
    }

    // 架构识别：uname -m → 本仓库 Release 资产用的架构名
    const detectArch = async () => {
        const info = await checkedShell('uname -s; uname -m', 10000)
        const [os, machine] = info.split(/\s+/)
        if (os !== 'Linux') throw new Error(`此插件仅支持 Linux/Android 内核，当前：${os}`)
        const map = {
            aarch64: 'arm64', arm64: 'arm64', armv8l: 'arm64',
            armv7l: 'arm', armv6l: 'arm',
            x86_64: 'amd64', i686: '386', i386: '386',
            loongarch64: 'loong64', mips: 'mips', mipsel: 'mipsle',
            mips64: 'mips64', mips64el: 'mips64le'
        }
        const arch = map[machine]
        if (!arch) throw new Error(`不支持的架构：${machine}`)
        return arch
    }

    // 电量检测：读取 /sys/class/power_supply 的电池容量与状态
    const refreshBattery = async () => {
        const cmd = `for d in /sys/class/power_supply/*; do [ -r "$d/capacity" ] || continue; ` +
            `t=$(cat "$d/type" 2>/dev/null); case "$t:$(basename "$d")" in ` +
            `Battery:*|*:BAT*|*:battery) printf '%s|%s|%s\\n' "$(basename "$d")" "$(cat "$d/capacity")" "$(cat "$d/status" 2>/dev/null)";; esac; done; true`
        const result = await checkedShell(cmd)
        const states = { Charging: '充电中', Discharging: '放电中', Full: '已充满', 'Not charging': '未充电', Unknown: '状态未知' }
        const values = result.split('\n').filter(Boolean).map(line => {
            const [name, raw, state] = line.split('|')
            if (!/^\d+$/.test(raw) || Number(raw) > 100) return ''
            return `${name}：${Number(raw)}%（${states[state] || state || '状态未知'}）`
        }).filter(Boolean)
        const el = document.querySelector('#komari_battery')
        if (el) el.textContent = values.join('；') || '未检测到电池'
    }

    // ========== 新增：自定义上传 Agent 二进制 ==========
    const readFileAsBase64 = (file) => new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => {
            const r = reader.result
            resolve(typeof r === 'string' ? (r.split(',')[1] || '') : '')
        }
        reader.onerror = () => reject(new Error('文件读取失败'))
        reader.readAsDataURL(file)
    })

    // 验证二进制可执行（宽松，兼容不同版本 --version 输出）
    const verifyBinary = async (path) => {
        const out = String((await runShellWithRoot(`chmod 755 ${quote(path)} && ${quote(path)} --version 2>&1 || true`)).content || '')
        if (/Permission denied|not found|No such file|cannot execute|Exec format error|is a directory/i.test(out)) {
            throw new Error(`二进制无法执行：${out.trim().slice(0, 120)}`)
        }
        return out.trim() || '(无版本输出，但可执行)'
    }

    // 探测执行权限：先在 /data 上 remount，仍不可执行则迁移到 /data/local/tmp 兜底。
    const ensureExecutable = async () => {
        const attempts = [BIN_PATH]
        for (const path of attempts) {
            const ok = await runShellWithRoot(`${quote(path)} --version 2>&1 || true`)
            if (!/Permission denied|not executable|Exec format error/i.test(String(ok.content || ''))) {
                await runShellWithRoot(`printf '%s' ${quote(path)} > ${quote(BIN_PATH_FILE)}`)
                return path
            }
        }
        createToast('⚠️ /data 不可执行，尝试 remount...', 'yellow', 6000)
        await runShellWithRoot('mount -o remount,exec /data 2>/dev/null || true')
        await runShellWithRoot('mount -o remount,exec / 2>/dev/null || true')
        const retry = await runShellWithRoot(`${quote(BIN_PATH)} --version 2>&1 || true`)
        if (!/Permission denied|not executable|Exec format error/i.test(String(retry.content || ''))) {
            await runShellWithRoot(`printf '%s' ${quote(BIN_PATH)} > ${quote(BIN_PATH_FILE)}`)
            return BIN_PATH
        }
        createToast('⚠️ 仍不可执行，迁移到 /data/local/tmp 兜底...', 'yellow', 8000)
        await checkedShell(`mkdir -p /data/local/tmp && cp -f ${quote(BIN_PATH)} ${quote(FALLBACK_BIN)} && chmod 755 ${quote(FALLBACK_BIN)}`)
        await verifyBinary(FALLBACK_BIN)
        await runShellWithRoot(`printf '%s' ${quote(FALLBACK_BIN)} > ${quote(BIN_PATH_FILE)}`)
        return FALLBACK_BIN
    }

    // 从本仓库下载：架构识别 + Release 资产 + SHA256 校验 + 版本校验，结果落到 .new
    const downloadAgent = async () => {
        const arch = await detectArch()
        createToast(`ℹ️ 检测到架构：${arch}`, 'yellow')
        const release = JSON.parse(await checkedShell(
            `curl -fsSL --connect-timeout 10 --max-time 30 ${quote(`https://api.github.com/repos/${REPO}/releases/latest`)}`, 35000
        ))
        if (release.draft || release.prerelease || !/^v\d+\.\d+\.\d+$/.test(release.tag_name)) {
            throw new Error('本仓库未找到正式版本')
        }
        const assetName = `komari-agent-linux-${arch}`
        if (!(release.assets || []).some(a => a.name === assetName)) {
            throw new Error(`Release 中缺少 ${assetName}`)
        }
        const url = `https://github.com/${REPO}/releases/download/${release.tag_name}`
        await checkedShell(`mkdir -p ${quote(KOMARI_DIR)}`, 10000)
        await checkedShell(
            `curl -fL --retry 2 --connect-timeout 10 --max-time 180 ${quote(`${url}/${assetName}`)} -o ${quote(NEW_BIN)}`, 190000
        )
        await checkedShell(
            `curl -fsSL --connect-timeout 10 --max-time 30 ${quote(`${url}/SHA256SUMS.txt`)} -o ${quote(`${KOMARI_DIR}/SHA256SUMS.download`)}`, 35000
        )
        await checkedShell(
            `expected=$(awk -v name=${quote(assetName)} '$2==name {print $1; exit}' ${quote(`${KOMARI_DIR}/SHA256SUMS.download`)}); ` +
            `actual=$(sha256sum ${quote(NEW_BIN)} | awk '{print $1}'); [ -n "$expected" ] && [ "$expected" = "$actual" ]`
        )
        const version = await checkedShell(`chmod 755 ${quote(NEW_BIN)} && ${quote(NEW_BIN)} --version 2>&1 || true`)
        if (!version.includes(release.tag_name)) throw new Error(`Agent 版本与 Release 不一致：${version}`)
        createToast(`✅ SHA256 / 版本校验通过：${release.tag_name}`, 'green')
        return release.tag_name
    }

    // 验证 .new 成功后原子替换，失败保留旧程序（修复上传中断损坏与竞态）
    const replaceAgent = async () => {
        const wasRunning = await checkRunning()
        await runShellWithRoot(`[ -f ${quote(SERVICE_SH)} ] && ${quote(SERVICE_SH)} stop || true`)
        const activeBin = await getActiveBin()
        await runShellWithRoot(`pkill -f ${quote(activeBin)} 2>/dev/null || true; sleep 1`)
        const hadBinary = String((await runShellWithRoot(`[ -f ${quote(activeBin)} ] && echo yes || echo no`)).content || '').trim() === 'yes'
        const hasNew = String((await runShellWithRoot(`[ -f ${quote(NEW_BIN)} ] && echo yes || echo no`)).content || '').trim() === 'yes'
        if (!hasNew) throw new Error('没有可替换的新程序')
        try {
            if (hadBinary) await checkedShell(`cp -p ${quote(activeBin)} ${quote(BAK_BIN)}`)
            await checkedShell(`mv -f ${quote(NEW_BIN)} ${quote(activeBin)}`)
            await ensureExecutable()
            if (wasRunning) await checkedShell(`${quote(SERVICE_SH)} start`)
        } catch (error) {
            if (hadBinary) await runShellWithRoot(`mv -f ${quote(BAK_BIN)} ${quote(activeBin)} || true`)
            if (wasRunning) await runShellWithRoot(`${quote(SERVICE_SH)} start || true`)
            throw error
        }
    }

    // 分块上传：每块 base64 立即解码追加到 .new，避免一次性解码被 abort。
    const uploadAgentBinary = async (file) => {
        if (!await checkAdvance()) {
            createToast('❌ 未开启高级功能，无法上传！', 'red')
            return false
        }
        createToast('🛑 暂停服务...')
        await runShellWithRoot(`[ -f ${quote(SERVICE_SH)} ] && ${quote(SERVICE_SH)} stop || true`)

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

        await runShellWithRoot(`mkdir -p ${quote(KOMARI_DIR)}`)
        await checkedShell(`rm -f ${quote(NEW_BIN)}`)
        await checkedShell(`: > ${quote(NEW_BIN)}`)

        const total = Math.ceil(base64.length / UPLOAD_CHUNK)
        for (let i = 0, n = 0; i < base64.length; i += UPLOAD_CHUNK, n++) {
            const part = base64.slice(i, i + UPLOAD_CHUNK)
            const cmd = `printf '%s' '${part}' | base64 -d >> ${quote(NEW_BIN)}`
            let res = await runShellWithRoot(cmd)
            if (!res.success) {
                res = await runShellWithRoot(cmd) // 失败重试一次
            }
            if (!res.success) {
                createToast(`❌ 上传失败（第 ${n + 1}/${total} 块），旧 Agent 未被替换`, 'red', 6000)
                await runShellWithRoot(`rm -f ${quote(NEW_BIN)}`)
                return false
            }
            if (n % 10 === 0 || n === total - 1)
                createToast(`📤 上传中 ${n + 1}/${total} ...`)
        }

        createToast('🔑 校验执行权限...')
        try {
            const version = await verifyBinary(NEW_BIN)
            const lsRes = await runShellWithRoot(`ls -l ${quote(NEW_BIN)}`)
            createToast(`📄 ${String(lsRes.content || '').trim().split('\n').pop()} · ${version.slice(0, 40)}`, 'yellow')
            await replaceAgent()
        } catch (e) {
            createToast(`❌ ${e.message}`, 'red', 6000)
            await runShellWithRoot(`rm -f ${quote(NEW_BIN)}`)
            return false
        }

        createToast(`✅ 已上传：${file.name}（${(file.size / 1024 / 1024).toFixed(2)} MB）→ ${await getActiveBin()}`, 'green', 6000)
        return true
    }
    // ================================================

    // 生成 service.sh：Android /system/bin/sh + 看门狗循环 + 电量检测 + 权限兜底 + 禁用自动更新
    // 温度检测保持 Agent 默认（CPU/SoC 温度走 CPU_Temp 通道，无需参数；不加 --gpu）
    const genServiceSh = (endpoint, token) => `#!/system/bin/sh
AGENT_BIN="${KOMARI_DIR}/${BIN_NAME}"
[ -f "${BIN_PATH_FILE}" ] && AGENT_BIN=$(cat "${BIN_PATH_FILE}")
PID="${WATCHDOG_PID}"
case "$1" in
  start)
    if [ -s "$PID" ] && kill -0 "$(cat "$PID")" 2>/dev/null; then echo running; exit 0; fi
    cd ${KOMARI_DIR} || exit 1
    # 启动前兜底修复权限
    chmod 755 "$AGENT_BIN" 2>/dev/null
    if [ ! -x "$AGENT_BIN" ]; then
        mount -o remount,exec /data 2>/dev/null
        chmod 755 "$AGENT_BIN" 2>/dev/null
    fi
    # 守护循环：进程退出自动 5 秒后重启
    ( while true; do
        battery_args=
        for d in /sys/class/power_supply/*; do
            [ -r "$d/capacity" ] || continue
            t=$(cat "$d/type" 2>/dev/null)
            case "$t:$(basename "$d")" in Battery:*|*:BAT*|*:battery) battery_args=--battery; break;; esac
        done
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] Komari Agent starting ($AGENT_BIN)..." >> ${KOMARI_DIR}/agent.log
        "$AGENT_BIN" -u -e ${quote(endpoint)} -t ${quote(token)} --disable-auto-update $battery_args >> ${KOMARI_DIR}/agent.log 2>&1
        echo "[$(date '+%Y-%m-%d %H:%M:%S')] Komari Agent exited! Restart after 5s" >> ${KOMARI_DIR}/agent.log
        sleep 5
      done ) >/dev/null 2>&1 </dev/null &
    echo $! > "$PID"
    echo "Komari Agent started, watchdog PID: $(cat "$PID")"
    ;;
  stop)
    [ -s "$PID" ] && kill "$(cat "$PID")" 2>/dev/null
    pkill -f "$AGENT_BIN" 2>/dev/null
    rm -f "$PID"
    echo "Komari Agent and watchdog stopped"
    ;;
  restart)
    $0 stop
    sleep 1
    $0 start
    ;;
  status)
    pgrep -f "$AGENT_BIN" >/dev/null && echo "running" || echo "stopped"
    ;;
esac
`

    // base64 写入服务脚本，避免 heredoc 被 endpoint/token 中特殊字符破坏
    const writeServiceSh = async (endpoint, token) => {
        const encoded = btoa(unescape(encodeURIComponent(genServiceSh(endpoint, token))))
        await checkedShell(`printf '%s' '${encoded}' | base64 -d > ${quote(SERVICE_SH)} && chmod 700 ${quote(SERVICE_SH)}`)
    }

    // 读取现有 service.sh 中的 endpoint/token（更新时沿用旧配置）
    const readSavedConfig = async () => {
        const res = await runShellWithRoot(
            `[ ! -f ${quote(SERVICE_SH)} ] || { grep -oE -- "-e [^ ]+" ${quote(SERVICE_SH)} | head -1; grep -oE -- "-t [^ ]+" ${quote(SERVICE_SH)} | head -1; }`
        )
        const lines = String(res.content || '').trim().split(/\s+/)
        const find = flag => {
            const i = lines.indexOf(flag)
            if (i < 0 || i + 1 >= lines.length) return ''
            return lines[i + 1].replace(/^'|'$/g, '').replace(/'\\''/g, "'")
        }
        return { endpoint: find('-e'), token: find('-t') }
    }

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
        await checkedShell(`mkdir -p ${quote(KOMARI_DIR)}`)

        const customFile = document.querySelector('#komari_agent_file')?.files?.[0]
        if (customFile) {
            if (!await uploadAgentBinary(customFile)) return
            createToast('✅ 已使用自定义上传的 Agent 二进制', 'green')
        } else {
            try {
                await downloadAgent()
                await replaceAgent()
            } catch (e) {
                createToast(`❌ ${e.message}`, 'red', 6000)
                await runShellWithRoot(`rm -f ${quote(NEW_BIN)}`)
                return
            }
        }

        createToast('📝 生成服务脚本...')
        await writeServiceSh(endpoint, token)

        createToast('🚀 启动Agent...')
        const startRes = await runShellWithRoot(`${quote(SERVICE_SH)} start`)
        if (!startRes.success) return createToast('❌ 启动失败，请查看日志', 'red')

        const bootLine = quote(`${SERVICE_SH} start`)
        await runShellWithRoot(`grep -qxF ${bootLine} /sdcard/ufi_tools_boot.sh 2>/dev/null || echo ${bootLine} >> /sdcard/ufi_tools_boot.sh`)

        createToast('✅ Komari Agent 安装并启动成功！', 'green', 5000)
        checkInstall()
        refreshUI()
    }

    // 【新增】检查并更新 Agent（沿用旧配置，下载校验通过后替换并重启）
    const updateBtn = document.createElement('button')
    updateBtn.textContent = '检查更新'
    updateBtn.onclick = async () => {
        if (!await checkAdvance()) return createToast('❌ 未开启高级功能！', 'red')
        if (!await checkInstall()) return createToast('❌ 请先安装 Agent！', 'red')
        const current = await runShellWithRoot(`${quote(await getActiveBin())} --version 2>/dev/null || true`)
        createToast(`ℹ️ 当前：${String(current.content || '未知').trim()}，检查本仓库最新正式版...`, 'yellow', 6000)
        let latest
        try {
            latest = await downloadAgent()
        } catch (e) {
            createToast(`❌ 更新失败：${e.message}`, 'red', 6000)
            await runShellWithRoot(`rm -f ${quote(NEW_BIN)}`)
            return
        }
        if (String(current.content || '').includes(latest)) {
            await runShellWithRoot(`rm -f ${quote(NEW_BIN)}`)
            return createToast(`✅ 已是最新版本 ${latest}`, 'green')
        }
        await replaceAgent()
        const saved = await readSavedConfig()
        const endpoint = document.querySelector('#komari_endpoint')?.value?.trim() || saved.endpoint || DEFAULT_ENDPOINT
        const token = document.querySelector('#komari_token')?.value?.trim() || saved.token
        if (token) {
            await writeServiceSh(endpoint, token)
            await runShellWithRoot(`${quote(SERVICE_SH)} restart`)
        }
        createToast(`✅ 已更新到 ${latest}`, 'green', 6000)
        refreshUI()
    }

    // 单独上传/替换 Agent 按钮（上传后自动重写 service.sh 并重启）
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
                await writeServiceSh(endpoint, token)
                await runShellWithRoot(`${quote(SERVICE_SH)} start`)
                createToast('🔄 已重写服务脚本并重启', 'green')
            }
            refreshUI()
        }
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
            return createToast(`⚠️ 再点${3 - uCount}次确认卸载`, 'yellow')

        createToast('🛑 停止服务...')
        await runShellWithRoot(`[ -f ${quote(SERVICE_SH)} ] && ${quote(SERVICE_SH)} stop || true`)

        createToast('🗑️ 清理文件...')
        await runShellWithRoot(`
            rm -rf ${quote(KOMARI_DIR)}
            rm -f ${quote(FALLBACK_BIN)}
            sed -i.bak '/kano_KomariAgent/d' /sdcard/ufi_tools_boot.sh 2>/dev/null && rm -f /sdcard/ufi_tools_boot.sh.bak || true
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
        const res = await runShellWithRoot(`${quote(SERVICE_SH)} start`)
        createToast(res.success ? '✅ 已启动' : '❌ 启动失败', res.success ? 'green' : 'red')
        refreshUI()
    }

    const stopBtn = document.createElement('button')
    stopBtn.textContent = '停止'
    stopBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        const res = await runShellWithRoot(`${quote(SERVICE_SH)} stop`)
        createToast(res.success ? '✅ 已停止' : '❌ 停止失败', res.success ? 'green' : 'red')
        refreshUI()
    }

    const restartBtn = document.createElement('button')
    restartBtn.textContent = '重启'
    restartBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        await runShellWithRoot(`${quote(SERVICE_SH)} stop`)
        await runShellWithRoot(`${quote(SERVICE_SH)} start`)
        createToast('✅ 已重启', 'green')
        refreshUI()
    }

    // 诊断按钮【方便排查 Permission denied / 架构 / 电量】
    const diagBtn = document.createElement('button')
    diagBtn.textContent = '诊断'
    diagBtn.onclick = async () => {
        const res = await runShellWithRoot(`
            echo "=== 架构 / 内核 ==="; uname -a
            echo "=== 文件 ==="; ls -l ${quote(BIN_PATH)} ${quote(NEW_BIN)} 2>&1
            echo "=== 备用路径 ==="; ls -l ${quote(FALLBACK_BIN)} 2>&1
            echo "=== 实际路径 ==="; cat ${quote(BIN_PATH_FILE)} 2>/dev/null || echo ${quote(BIN_PATH)}
            echo "=== 版本 ==="; ${quote(await getActiveBin())} --version 2>&1 || true
            echo "=== 进程 ==="; pgrep -af 'komari-agent' || echo '无'
            echo "=== 服务状态 ==="; [ -f ${quote(SERVICE_SH)} ] && ${quote(SERVICE_SH)} status 2>&1 || echo '未安装服务'
            echo "=== 电池 ==="; cat /sys/class/power_supply/*/capacity 2>/dev/null || echo '未检测到电池'
            echo "=== /data 挂载 ==="; mount | grep -E ' /data( |/)' || echo '(无输出)'
            echo "=== SELinux ==="; getenforce 2>/dev/null || echo 'N/A'
        `)
        const log = document.querySelector('#KomariAgent_log')
        if (log) { log.value = res.content || '无输出'; log.scrollTop = log.scrollHeight }
        createToast('诊断结果已输出到日志框', 'green')
    }

    // 开机自启开关（沿用 Android /sdcard/ufi_tools_boot.sh）
    const bootBtn = document.createElement('button')
    bootBtn.textContent = '开机自启'
    bootBtn.onclick = async () => {
        if (!isInstalled) return createToast('❌ 请先安装！', 'red')
        const bootLine = quote(`${SERVICE_SH} start`)
        const isBoot = await checkBoot()
        if (isBoot) {
            await runShellWithRoot(`sed -i.bak '/kano_KomariAgent/d' /sdcard/ufi_tools_boot.sh && rm -f /sdcard/ufi_tools_boot.sh.bak`)
            bootBtn.style.background = ''
            createToast('已取消开机自启', 'green')
        } else {
            await runShellWithRoot(`grep -qxF ${bootLine} /sdcard/ufi_tools_boot.sh 2>/dev/null || echo ${bootLine} >> /sdcard/ufi_tools_boot.sh`)
            bootBtn.style.background = 'var(--dark-btn-color-active)'
            createToast('已设置开机自启', 'green')
        }
    }

    // 日志刷新
    const refreshLog = async () => {
        const logArea = document.querySelector('#KomariAgent_log')
        if (!logArea) return
        const res = await runShellWithRoot(`tail -n 30 ${quote(`${KOMARI_DIR}/agent.log`)}`)
        logArea.value = res.content || '暂无日志'
        logArea.scrollTop = logArea.scrollHeight
    }

    // 状态刷新
    const refreshUI = async () => {
        await checkInstall()
        await checkRunning()
        await refreshBattery()
        const versionResult = await runShellWithRoot(`[ ! -x ${quote(await getActiveBin())} ] || ${quote(await getActiveBin())} --version 2>/dev/null`)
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

    // UFI Tools 有些版本在插件脚本执行时还没完成主界面挂载；等待后再插入，保留 body 回退。
    const waitForMount = async () => {
        for (let i = 0; i < 40; i++) {
            const el = document.querySelector('.functions-container')
            if (el) return el
            await new Promise(resolve => setTimeout(resolve, 250))
        }
        return document.body
    }
    const mount = await waitForMount()
    if (!mount) throw new Error('找不到 UFI Tools 页面容器')

    // 插入UI
    mount.insertAdjacentHTML(mount === document.body ? 'beforeend' : 'afterend', `
    <div id="IFRAME_KANO_KomariAgent" style="width:100%;margin-top:10px;">
        <div class="title"><strong>Komari Agent 修复版 v${PLUGIN_VERSION}</strong>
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
                                    选中后安装将使用该文件，不再从本仓库下载；也可单独点「上传/替换Agent」
                                </div>
                            </div>
                            <div style="margin-top:10px;font-size:11px;color:#888;">
                                💡 安装前请先填写服务端地址和令牌，再点「安装Agent」<br>
                                <span id="komari_agent_status">读取 Agent 状态中…</span><br>
                                电量：<span id="komari_battery">读取中…</span><br>
                                架构：自动识别 | 系统：Android/展锐<br>
                                ✅ 架构识别 | ✅ 本仓库下载+校验 | ✅ 更新按钮 | ✅ 电量检测<br>
                                ✅ 温度默认采集 | ✅ 边传边解码 | ✅ 执行权限兜底 | ✅ 看门狗 | ✅ 忽略证书错误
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
    </div>`)

    const box = document.querySelector('#KomariAgent_action_box')
    const buttons = [installBtn, uploadBtn, updateBtn, uninstallBtn, startBtn, stopBtn, restartBtn, diagBtn, bootBtn]
    buttons.forEach(b => box?.appendChild(b))

    // 按钮防重入 + 统一异常提示，避免并发点击导致竞态或静默失败
    let actionBusy = false
    buttons.forEach(button => {
        const handler = button.onclick
        button.onclick = async () => {
            if (actionBusy) return
            actionBusy = true
            try { await handler() }
            catch (error) { createToast(`❌ ${error?.message || error}`, 'red', 8000) }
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
})().catch(error => {
    if (typeof createToast === 'function') createToast(`插件加载失败：${error?.message || error}`, 'red', 8000)
})
