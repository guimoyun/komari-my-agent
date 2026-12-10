# Komari Agent UFI Tools 助手 v1.2.1

这是基于原版 v1.1 修改的 **UFI Tools JavaScript 助手**，使用 `.js` 文件导入 UFI Tools。它不是 Komari 面板插件，也不是 HTML 页面。

## 修改内容

- 保留原助手的折叠面板、服务端配置、令牌、Agent 文件上传、日志、诊断、自启、启动/停止/重启和卸载操作。
- 针对 Linux：自动识别常见 Linux 架构，从本仓库正式 Release 选择 Agent；旧的 `/data/kano_KomariAgent` 安装目录保持不变。
- 增加「检查并更新 Agent」按钮。下载完成后比对 Release 的 `SHA256SUMS.txt`，验证二进制版本后才替换；失败时恢复旧文件。
- 页面定时显示 Linux 电池容量与充电状态。检测到电池时，Agent 服务使用 `--battery` 采集电量指标。
- 服务脚本使用 POSIX `/bin/sh` 和专用 PID 文件；不再调用 Android shell、`pkill -f` 或对主机挂载执行 remount。
- 开机自启改由 Linux systemd 管理，版本号显示在助手名称中。

## 安装

1. 在 UFI Tools 中导入 `komari-agent-helper-v1.2.1.js` 并启用 root shell。
2. 填写服务端地址和 Agent 令牌，点击「安装 Agent」。也可选取对应 Linux 架构的本地二进制。
3. 已安装时点击「检查并更新 Agent」检查同一仓库的最新正式 Release。

支持 amd64、arm64、arm、386、loong64、mips、mipsle、mips64 和 mips64le。电池读取依赖 Linux `/sys/class/power_supply`；设备无电池时显示「未检测到电池」，Agent 不启用电量采集。
