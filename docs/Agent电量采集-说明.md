# 电量：独立脚本上报与可选 Agent 指标

## 当前部署方式

电量通过现有独立脚本上报，Agent 电量采集默认关闭。

```text
独立脚本读取电量和充电状态
  → POST /api/cpu-model/battery
  → 合并插件保存 battery.json
  → 电量徽章（超过 3 分钟未更新视为离线）
```

与 CPU 温度的 Agent → GPU 指标 → 插件温度曲线链路相互独立。无需改动已正常工作的电量脚本，也无需开启 `--battery`。

接口示例（换成实际面板地址、节点 UUID 和插件上报密钥）：

```sh
curl --fail-with-body -X POST https://panel.example.com/api/cpu-model/battery \
  -H 'Content-Type: application/json' \
  -d '{"uuid":"YOUR_NODE_UUID","level":68,"charging":false,"token":"YOUR_BATTERY_TOKEN"}'
```

`token` 是插件「电量显示」设置的上报密钥，不是 Agent token。节点 UUID 要与面板节点一致。建议每 60 秒上报；脚本还需自行处理读取权限及常驻运行。

仓库的 [Shell 示例](型号电量方案/report_batt.sh) 和 [UFI-TOOLS 示例](型号电量方案/komari_batt_report.js) 是历史模板，使用前务必修改其中的地址、UUID 和密钥。后台「CPU 型号 → 电量显示」也提供脚本配置入口。

## 可选 Agent 电量指标

只有需要额外保存 GPU 通道电量指标时才开启：

- 命令行：`--battery`
- 环境变量：`AGENT_ENABLE_BATTERY=true`
- JSON：`"enable_battery": true`

Linux 读取顺序为 sysfs capacity → 同单位的 energy 或 charge 比值 → `acpi -b`（总超时 2 秒）。0% 是有效数值；读不到时返回内部哨兵值 -1，不注入设备。非 Linux 不采集。

该指标设备名为 `Battery`，值借用 `temperature` 字段，**不含充电状态，也不会更新插件电量徽章**。合并插件会从 GPU 温度图表剔除它。若仍在使用旧纯温度插件，应升级为合并插件。

## 排查

- 徽章无电量：检查脚本是否运行、POST 是否成功、UUID 与密钥是否匹配。
- 显示离线：检查最近上报时间、脚本周期和设备网络。
- Agent 在线但无电量：符合默认行为；Agent 在线不代表独立脚本正常。
