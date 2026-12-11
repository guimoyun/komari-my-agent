package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	pkg_flags "github.com/komari-monitor/komari-agent/cmd/flags"
)

func TestUpdateCapabilitiesUsesAgentTokenQuery(t *testing.T) {
	previous := *pkg_flags.GlobalConfig
	t.Cleanup(func() { *pkg_flags.GlobalConfig = previous })

	var got struct {
		method        string
		path          string
		token         string
		authorization string
		payload       map[string]any
	}
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got.method = r.Method
		got.path = r.URL.Path
		got.token = r.URL.Query().Get("token")
		got.authorization = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&got.payload); err != nil {
			t.Errorf("decode capability payload: %v", err)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer httpServer.Close()

	pkg_flags.GlobalConfig.Endpoint = httpServer.URL
	pkg_flags.GlobalConfig.Token = "agent token/+="
	pkg_flags.GlobalConfig.EnableBattery = true
	pkg_flags.GlobalConfig.PreferIPVersion = ""
	pkg_flags.GlobalConfig.IgnoreUnsafeCert = false

	if err := UpdateCapabilities(); err != nil {
		t.Fatalf("UpdateCapabilities: %v", err)
	}
	if got.method != http.MethodPost || got.path != "/api/cpu-model/capabilities" {
		t.Fatalf("request = %s %s, want POST /api/cpu-model/capabilities", got.method, got.path)
	}
	if got.token != pkg_flags.GlobalConfig.Token {
		t.Fatalf("query token = %q, want %q", got.token, pkg_flags.GlobalConfig.Token)
	}
	if got.authorization != "" {
		t.Fatalf("Authorization header = %q, want empty Agent-token header", got.authorization)
	}
	for _, key := range []string{"reported_at", "agent_version", "battery", "temperature"} {
		if _, ok := got.payload[key]; !ok {
			t.Fatalf("payload missing %q: %#v", key, got.payload)
		}
	}
}

