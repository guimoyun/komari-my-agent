package server

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	pkgflags "github.com/komari-monitor/komari-agent/cmd/flags"
)

func offlineTransportConfig(t *testing.T) {
	t.Helper()
	old := *flags
	t.Cleanup(func() { *flags = old })
	*flags = pkgflags.Config{DisableCompression: true, ReconnectInterval: 1, PreferIPVersion: "4"}
}

func TestConnectWebSocketRejectStatus(t *testing.T) {
	offlineTransportConfig(t)
	for _, code := range []int{401, 403, 404, 503} {
		t.Run(http.StatusText(code), func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(code) }))
			defer srv.Close()
			conn, err := connectWebSocket("ws" + strings.TrimPrefix(srv.URL, "http"))
			var status *httpStatusError
			if conn != nil || !errors.As(err, &status) || status.StatusCode != code {
				t.Fatalf("connection = %v, error = %v; want HTTP %d", conn, err, code)
			}
		})
	}
}

func TestConnectWebSocketInvalidScheme(t *testing.T) {
	offlineTransportConfig(t)
	if conn, err := connectWebSocket("invalid://127.0.0.1"); conn != nil || err == nil {
		t.Fatalf("connection = %v, error = %v", conn, err)
	}
}

func TestRunV2PullLoopBackoffAndCancellation(t *testing.T) {
	offlineTransportConfig(t)
	hits := make(chan time.Time, 8)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits <- time.Now()
		http.Error(w, "retry later", http.StatusServiceUnavailable)
	}))
	defer srv.Close()
	flags.Endpoint = srv.URL
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); runV2PullLoop(ctx, nil) }()
	var first, second time.Time
	for _, dst := range []*time.Time{&first, &second} {
		select {
		case *dst = <-hits:
		case <-time.After(5 * time.Second):
			t.Fatal("pull attempt did not arrive")
		}
	}
	if second.Sub(first) < time.Second {
		t.Fatalf("retry skipped configured backoff: %s", second.Sub(first))
	}
	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("cancellation did not interrupt backoff")
	}
}

func TestRunV2PullLoopAlreadyCanceled(t *testing.T) {
	offlineTransportConfig(t)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
	defer srv.Close()
	flags.Endpoint = srv.URL
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	runV2PullLoop(ctx, nil)
	if hits.Load() != 0 {
		t.Fatal("canceled pull made an HTTP request")
	}
}

func TestRunPostFallbackRecoversWebSocket(t *testing.T) {
	offlineTransportConfig(t)
	var upgrades atomic.Int32
	upgrader := websocket.Upgrader{}
	releasePull := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if websocket.IsWebSocketUpgrade(r) {
			if upgrades.Add(1) == 1 {
				http.Error(w, "temporary failure", http.StatusServiceUnavailable)
				return
			}
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			_ = conn.WriteMessage(websocket.TextMessage, []byte("recovered"))
			return
		}
		// Keep pull responses pending while the reconnect ticker runs.
		select {
		case <-r.Context().Done():
		case <-releasePull:
		}
	}))
	defer srv.Close()
	defer close(releasePull)
	flags.Endpoint = srv.URL
	endpoint := "ws" + strings.TrimPrefix(srv.URL, "http")
	type outcome struct {
		connMessage string
		err         error
	}
	result := make(chan outcome, 1)
	go func() {
		conn, err := runPostFallback(endpoint, 3600, nil)
		if err != nil {
			result <- outcome{err: err}
			return
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(time.Second))
		_, message, err := conn.ReadMessage()
		result <- outcome{string(message), err}
	}()
	select {
	case got := <-result:
		if got.err != nil || got.connMessage != "recovered" || upgrades.Load() != 2 {
			t.Fatalf("recovery = %+v, upgrade attempts = %d", got, upgrades.Load())
		}
	case <-time.After(8 * time.Second):
		t.Fatal("fallback did not recover")
	}
}

func TestNewWSDialerConfig(t *testing.T) {
	offlineTransportConfig(t)
	for _, enabled := range []bool{false, true} {
		flags.IgnoreUnsafeCert = enabled
		flags.DisableCompression = enabled
		d := newWSDialer()
		if d.HandshakeTimeout != 15*time.Second || d.NetDialContext == nil || d.Proxy == nil || d.EnableCompression == enabled {
			t.Fatalf("unexpected dialer: %+v", d)
		}
		if enabled && (d.TLSClientConfig == nil || !d.TLSClientConfig.InsecureSkipVerify) {
			t.Fatal("TLS setting was not applied")
		}
		if !enabled && d.TLSClientConfig != nil {
			t.Fatal("unexpected TLS override")
		}
	}
}
