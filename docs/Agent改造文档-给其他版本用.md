# Komari Agent 温度采集改造文档（通用版）

> 历史方案：本文保留早期实现与部署记录，可能包含旧安装包或过时结论。当前部署以 [仓库首页](../README.md)、[合并插件说明](../plugin/suite/说明.md) 和 [电量说明](Agent电量采集-说明.md) 为准。

> 用途：把「CPU 温度借道 GPU 通道上报」的改造，移植到**其他版本/其他平台**的 komari-agent 源码。
> 本文代码与已交付二进制（`komari-agent-cputemp-*`，基于官方 commit `44b9eaa`）**一字不差**，可直接复制。
> 服务端、主题零改动；只需改 Agent 源码 + 甲机装 v3.0.1 插件。

---

## 一、改动总览（就 3 个文件）

| 文件 | 操作 | 说明 |
|---|---|---|
| `monitoring/unit/cputemp_linux.go` | **新增** | Linux 温度采集实现 |
| `monitoring/unit/cputemp_other.go` | **新增** | 非 Linux 平台的空实现（保证交叉编译通过） |
| `monitoring/monitoring.go` | **插入一段** | 把温度伪装成 GPU 设备塞进上报帧 |

---

## 二、⚠️ 最重要的适配点（先看这个，否则编译失败）

### 1. 包名不一定是 `monitoring`

我编译的源码里，`monitoring/unit/` 目录下所有 .go 文件的声明是：

```go
package monitoring
```

**不是** `package unit`！我一开始踩过这个坑。

你要改的 agent 版本里，先执行：

```bash
head -5 你的agent源码/monitoring/unit/*.go | grep package
```

把下面两个新文件里的 `package monitoring` 改成你那个版本**实际的包名**。

### 2. 注入代码里的类型名要对齐

注入块用了三个内部类型：`gpuReport`、`gpuModelsReport`、`gpuDeviceReport`，都在 `monitoring.go` 里定义。不同版本可能叫别的名字或结构不同。改之前先确认：

```bash
grep -nE "type gpu(Report|ModelsReport|DeviceReport)|gpuDeviceReport|detailed_info" 你的agent源码/monitoring/monitoring.go
```

- `gpuDeviceReport` 必须有 `Name` 和 `Temperature` 两个字段（JSON tag 分别是 `name`、`temperature`）；
- `gpuReport` 必须有 `Count`、`DetailedInfo`（`[]gpuDeviceReport`）；
- `gpuModelsReport` 是 GPU 只上报名字时的降级结构。

如果你的版本没有这些类型（很老的版本），说明该版本没有 GPU 详细上报，**借道方案不适用**，需要先升级 agent 或手动加这套结构。

### 3. 注入位置

在 `GenerateReport()` 函数里，`data.Message = message` **这一行的正上方**插入。前提是此处 `data.GPU` 已经赋值完成（即 GPU 采集逻辑之后）。

---

## 三、新增文件 1：`monitoring/unit/cputemp_linux.go`

```go
//go:build linux

package monitoring

import (
	"bufio"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// CPUTemperature 返回本机 CPU/SoC 温度（摄氏度），读不到返回 0。
// 遍历 common thermal_zone 与 hwmon，智能挑选 CPU 相关的传感器。
func CPUTemperature() float64 {
	// 1) thermal_zone：按 type 关键字匹配
	base := "/sys/class/thermal"
	if entries, err := os.ReadDir(base); err == nil {
		for _, e := range entries {
			if !strings.HasPrefix(e.Name(), "thermal_zone") {
				continue
			}
			tpath := filepath.Join(base, e.Name(), "type")
			tb, err := os.ReadFile(tpath)
			if err != nil {
				continue
			}
			t := strings.ToLower(strings.TrimSpace(string(tb)))
			if !isCPUTempType(t) {
				continue
			}
			vb, err := os.ReadFile(filepath.Join(base, e.Name(), "temp"))
			if err != nil {
				continue
			}
			if v, err := strconv.ParseFloat(strings.TrimSpace(string(vb)), 64); err == nil {
				if c := normalizeTemp(v); c > 0 {
					return c
				}
			}
		}
	}
	// 2) hwmon：coretemp / k10temp / cpu_thermal
	hbases := []string{"/sys/class/hwmon"}
	for _, hb := range hbases {
		entries, err := os.ReadDir(hb)
		if err != nil {
			continue
		}
		for _, e := range entries {
			dir := filepath.Join(hb, e.Name())
			nameB, _ := os.ReadFile(filepath.Join(dir, "name"))
			name := strings.ToLower(strings.TrimSpace(string(nameB)))
			if !strings.Contains(name, "coretemp") && !strings.Contains(name, "k10temp") &&
				!strings.Contains(name, "cpu") && !strings.Contains(name, "soc") {
				continue
			}
			for i := 1; i <= 32; i++ {
				vb, err := os.ReadFile(filepath.Join(dir, "temp_input"+strconv.Itoa(i)))
				if err != nil {
					vb, err = os.ReadFile(filepath.Join(dir, "temp"+strconv.Itoa(i)+"_input"))
				}
				if err != nil {
					continue
				}
				if v, err := strconv.ParseFloat(strings.TrimSpace(string(vb)), 64); err == nil {
					if c := normalizeTemp(v); c > 0 {
						return c
					}
				}
			}
		}
	}
	return 0
}

func isCPUTempType(t string) bool {
	for _, kw := range []string{
		"x86_pkg_temp", "cpu_thermal", "soc_thermal", "soc", "cpu", "package",
		"k10temp", "coretemp", "mtktscpu", "tsens_tz", "ap_tz", "max",
	} {
		if strings.Contains(t, kw) {
			return true
		}
	}
	return false
}

func normalizeTemp(v float64) float64 {
	// 传感器值通常是毫摄氏度(如 55000)，个别已是摄氏度
	if v > 1000 {
		v = v / 1000.0
	}
	if v > 0 && v < 150 {
		return v
	}
	return 0
}

// 兼容：某些老内核 thermal 区用空格分隔，bufio 预留
var _ = bufio.NewReader
var _ = os.Stdout
```

> 说明：关键字列表 `isCPUTempType` 决定了能识别哪些传感器。若你的机器读不到温度，执行
> `for z in /sys/class/thermal/thermal_zone*; do echo $z $(cat $z/type); done`
> 把输出里的 type 关键字加进列表重编即可。

---

## 四、新增文件 2：`monitoring/unit/cputemp_other.go`

```go
//go:build !linux

package monitoring

// CPUTemperature 非 Linux 平台不支持，返回 0。
func CPUTemperature() float64 { return 0 }
```

> 作用：保证 Windows/macOS/FreeBSD 交叉编译能通过。这些平台温度返回 0，不影响运行。

---

## 五、修改文件：`monitoring/monitoring.go`

### 步骤

1. 确认 import 里已有：

```go
unit "github.com/komari-monitor/komari-agent/monitoring/unit"
```

（原文件本来就有，一般不用动，因为其它采集函数也用它。）

2. 在 `GenerateReport()` 里，`data.Message = message` **之前**插入以下代码块：

```go
	// === CPU 温度注入（借道 GPU 温度通道）===
	if cpuTemp := unit.CPUTemperature(); cpuTemp > 0 {
		cpuTempDev := gpuDeviceReport{Name: "CPU_Temp", Temperature: cpuTemp}
		switch g := data.GPU.(type) {
		case gpuReport:
			g.DetailedInfo = append(g.DetailedInfo, cpuTempDev)
			g.Count = len(g.DetailedInfo)
			data.GPU = g
		case gpuModelsReport:
			devs := []gpuDeviceReport{cpuTempDev}
			data.GPU = gpuReport{Count: 1, AverageUsage: 0, DetailedInfo: devs}
		default:
			devs := []gpuDeviceReport{cpuTempDev}
			data.GPU = gpuReport{Count: 1, AverageUsage: 0, DetailedInfo: devs}
		}
	}
	// === 注入结束 ===
	data.Message = message
```

实际上你只需把 `data.Message = message` 这一行**替换**成上面整段（保留原来的 `data.Message = message` 在末尾）。

### 这段代码的逻辑

- 读到温度（>0）才注入，读不到完全不影响原行为；
- 如果已有 GPU 详细报告（`gpuReport`），往 `DetailedInfo` 里追加一个名为 `CPU_Temp` 的设备；
- 如果只有 GPU 名字（`gpuModelsReport`）或没有 GPU，就新建一个只含 CPU_Temp 的 GPU 报告；
- 不依赖 `--gpu` 开关，没开 GPU 监控也会上报 CPU_Temp。

---

## 六、编译

```bash
cd 你的agent源码目录
export GOTOOLCHAIN=auto CGO_ENABLED=0 GOSUMDB=sum.golang.org GOPROXY=https://proxy.golang.org,direct

# 本机
go build -trimpath -ldflags="-s -w" -o komari-agent-cputemp .

# 交叉编译示例（MIPS 老路由器软浮点）
GOOS=linux GOARCH=mipsle GOMIPS=softfloat go build -trimpath -ldflags="-s -w" -o komari-agent-cputemp-linux-mipsle-softfloat .
```

> 我的基础环境 Go 1.21 低于项目要求的 1.26，靠 `GOTOOLCHAIN=auto` 自动拉取新 toolchain 才编过。你若报错 `go.mod requires go >= 1.26`，同样加这个环境变量。

---

## 七、自检清单

编译后验证温度符号确实进去了：

```bash
strings 二进制文件 | grep CPU_Temp        # 应输出 CPU_Temp
file 二进制文件                            # 确认架构/静态链接
```

部署到被测机后：

```bash
for z in /sys/class/thermal/thermal_zone*; do echo $z $(cat $z/type) $(cat $z/temp); done
```

有毫摄氏度数值（如 55000）即可。面板端装 v3.0.1 插件后，访问 `/cpu-temp-status` 看 `points>0`。

---

## 八、完整数据流（理解为什么这么改）

```
本改造 → Agent 上报 report.gpu.detailed_info[] 里多一个 {name:CPU_Temp, temperature:xx}
       → 服务端把它存成 gpu.temperature 指标，tag device_name=CPU_Temp
       → 甲机 v3.0.1 插件拦截响应，注入独立 temperature 指标 + 剔除 GPU 里的 CPU_Temp
       → 主题「系统温度」独立曲线显示真实 CPU 温度
```

Agent 层只负责**把温度送进系统**（借道 GPU 是唯一现成通道），"独立显示"由插件完成。所以 Agent 改造本身很简单，就这两个文件 + 一段注入。
