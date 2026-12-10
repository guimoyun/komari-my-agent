package cmd

import (
	"encoding/json"
	"reflect"
	"testing"

	pkgflags "github.com/komari-monitor/komari-agent/cmd/flags"
)

func TestCustomDefaultsAndConfig(t *testing.T) {
	if RootCmd.Flag("battery").DefValue != "true" {
		t.Fatal("battery must be enabled by default")
	}
	if RootCmd.Flag("disable-auto-update").DefValue != "true" {
		t.Fatal("custom builds must disable automatic updates by default")
	}
	old := *flags
	t.Cleanup(func() { *flags = old })
	typ := reflect.TypeOf(pkgflags.Config{})
	for i := 0; i < typ.NumField(); i++ {
		if name := typ.Field(i).Tag.Get("env"); name != "" {
			t.Setenv(name, "")
		}
	}
	*flags = pkgflags.Config{DisableAutoUpdate: true}
	t.Setenv("AGENT_DISABLE_AUTO_UPDATE", "false")
	t.Setenv("AGENT_ENABLE_BATTERY", "true")
	loadFromEnv()
	if flags.DisableAutoUpdate || !flags.EnableBattery {
		t.Fatal("explicit boolean environment overrides were not applied")
	}
	if err := json.Unmarshal([]byte(`{"enable_battery":false,"disable_auto_update":true}`), flags); err != nil {
		t.Fatal(err)
	}
	if flags.EnableBattery || !flags.DisableAutoUpdate {
		t.Fatal("JSON must override environment configuration")
	}
}
