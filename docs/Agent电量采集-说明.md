# Agent 电量采集与面板显示

当前方案由 Agent 直接采集电量，合并面板插件从 Agent 指标读取并显示。设备不再需要额外的 Termux/UFI 电量 POST 脚本、定时任务或电量令牌。

```text
Agent 读取 Linux 电池
  → 上报 gpu.temperature（device_name=Battery）
  → 合并插件查询 Agent 指标
  → 前台 GPU 卡片和后台「电量显示」自动更新
```

## Agent 配置

当前仓库构建的 Agent 默认开启电量采集。旧版 Agent 请更新到本仓库版本，或在启动参数中加入：

```sh
./komari-agent --endpoint https://panel.example.com --token YOUR_AGENT_TOKEN --battery
```

也可以通过环境变量或 JSON 配置开启：

```sh
export AGENT_ENABLE_BATTERY=true
```

```json
{"enable_battery": true}
```

没有电池或无法读取电池时，Agent 不发送 `Battery` 指标；真实的 0% 会正常上报。若确实不需要电量，可使用 `--battery=false`、`AGENT_ENABLE_BATTERY=false` 或 JSON 的 `"enable_battery": false` 关闭。

Linux 读取顺序为：

1. `/sys/class/power_supply/*/capacity`
2. `energy_now / energy_full` 或 `charge_now / charge_full`
3. `acpi -b`（最多等待 2 秒）

指标使用现有 `gpu.temperature` 通道，设备标签为 `device_name=Battery`，值为 0–100 的百分比。当前 Agent 指标不包含充电状态。

## 插件显示

安装并启用 `plugin/suite/` 的合并插件后，插件会：

- 在设备详情页 GPU 卡片旁显示电量百分比和最近更新时间；
- 在后台「CPU 型号 → 电量显示」列出所有节点；
- 3 分钟没有新的 Agent 电量指标时显示为离线，并保留最后一次数值；
- 从 GPU 温度曲线剔除 `Battery` 假设备，避免把百分比画成显卡温度。

前台请求按当前设备 UUID 读取，后台管理员页读取所有节点。插件只保留内存缓存，不再写入 `battery.json`，也不再提供旧的电量 POST 接口。

## 排查

- 后台显示「未采集」：确认 Agent 是本仓库版本，且没有配置 `--battery=false` 或 `AGENT_ENABLE_BATTERY=false`。
- 一直显示离线：先看 Agent 日志是否能访问面板，再检查设备是否存在可读的 `/sys/class/power_supply` 电池目录或 `acpi`。
- 有 Battery 指标但前台没有徽章：升级合并插件并强制刷新详情页；确认浏览器访问的是设备详情页而不是旧缓存。

`docs/型号电量方案/` 中的脚本和总结仅用于历史版本对照，当前部署不需要它们。
