//go:build !linux

package monitoring

// CPUTemperature 非 Linux 平台不支持，返回 0。
func CPUTemperature() float64 { return 0 }
