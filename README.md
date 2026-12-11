# Komari Agent 自用改造版

Linux CPU/SoC 温度、电量采集 + Komari 面板监控增强插件。Agent 默认发送能力心跳，合并面板插件独立显示电量和温度，不再需要独立电量脚本。

## 下载与入口

| 组件 | 当前正式版 | 下载 |
| --- | --- | --- |
| **Agent v1.0.6** | [![Latest Agent release](https://img.shields.io/github/v/release/guimoyun/komari-my-agent?label=Agent&sort=semver)](https://github.com/guimoyun/komari-my-agent/releases/latest) | [全部系统和架构](https://github.com/guimoyun/komari-my-agent/releases/latest) |
| **UFI Tools 助手 v1.1-opt** | Linux 独立助手 | [下载 JS](https://github.com/guimoyun/komari-my-agent/releases/latest/download/komari-agent-helper-v1.1-opt.js) · [使用说明](ufi-tools/README.md) |
| **面板插件 v3.1.0** | [![Plugin v3.1.0](https://img.shields.io/badge/plugin-v3.1.0-blue)](https://github.com/guimoyun/komari-my-agent/tree/main/plugin/suite) | [下载插件 ZIP](https://github.com/guimoyun/komari-my-agent/releases/latest/download/komari-monitor-suite-v3.1.0.zip) · [查看源码](plugin/suite/) |

Agent、UFI Tools 助手和 Komari 面板插件在同一仓库维护，并由 GitHub Actions 一起打包。Agent v1.0.6 开始包含电池与温度能力心跳；面板插件 v3.1.0 接收该心跳并独立显示电量。UFI 助手是 UFI Tools JavaScript 插件，**不是 Komari 面板插件**。Agent 版本以 GitHub Release 标签为准，标签会写入二进制并由 `--version` 显示；面板插件和 UFI 助手保留各自独立版本号。

- [插件安装与验证](plugin/suite/说明.md)：插件包、后台入口、权限和故障排查。
- [Agent 能力心跳技术设计](docs/能力心跳技术设计.md)：数据结构、认证、状态规则和链路排查。
- [交接文档](docs/交接文档.md)：当前版本、仓库导航、部署步骤和后续维护检查表。
- [UFI Tools 助手说明](ufi-tools/README.md)：Linux 安装、更新按钮、电池显示和权限说明。
- 已安装官方 Linux Agent？可用 [一键替换脚本](replace-agent.sh) 升级到本仓库版本，保留原服务配置并自动备份。
- Agent 源码位于仓库根目录；二进制需自行编译。只有本仓库发布 Release 后，在线安装才可用。
- [上游参数说明](readme.md) / [改造版说明](README-CUSTOM.md)。

## 两条独立的数据链路

| 数据 | 设备端 | 面板端 |
| --- | --- | --- |
| CPU 温度 | 本仓库 Agent 自动采集，以 `CPU_Temp` 假 GPU 设备上报 | 合并插件读取历史指标，显示独立温度曲线 |
| 电量 | Agent 每 60 秒 POST 能力心跳；无电池明确上报不可用 | 插件独立保存电池能力，显示电量/充电状态；超过 3 分钟无心跳保留最后值并标记离线 |

**不再安装或运行独立电量脚本。** 新版 Agent 每 60 秒向 `/api/cpu-model/capabilities` 发送能力心跳，插件从认证后的 Agent 身份保存电池和温度能力；旧版 Agent 需更新二进制。

## 自动编译、Release 和容器镜像

GitHub Actions 在 `main` 推送、`v*` 标签和手动触发时运行检查并构建全部 18 个 Agent 目标。PR 只检查和编译，不发布。`main` 自动创建 `Snapshot-时间-提交` 预发布，`v*` 标签创建正式 Release；二进制、插件 ZIP 和两份 SHA256 清单作为附件发布，Actions 产物保留 14 天。

安装器默认下载最新正式 Release；`--install-version snapshot` 可安装最新 Snapshot。Agent 自动更新检查最新正式 SemVer Release，并且只安装比当前版本新的发布；Snapshot Agent 只检查 Snapshot。Release 标签、二进制显示的版本、下载目录和更新检测都使用同一个标签。发布工作流使用仓库自带的 `GITHUB_TOKEN`，无需把个人令牌保存为 Secret。仓库必须启用 Actions，并允许 Actions 发布 GHCR 包。

镜像地址：`ghcr.io/guimoyun/komari-my-agent:latest` 跟随最新正式版，`:snapshot` 跟随 main 快照，预发布版有 `:prerelease` 标签；每次构建也发布版本号和提交标签。支持 Linux amd64、arm64、arm/v7 和 386。GHCR 包首次生成后，如需匿名拉取，请在 GitHub Packages 中将该包设为 Public。

```sh
docker run -d --name komari-agent --restart unless-stopped \
  ghcr.io/guimoyun/komari-my-agent:latest \
  --endpoint https://panel.example.com --token YOUR_AGENT_TOKEN
```

容器默认观察自身命名空间；设备温度需要额外挂载主机传感器路径并给予适当读取权限。直接部署 Agent 可避免这些容器隔离差异。

## 编译

需要 Go 1.26 或更新版本。源码声明的模块路径仍沿用上游，以保持内部导入兼容。

```sh
# 当前平台
CGO_ENABLED=0 go build -trimpath -o komari-agent .

# 指定平台，例如 Linux ARM64
CGO_ENABLED=0 GOOS=linux GOARCH=arm64 go build -trimpath -o komari-agent-linux-arm64 .

# 18 个平台组合，产物及校验清单位于 dist/
bash build_custom.sh
```

`build_custom.sh` 输出 `komari-agent-<系统>-<架构>`，与安装器和更新器使用的 Release 文件名一致；任一构建失败会返回非零状态并保留错误输出。CI 显式传入 Release 标签，其他本地构建只有在干净且 HEAD 正好指向标签时才继承该标签，否则显示 `dev`。旧的 `komari-agent-custom-*` 文件名不再使用。

## 安装与已有部署升级

安装器现已指向 `guimoyun/komari-my-agent`，不会回退下载官方 Agent。支持本地编译文件：

```sh
sudo sh install.sh --install-binary ./komari-agent \
  --endpoint https://panel.example.com --token YOUR_AGENT_TOKEN
```

Windows（管理员 PowerShell）：

```powershell
.\install.ps1 --install-binary .\komari-agent-windows-amd64.exe --endpoint https://panel.example.com --token YOUR_AGENT_TOKEN
```

安装器会重新创建服务，**请提供原有全部启动参数**（含自定义服务名、安装目录、JSON 配置路径等）。新文件下载或复制成功前不删除现有 Agent 服务和程序。安装器不会替你迁移已有服务参数。

已经运行的设备也可以只停止服务、备份并替换其实际二进制、保留原启动参数后重启；服务名和二进制路径以实际配置为准。

### 一键替换官方安装的 Agent

Linux 上已由 Komari 官方安装器安装 Agent 的设备，可以直接从本仓库主页运行以下命令。脚本会识别 `komari-agent.service` 的实际 `ExecStart` 路径，下载当前架构的本仓库正式版，校验 SHA256 和版本后备份并替换二进制；服务单元及其启动参数、令牌和配置不会被改写。原服务处于运行状态时才会停止并在替换后重启，原本停止的服务会继续保持停止。

```sh
curl -fsSL https://raw.githubusercontent.com/guimoyun/komari-my-agent/main/replace-agent.sh | sudo sh
```

建议首次先运行 `curl -fsSL https://raw.githubusercontent.com/guimoyun/komari-my-agent/main/replace-agent.sh -o replace-agent.sh && less replace-agent.sh` 检查脚本，再执行 `sudo sh replace-agent.sh`。替换前会在原二进制旁保存带时间戳的 `.official.*.bak` 备份；若新 Agent 无法启动会自动回滚。此命令只适用于 Linux 和默认服务名；自定义服务名可用 `sudo sh replace-agent.sh --service <服务名>`，非标准安装路径可用 `--agent-path <路径>`。也可用 `sudo sh replace-agent.sh --dry-run` 先验证下载和校验过程。

## 默认值与更新

- CPU 温度采集在 Linux 自动启用，不需要 `--gpu`。非 Linux 不采集自定义温度和电量。
- Agent 电量采集默认开启；可用 `--battery=false`、`AGENT_ENABLE_BATTERY=false` 或 JSON 的 `"enable_battery": false` 关闭。
- 自动更新默认关闭，避免自编译版本被替换；更新源仅指向本仓库。开启后 Agent 跟踪最新正式 SemVer Release，Snapshot 构建跟踪最新 Snapshot。
- 旧 JSON 配置若有 `"disable_auto_update": false`，会覆盖新的默认值；建议改为 `true`。
- 确认本仓库已经发布匹配版本和平台的 Release 后，才可用 `--disable-auto-update=false` 或 `AGENT_DISABLE_AUTO_UPDATE=false` 显式开启更新。普通源码构建可能没有可解析的发布版本号，建议手动更新。

| 功能 | 命令行 | 环境变量 | JSON |
| --- | --- | --- | --- |
| 电量指标（默认开启） | `--battery` / `--battery=false` | `AGENT_ENABLE_BATTERY=true/false` | `"enable_battery": true/false` |
| 禁用自动更新（默认） | `--disable-auto-update` | `AGENT_DISABLE_AUTO_UPDATE=true` | `"disable_auto_update": true` |

电量通过 `POST /api/cpu-model/capabilities` 独立上报，包含 `available`、`level`、`charging`、`status`；温度能力使用同一心跳但独立保存。没有电池或温度传感器时上报 `available:false`，覆盖同 UUID 的旧能力。插件按服务端接收时间处理离线，不信任客户端时间作为离线依据。

## 温度读数说明

Linux 优先读取 CPU 封装或芯片温度，同优先级多个传感器取最高值；AMD 优先 Tdie，避免 Tctl 的散热控制偏置。无明确 CPU 传感器时回退 SoC，最后才使用未标注的 `tsens_tz` 通道。温度不是机壳或电池温度，多核热点也可能高于系统工具显示的平均值。sysfs 按内核规范统一从毫摄氏度换算。

插件图表优先沿用当前响应中的 CPU 样本，避免混用节点与时间范围；卡片回填仅使用时间相差不超过 3 分钟的同节点样本。采集修复需要替换设备 Agent，显示修复需要升级插件。没有目标设备传感器输出时，无法保证回退通道就是其真实 CPU 温度。

## 验证与排查

- 温度：打开设备详情页确认独立温度图表有值；无电池设备不影响温度上报。
- 电量：后台「CPU 型号 → 电量显示」检查能力心跳时间、UUID 和状态。没有数据时确认 Agent 已更新并未使用 `--battery=false`。
- 插件入口：面板管理后台的插件管理中安装 ZIP 并启用；若后台根本没有插件管理，核对面板版本及其插件支持。
- 主题：前端徽章注入适配仓库备份的 Glassmorphism 主题结构；其他主题不保证相同展示效果。

## 开发检查

```sh
go test ./...
node --test plugin/suite/script.test.cjs
sh -n install.sh
bash -n build_custom.sh
python3 scripts/package_plugin.py
```

插件修改后用打包脚本重新生成 ZIP 和 SHA256SUMS，避免仓库源码与安装包不一致。校验插件包时，从仓库根目录执行 `cd plugin/suite && sha256sum -c SHA256SUMS.txt`。

`docs/` 内其余旧方案带有历史实现和版本信息；当前部署以本 README、插件说明和电量说明为准。
