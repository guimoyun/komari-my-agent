//go:build !linux

package monitoring

// BatteryLevel 非 Linux 平台不支持，返回 0。
func BatteryLevel() float64 { return 0 }
