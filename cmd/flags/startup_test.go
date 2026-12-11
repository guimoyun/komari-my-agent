package flags_pkg

import (
	"math"
	"reflect"
	"testing"
)

func TestStartupConfigSnapshot(t *testing.T) {
	oldConfig, oldValues := GlobalConfig, startupConfig.values
	t.Cleanup(func() { GlobalConfig, startupConfig.values = oldConfig, oldValues })
	startupConfig.values = nil
	if got := StartupConfig(); got != nil {
		t.Fatalf("uncaptured config = %v, want nil", got)
	}
	GlobalConfig = &Config{Token: "secret", Interval: 2.5, MaxRetries: 3}
	extra := map[string]interface{}{"endpoint": "discovered", "extra": "value"}
	if err := CaptureStartupConfig(extra); err != nil {
		t.Fatal(err)
	}
	got := StartupConfig()
	for key, want := range map[string]interface{}{
		"token": "secret", "interval": 2.5, "max_retries": float64(3),
		"disable_auto_update": false, "custom_dns": "", "endpoint": "discovered", "extra": "value",
	} {
		if !reflect.DeepEqual(got[key], want) {
			t.Errorf("snapshot[%q] = %#v, want %#v", key, got[key], want)
		}
	}
	if len(got) != reflect.TypeOf(Config{}).NumField()+1 {
		t.Fatalf("snapshot has %d fields; expected all config fields plus extra", len(got))
	}
	GlobalConfig.Token = "changed"
	extra["extra"] = "changed"
	got["token"] = "changed"
	delete(got, "endpoint")
	if next := StartupConfig(); next["token"] != "secret" || next["extra"] != "value" || next["endpoint"] != "discovered" {
		t.Fatalf("snapshot changed after source or returned map mutation: %v", next)
	}

	GlobalConfig.Interval = math.NaN()
	if err := CaptureStartupConfig(nil); err == nil {
		t.Fatal("expected unsupported JSON number to fail capture")
	}
	if next := StartupConfig(); next["token"] != "secret" {
		t.Fatalf("failed capture replaced previous snapshot: %v", next)
	}
	GlobalConfig.Interval = 1
	if err := CaptureStartupConfig(nil); err != nil {
		t.Fatal(err)
	}
	if next := StartupConfig(); next["token"] != "changed" || next["extra"] != nil {
		t.Fatalf("new capture did not replace old snapshot: %v", next)
	}
}
