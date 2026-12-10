# Komari Agent UFI Tools 助手 v1.2.0

这是 **UFI Tools 独立助手插件**，不是 Komari 面板插件。把 `komari-agent-helper-v1.2.0.html` 导入 UFI Tools 后，它在 Linux 环境中提供 Agent 安装、启动、停止、诊断和更新。

## v1.2.0

- Linux 路径改为 `/opt/komari-agent`，使用 `service.sh` 管理 Agent，支持 systemd 和无 systemd 的后台看门狗。
- 按 `uname -m` 自动选择 GitHub Release 中的 Linux 架构；更新按钮只从 `guimoyun/komari-my-agent` 正式 Release 下载。
- 页面显示 Agent 当前版本、最新版本、Linux 架构和本机电池容量/充电状态。
- 检测到 `/sys/class/power_supply/*/capacity` 时，写入 Agent 配置并启用 `enable_battery`；没有电池不会伪造读数。
- 自定义上传按分块 base64 解码，更新前停止服务，更新失败后尝试恢复运行。
- 助手名称、文件名和页面标题都带版本号，避免与 Komari 面板插件混淆。

## 使用

1. 在 UFI Tools 中启用 root 权限并导入 HTML 文件。
2. 填写服务端地址和 Agent 令牌，点击「安装 Agent」。没有正式 Release 时可选择对应 Linux 二进制手动上传。
3. 已安装设备点击「检查并更新 Agent」；更新目标与仓库 Release、安装器和 Agent 自动更新使用同一版本标签。

需要 GitHub Release 中存在匹配的 `komari-agent-linux-<arch>` 文件。当前支持 amd64、arm64、arm、386、loong64、mips、mipsle、mips64 和 mips64le。
