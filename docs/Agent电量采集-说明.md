# Komari Agent 电量采集版 · 说明

基于官方 agent（commit `44b9eaa`）改造，在原有 CPU 温度采集基础上**新增电量采集**。服务端、主题零改动。

---

## 一、采集原理（`monitoring/unit/battery_linux.go`）

`BatteryLevel()` 返回 0-100 的百分比，三级兜底：

1. **sysfs（优先，无外部依赖）**：`/sys/class/power_supply/BAT*/capacity`
2. **sysfs 备用**：`energy_now/energy_full` 或 `charge_now/charge_full` 算百分比
3. **`acpi -b` 命令（兜底）**：正则解析输出里的 `NN%`；依次尝试 `acpi`、`/usr/bin/acpi`、`/bin/acpi`、`/usr/local/bin/acpi`，兼容精简 PATH 的静态二进制环境

只认名字含 `bat` 的设备，跳过 AC/USB 供电。读不到返回 0。

## 二、数据通道（关键）

Komari 服务端没有电量的原生指标。和温度一样**借道 GPU 温度通道**：

```
BatteryLevel() → 伪造成 gpuDeviceReport{Name:"Battery", Temperature: 电量%}
        → 服务端 gpu.temperature 指标，tag device_name=Battery
        → 插件 queryMetrics("gpu.temperature",{tags:{device_name:"Battery"}}) 读取
```

插件按 `device_name` 区分三个假设备：

| device_name | 含义 | 数值 |
|---|---|---|
| `CPU_Temp` | CPU 温度 | 摄氏度 |
| `Battery` | **电量** | 0-100 百分比 |
| 真实显卡名 | 真 GPU | 摄氏度 |

> 温度与电量已合并为**一段**注入，不会互相覆盖；没有真 GPU 的机器也能同时上报两者。

## 三、插件侧：只显示数值 + 离线归 0（用户自行实现）

### 1. 只取数值、不画曲线

```js
const r = await server.call("public:queryMetrics", {
  metric_key: "gpu.temperature",
  hours: 1,
  max_points: 10,
  tags: { device_name: "Battery" }
});
// series 里每个 series 对应一个实体（节点），取 points 最后一个即为当前电量
for (const s of r.series || []) {
  const last = s.points?.[s.points.length - 1];
  const batt = last?.value ?? 0;   // 0-100
  // 把 batt 显示成格子里的数字，不渲染任何图表
}
```

### 2. 离线归 0

agent 离线时不上报，服务端**不会**自动清零，必须在插件判断数据新鲜度：

```js
const STALE_MS = 2 * 60 * 1000; // 阈值：2 个上报周期，按你的 agent 上报间隔调整
const last = s.points?.[s.points.length - 1];
const ts = last?.time ? Date.parse(last.time) : 0;
const level = (last && Date.now() - ts < STALE_MS) ? last.value : 0;
// level 为 0 时格子显示 0（离线）
```

判断逻辑要点：
- **查不到 series / points 为空** → 显示 0（ Novel 设备没电池、或 agent 未上报）
- **最后点时间戳超时** → 显示 0（离线）
- 电量本身为 0% 时，agent 不注入 `Battery` 设备，效果同样是 0

### 3. 兼容旧温度插件（v3.0.1）

旧的温度插件会把 `device_name=CPU_Temp` 从 GPU 曲线剔除、注入 `temperature` 指标。它**不会动** `Battery` 的点，所以：
- 你的电量插件读 `Battery` tag 不受影响 ✅
- 但 `Battery` 的点会留在 `gpu.temperature` 的 GPU 曲线里（数值 0-100 会污染显卡温度曲线）。建议你在改插件时，把 `device_name=Battery` 也一并从 GPU 曲线响应里剔除。

## 四、平台清单（18 个，全部编译成功）

| 类别 | 平台 |
|---|---|
| Linux 主流 | amd64 / arm64 / 386 / arm / loong64 |
| Windows | amd64 / arm64 / 386 |
| macOS | amd64 / arm64 |
| FreeBSD | amd64 / arm64 |
| Linux MIPS | mipsle / mips / mips64le / mips64 |
| Linux MIPS 软浮点 | mipsle-softfloat / mips-softfloat |

> 你的 ARM 设备用 `linux-arm64` 或 `linux-arm`。采集逻辑是 Linux 专属，非 Linux 平台（Windows/macOS/FreeBSD）的 `BatteryLevel()` 是空实现，恒返回 0。

## 五、部署

1. 乙机（被测机）：换上对应平台的 `komari-agent-cputemp-battery-*` 二进制，重启服务。配置/token/UUID 沿用。
2. 甲机（面板）：按第三节写你的电量格子插件；旧的 v3.0.1 温度插件保留即可（记得顺手剔除 Battery）。
3. 验证：agent 跑起来后查一次
   ```
   queryMetrics("gpu.temperature",{tags:{device_name:"Battery"}})
   ```
   有 series 且最后点在 0-100 之间，即采集通。

## 六、改造源码

- `battery_linux.go` / `battery_other.go`：新增的采集文件
- `monitoring.go`：注入块（温度+电量合并为一段）
- 与温度版共用同一套编译流程：`GOTOOLCHAIN=auto CGO_ENABLED=0`，MIPS 软浮点加 `GOMIPS=softfloat`
