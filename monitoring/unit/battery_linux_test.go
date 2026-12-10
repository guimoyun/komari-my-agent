//go:build linux

package monitoring

import (
	"os"
	"path/filepath"
	"testing"
)

func TestBatteryFromSysfs(t *testing.T) {
	tests := []struct {
		name  string
		files map[string]string
		want  float64
	}{
		{"empty battery is valid", map[string]string{"capacity": "0"}, 0},
		{"capacity", map[string]string{"capacity": "68"}, 68},
		{"energy", map[string]string{"energy_now": "25", "energy_full": "100"}, 25},
		{"empty energy", map[string]string{"energy_now": "0", "energy_full": "100"}, 0},
		{"charge fallback", map[string]string{"charge_now": "30", "charge_full": "60"}, 50},
		{"never mix units", map[string]string{"energy_now": "25", "charge_full": "100"}, -1},
		{"missing", map[string]string{}, -1},
		{"invalid", map[string]string{"capacity": "101"}, -1},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			base := t.TempDir()
			dir := filepath.Join(base, "BAT0")
			if err := os.Mkdir(dir, 0700); err != nil {
				t.Fatal(err)
			}
			for name, value := range tt.files {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(value), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got := batteryFromSysfsAt(base); got != tt.want {
				t.Fatalf("got %v, want %v", got, tt.want)
			}
		})
	}
}
