//go:build !linux

package monitoring

// BatteryLevel 非 Linux 平台不支持，返回 -1。
func BatteryLevel() float64 { return -1 }

func BatteryStatus() (bool, string) { return false, "unknown" }
