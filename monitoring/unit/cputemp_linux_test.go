//go:build linux

package monitoring

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCPUTemperatureSelection(t *testing.T) {
	tests := []struct {
		name  string
		files map[string]string
		want  float64
	}{
		{"CPU beats generic and unrelated channels", map[string]string{
			"thermal/thermal_zone0/type": "tsens_tz_sensor0", "thermal/thermal_zone0/temp": "43000",
			"thermal/thermal_zone1/type": "cpu-thermal", "thermal/thermal_zone1/temp": "65000",
			"thermal/thermal_zone2/type": "cpu-gpu", "thermal/thermal_zone2/temp": "90000",
		}, 65},
		{"AMD Tdie beats control offset", map[string]string{
			"hwmon/hwmon0/name": "k10temp", "hwmon/hwmon0/temp1_label": "Tctl", "hwmon/hwmon0/temp1_input": "85000",
			"hwmon/hwmon0/temp2_label": "Tdie", "hwmon/hwmon0/temp2_input": "65000",
		}, 65},
		{"hottest equivalent package", map[string]string{
			"hwmon/hwmon0/name": "coretemp", "hwmon/hwmon0/temp1_label": "Package id 0", "hwmon/hwmon0/temp1_input": "51000",
			"hwmon/hwmon1/name": "coretemp", "hwmon/hwmon1/temp1_label": "Package id 1", "hwmon/hwmon1/temp1_input": "62000",
		}, 62},
		{"sysfs units and subzero reading", map[string]string{
			"thermal/thermal_zone0/type": "cpu-thermal", "thermal/thermal_zone0/temp": "500",
		}, 0.5},
		{"reject nonfinite and irrelevant max sensor", map[string]string{
			"thermal/thermal_zone0/type": "cpu-thermal", "thermal/thermal_zone0/temp": "NaN",
			"thermal/thermal_zone1/type": "max", "thermal/thermal_zone1/temp": "90000",
		}, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			for name, value := range tt.files {
				path := filepath.Join(root, name)
				if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(path, []byte(value), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got := cpuTemperatureAt(filepath.Join(root, "thermal"), filepath.Join(root, "hwmon")); got != tt.want {
				t.Fatalf("got %v want %v", got, tt.want)
			}
		})
	}
}
