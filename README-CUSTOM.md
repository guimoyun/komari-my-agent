# Komari Agent 自用改造版（温度 + 电量采集）

本仓库基于 Komari Agent 官方版本（`44b9eaa`）改造，仅增加 **CPU 温度采集** 与 **电量采集** 两个功能，其余与官方保持一致。

## 仓库结构

```
├── (根目录)          Agent 源码（Go，可 go build 直接编译）
├── plugin/           面板插件
│   ├── (根目录文件)      旧版纯温度插件 v3.0.1（历史保留）
│   └── suite/            ★ 合并版 v3.0.0（推荐）：型号/分级/跑分/电量/温度 五合一
│                         装 plugin/suite/komari-monitor-suite-v3.0.0.zip
├── theme/            Glassmorphism 主题（原版，无需改动，仅备份）
├── docs/             改造与部署文档
│   ├── 快速上手-人话版.md     ★ 新手从这里开始：照着做就行的部署指南
│   ├── Agent电量采集-说明.md
│   ├── Agent改造文档-给其他版本用.md
│   ├── CPU温度独立显示-插件v3说明.md
│   ├── Komari-CPU温度方案-最终总结.md
│   └── 型号电量方案/      CPU型号管理器原始总结 + 两个电量上报脚本
├── README-CUSTOM.md  本文件
└── build_custom.sh   全平台编译脚本（18 平台）
```

> 部署分两端：被监控机换本仓库编译出的 Agent；面板端装 `plugin/suite/` 里的合并版插件。二者配合，服务端与主题零改动。
>
> **面板端推荐装合并版 `komari-monitor-suite-v3.0.0.zip`**（五合一），它取代旧的温度插件和型号管理器，避免两个插件同时挂 `/api/rpc2` hook 冲突。详见 `plugin/suite/说明.md`。

## 改造目的

官方 Komari 面板有「系统温度」显示位，但 Agent 默认不上报 CPU 温度，也没有电量指标。本改造让 Agent 采集这两项数据，**借道 GPU 温度通道上报**，配合面板插件即可显示，服务端与主题无需任何改动。

## 改了什么（共 5 个文件）

| 文件 | 说明 |
|---|---|
| `monitoring/unit/cputemp_linux.go` | 新增：Linux CPU 温度采集（thermal_zone / hwmon） |
| `monitoring/unit/cputemp_other.go` | 新增：非 Linux 空实现，保证交叉编译 |
| `monitoring/unit/battery_linux.go` | 新增：电量采集（sysfs → energy → acpi 三级兜底） |
| `monitoring/unit/battery_other.go` | 新增：非 Linux 空实现 |
| `monitoring/monitoring.go` | 修改：在 `GenerateReport()` 内注入假设备上报 |

核心注入逻辑（`GenerateReport()` 内，GPU 采集之后）：

```go
virtualDevs := []gpuDeviceReport{}
if cpuTemp := unit.CPUTemperature(); cpuTemp > 0 {
    virtualDevs = append(virtualDevs, gpuDeviceReport{Name: "CPU_Temp", Temperature: cpuTemp})
}
if batt := unit.BatteryLevel(); batt > 0 {
    virtualDevs = append(virtualDevs, gpuDeviceReport{Name: "Battery", Temperature: batt})
}
if len(virtualDevs) > 0 {
    // 写入 data.GPU 的 DetailedInfo
}
```

温度和电量合并为一段注入，避免多个假设备互相覆盖。

## 数据通道

```
CPU温度 → 假设备 CPU_Temp ┐
                          ├→ gpu.temperature (device_name 区分) → 面板插件读取显示
电量%   → 假设备 Battery  ┘
```

面板插件侧按 `device_name` 区分：`CPU_Temp` = CPU 温度，`Battery` = 电量百分比。

## 编译

需要 Go 1.26+（项目要求）；本地低版本可用 `GOTOOLCHAIN=auto` 自动拉取。

```bash
# 单平台
CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o komari-agent .

# 全平台（含 MIPS + 软浮点）
bash build_custom.sh
```

`build_custom.sh` 覆盖 18 个平台：Linux(amd64/arm64/386/arm/loong64 + mips 系列)、Windows(amd64/arm64/386)、macOS(amd64/arm64)、FreeBSD(amd64/arm64)，输出到 `dist/`。

## 配合的面板插件

本 Agent 只负责采集上报，显示由面板插件完成。本仓库 `plugin/suite/` 已内置**合并版插件** `komari-monitor-suite-v3.0.0.zip`，直接装它即可（五合一：CPU 型号/分级标签/跑分链接/电量徽章/温度曲线），无需另找：

- **CPU 温度**：插件注入独立 `temperature` 指标 → 主题「系统温度」卡片 + 曲线
- **电量**：插件读取 `device_name=Battery` 的最后一个点显示数值（离线归 0）

> 新手请直接看 `docs/快速上手-人话版.md`，从换 Agent 到装插件一步步照着做即可；技术细节看 `plugin/suite/说明.md`。

## 说明

- 读不到传感器时对应值为 0，Agent 不注入该假设备，不影响原功能。
- 换用本 Agent 时，token / UUID 等配置沿用原有，无需改动。
- 官方原始 README 见 `readme.md`。
