//go:build linux

package monitoring

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// BatteryLevel 返回电池电量百分比（0-100）。读不到返回 -1。
// 采集优先级：
//  1. sysfs /sys/class/power_supply/BAT*/capacity（无外部依赖，最快）
//  2. sysfs energy_now / energy_full（部分老设备只有这个）
//  3. acpi -b 命令（用户环境已确认可用，作为兜底）
func BatteryLevel() float64 {
	if v := batteryFromSysfs(); v >= 0 {
		return v
	}
	return batteryFromAcpi()
}

// BatteryStatus returns the sysfs charging state when available. The battery
// percentage may still be available through acpi when status is unavailable.
func BatteryStatus() (charging bool, status string) {
	entries, err := os.ReadDir("/sys/class/power_supply")
	if err != nil {
		return false, "unknown"
	}
	for _, e := range entries {
		if !strings.Contains(strings.ToLower(e.Name()), "bat") {
			continue
		}
		b, err := os.ReadFile(filepath.Join("/sys/class/power_supply", e.Name(), "status"))
		if err != nil {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(string(b))) {
		case "charging":
			return true, "charging"
		case "discharging":
			return false, "discharging"
		case "full":
			return false, "full"
		case "not charging":
			return false, "not_charging"
		}
	}
	return false, "unknown"
}

func batteryFromSysfs() float64 {
	return batteryFromSysfsAt("/sys/class/power_supply")
}

func batteryFromSysfsAt(base string) float64 {
	entries, err := os.ReadDir(base)
	if err != nil {
		return -1
	}
	for _, e := range entries {
		name := strings.ToLower(e.Name())
		// 只认电池类设备（BAT0 / battery 等），跳过 AC / USB 供电
		if !strings.Contains(name, "bat") {
			continue
		}
		dir := filepath.Join(base, e.Name())

		// 优先读 capacity（0-100 整数或小数）
		if b, err := os.ReadFile(filepath.Join(dir, "capacity")); err == nil {
			if v, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64); err == nil {
				if v >= 0 && v <= 100 {
					return v
				}
			}
		}

		// 兜底：energy_now / energy_full 或 charge_now / charge_full
		now := readFloat(filepath.Join(dir, "energy_now"))
		full := readFloat(filepath.Join(dir, "energy_full"))
		if now < 0 || full <= 0 {
			now = readFloat(filepath.Join(dir, "charge_now"))
			full = readFloat(filepath.Join(dir, "charge_full"))
		}
		if now >= 0 && full > 0 {
			if v := now / full * 100; v >= 0 && v <= 100 {
				return v
			}
		}
	}
	return -1
}

func readFloat(path string) float64 {
	b, err := os.ReadFile(path)
	if err != nil {
		return -1
	}
	v, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
	if err != nil {
		return -1
	}
	return v
}

var reAcpiPercent = regexp.MustCompile(`([0-9]+)\s*%`)

func batteryFromAcpi() float64 {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// 静态二进制 + 精简 PATH，故依次尝试命令名与常见绝对路径
	for _, bin := range []string{"acpi", "/usr/bin/acpi", "/bin/acpi", "/usr/local/bin/acpi"} {
		out, err := exec.CommandContext(ctx, bin, "-b").Output()
		if err != nil {
			continue
		}
		m := reAcpiPercent.FindStringSubmatch(string(out))
		if len(m) >= 2 {
			if v, err := strconv.ParseFloat(m[1], 64); err == nil {
				if v >= 0 && v <= 100 {
					return v
				}
			}
		}
	}
	return -1
}
