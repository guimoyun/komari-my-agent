# 改造版说明

当前使用方式和部署步骤统一见 [README.md](README.md)。

## 与上游的主要区别

- Linux 自动读取 CPU/SoC 温度，借用 GPU 的 `CPU_Temp` 设备通道上报。
- 面板安装 [监控增强插件](plugin/suite/说明.md)，提供独立温度显示、型号覆盖、分级、跑分链接和电量徽章。
- **电量徽章由 Agent 的 `Battery` 指标驱动；Agent 默认开启电量采集。** 不再需要独立 POST 或定时脚本；可用 `--battery=false` 显式关闭。
- 自动更新默认关闭，更新源、安装源改为本仓库。安装器支持 `--install-binary` 安装本地编译文件。
- 环境变量布尔值支持显式 `false`，可覆盖命令行/默认的 `true`；JSON 配置仍具有最高优先级。

主要修改位于 `monitoring/monitoring.go`、`monitoring/unit/cputemp_*`、`monitoring/unit/battery_*`、`cmd/flags/flag.go`、`cmd/root.go`、`update/update.go` 以及安装与构建脚本。

`plugin/` 根目录为历史纯温度插件；`plugin/suite/` 为推荐合并插件。`theme/` 为主题备份。`docs/` 中早期版本说明仅作历史参考。
