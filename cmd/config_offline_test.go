package cmd

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	pkgflags "github.com/komari-monitor/komari-agent/cmd/flags"
)

func isolateOfflineConfig(t *testing.T) {
	t.Helper()
	old := *flags
	t.Cleanup(func() { *flags = old })
	typ := reflect.TypeOf(pkgflags.Config{})
	for i := 0; i < typ.NumField(); i++ {
		if key := typ.Field(i).Tag.Get("env"); key != "" {
			t.Setenv(key, "")
		}
	}
	*flags = pkgflags.Config{}
}

func TestLoadFromEnvScalarTypes(t *testing.T) {
	isolateOfflineConfig(t)
	*flags = pkgflags.Config{Token: "cli", DisableWebSsh: true, MaxRetries: 2, Interval: 3}
	t.Setenv("AGENT_TOKEN", "env")
	t.Setenv("AGENT_DISABLE_WEB_SSH", "false")
	t.Setenv("AGENT_MAX_RETRIES", "7")
	t.Setenv("AGENT_INTERVAL", "0.25")
	loadFromEnv()
	if flags.Token != "env" || flags.DisableWebSsh || flags.MaxRetries != 7 || flags.Interval != 0.25 {
		t.Fatalf("environment merge = %+v", *flags)
	}
}

func TestLoadFromEnvInvalidAndEmptyPreserveValues(t *testing.T) {
	isolateOfflineConfig(t)
	want := pkgflags.Config{Token: "cli", DisableWebSsh: true, MaxRetries: 2, Interval: 3}
	*flags = want
	t.Setenv("AGENT_DISABLE_WEB_SSH", "invalid")
	t.Setenv("AGENT_MAX_RETRIES", "99999999999999999999999999")
	t.Setenv("AGENT_INTERVAL", "invalid")
	loadFromEnv()
	if *flags != want {
		t.Fatalf("invalid/empty environment changed configuration: %+v", *flags)
	}
}

func TestRootConfigMergePrecedence(t *testing.T) {
	isolateOfflineConfig(t)
	path := filepath.Join(t.TempDir(), "config.json")
	if err := os.WriteFile(path, []byte(`{"token":"json","disable_web_ssh":false,"max_retries":0,"prefer_ip_version":"invalid"}`), 0600); err != nil {
		t.Fatal(err)
	}
	*flags = pkgflags.Config{Token: "cli", MaxRetries: 9, Endpoint: "cli-endpoint"}
	t.Setenv("AGENT_CONFIG_FILE", path)
	t.Setenv("AGENT_TOKEN", "env")
	t.Setenv("AGENT_MAX_RETRIES", "4")
	t.Setenv("AGENT_DISABLE_WEB_SSH", "true")
	t.Setenv("AGENT_INTERVAL", "2.5")
	err := RootCmd.RunE(RootCmd, nil)
	if err == nil || !strings.Contains(err.Error(), "invalid --prefer-ip-version") {
		t.Fatalf("expected early validation error, got %v", err)
	}
	if flags.Token != "json" || flags.DisableWebSsh || flags.MaxRetries != 0 || flags.Interval != 2.5 || flags.Endpoint != "cli-endpoint" {
		t.Fatalf("CLI/environment/JSON precedence = %+v", *flags)
	}
}

func TestRootConfigFileErrors(t *testing.T) {
	for _, tc := range []struct{ name, body, want string }{
		{"missing", "", "failed to read config file"},
		{"malformed", "{", "failed to parse config file"},
		{"wrong type", `{"interval":"fast"}`, "failed to parse config file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			isolateOfflineConfig(t)
			flags.ConfigFile = filepath.Join(t.TempDir(), "config.json")
			if tc.body != "" {
				if err := os.WriteFile(flags.ConfigFile, []byte(tc.body), 0600); err != nil {
					t.Fatal(err)
				}
			}
			if err := RootCmd.RunE(RootCmd, nil); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v; want %q", err, tc.want)
			}
		})
	}
}

func TestRootRejectsInvalidIPPreference(t *testing.T) {
	for _, value := range []string{"ipv4", "46", " 4", "0"} {
		t.Run(value, func(t *testing.T) {
			isolateOfflineConfig(t)
			t.Setenv("AGENT_PREFER_IP_VERSION", value)
			if err := RootCmd.RunE(RootCmd, nil); err == nil || !strings.Contains(err.Error(), "expected 4 or 6") {
				t.Fatalf("got %v", err)
			}
		})
	}
}
