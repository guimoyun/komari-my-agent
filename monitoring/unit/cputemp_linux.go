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
