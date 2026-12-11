package utils

import (
	"testing"
	"time"
)

func TestGetLastResetDate(t *testing.T) {
	loc := time.FixedZone("UTC+8", 8*60*60)
	for _, tt := range []struct {
		name    string
		day     int
		current string
		want    string
	}{
		{"before reset", 15, "2024-06-14 23:59:59", "2024-05-15 00:00:00"},
		{"at reset", 15, "2024-06-15 00:00:00", "2024-06-15 00:00:00"},
		{"after reset", 15, "2024-06-20 12:30:00", "2024-06-15 00:00:00"},
		{"previous year", 15, "2024-01-01 12:00:00", "2023-12-15 00:00:00"},
		{"leap day", 29, "2024-02-29 12:00:00", "2024-02-29 00:00:00"},
		{"before leap day", 29, "2024-02-28 12:00:00", "2024-01-29 00:00:00"},
		{"short month rolls forward", 31, "2024-05-01 12:00:00", "2024-05-01 00:00:00"},
		{"non leap February rolls forward", 29, "2023-03-01 12:00:00", "2023-03-01 00:00:00"},
		{"invalid zero", 0, "2024-06-20 12:30:00", "2024-06-20 12:30:00"},
		{"invalid above range", 32, "2024-06-20 12:30:00", "2024-06-20 12:30:00"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			const layout = "2006-01-02 15:04:05"
			current, err := time.ParseInLocation(layout, tt.current, loc)
			if err != nil {
				t.Fatal(err)
			}
			got := GetLastResetDate(tt.day, current)
			if got.Format(layout) != tt.want || got.Location() != loc {
				t.Fatalf("GetLastResetDate(%d, %v) = %v, want %s in %s", tt.day, current, got, tt.want, loc)
			}
		})
	}
}
