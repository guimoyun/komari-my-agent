//go:build linux

package monitoring

import (
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// CPUTemperature reads CPU/package temperature, falling back to SoC sensors.
// Linux thermal and hwmon ABI values are millidegrees Celsius.
func CPUTemperature() float64 {
	return cpuTemperatureAt("/sys/class/thermal", "/sys/class/hwmon")
}

func cpuTemperatureAt(thermalBase, hwmonBase string) float64 {
	bestRank, best := 0, 0.0
	consider := func(path string, rank int) {
		if rank == 0 {
			return
		}
		b, err := os.ReadFile(path)
		if err != nil {
			return
		}
		raw, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
		if err != nil {
			return
		}
		value := raw / 1000
		if math.IsNaN(value) || math.IsInf(value, 0) || value <= 0 || value >= 150 {
			return
		}
		// Prefer the hottest reading among equivalent CPU/package sensors.
		if rank > bestRank || (rank == bestRank && value > best) {
			bestRank, best = rank, value
		}
	}
	entries, _ := os.ReadDir(hwmonBase)
	for _, e := range entries {
		dir := filepath.Join(hwmonBase, e.Name())
		nameBytes, _ := os.ReadFile(filepath.Join(dir, "name"))
		name := strings.ToLower(strings.TrimSpace(string(nameBytes)))
		rank := cpuTempRank(name)
		if rank == 0 {
			continue
		}
		inputs, _ := filepath.Glob(filepath.Join(dir, "temp*_input"))
		for _, input := range inputs {
			labelBytes, _ := os.ReadFile(strings.TrimSuffix(input, "_input") + "_label")
			label := strings.ToLower(strings.TrimSpace(string(labelBytes)))
			channelRank := rank
			switch {
			case strings.Contains(label, "tdie"), strings.Contains(label, "package"), strings.Contains(label, "tccd"):
				channelRank = 100 // Tdie avoids the artificial cooling offset of AMD Tctl.
			case strings.Contains(label, "core"):
				channelRank = 90
			case strings.Contains(label, "tctl"):
				channelRank = 70
			case label != "":
				if cpuTempRank(label) == 0 && !strings.Contains(label, "temp") {
					continue
				}
			}
			consider(input, channelRank)
		}
	}
	entries, _ = os.ReadDir(thermalBase)
	for _, e := range entries {
		if !strings.HasPrefix(e.Name(), "thermal_zone") {
			continue
		}
		dir := filepath.Join(thermalBase, e.Name())
		kind, _ := os.ReadFile(filepath.Join(dir, "type"))
		consider(filepath.Join(dir, "temp"), cpuTempRank(string(kind)))
	}
	return best
}

func cpuTempRank(name string) int {
	name = strings.ToLower(strings.TrimSpace(name))
	for _, excluded := range []string{"gpu", "battery", "batt", "charger", "skin", "modem", "ddr", "ambient"} {
		if strings.Contains(name, excluded) {
			return 0
		}
	}
	switch {
	case strings.Contains(name, "x86_pkg_temp"), strings.Contains(name, "package"):
		return 100
	case strings.Contains(name, "coretemp"), strings.Contains(name, "k10temp"), strings.Contains(name, "cpu"):
		return 80
	case strings.Contains(name, "soc"), strings.Contains(name, "ap_tz"):
		return 50
	case strings.HasPrefix(name, "tsens_tz"):
		return 20 // Unlabelled Qualcomm thermal channels are only a last resort.
	}
	return 0
}
