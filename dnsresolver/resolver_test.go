package dnsresolver

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"reflect"
	"testing"
	"time"
)

func TestCustomDNSServer(t *testing.T) {
	old := CustomDNSServer
	t.Cleanup(func() { CustomDNSServer = old })
	CustomDNSServer = ""
	if getCurrentDNSServer() != "" || GetCustomResolver() != net.DefaultResolver {
		t.Fatal("unset DNS should use system resolver")
	}
	for _, tt := range []struct{ input, want string }{
		{" 1.1.1.1 ", "1.1.1.1:53"}, {"dns.example", "dns.example:53"},
		{"1.1.1.1:5353", "1.1.1.1:5353"}, {"dns.example:5353", "dns.example:5353"},
		{"2001:db8::1", "[2001:db8::1]:53"}, {"[2001:db8::1]:5353", "[2001:db8::1]:5353"},
	} {
		t.Run(tt.input, func(t *testing.T) {
			SetCustomDNSServer(tt.input)
			if got := getCurrentDNSServer(); got != tt.want {
				t.Fatalf("server = %q, want %q", got, tt.want)
			}
			SetCustomDNSServer("")
			if getCurrentDNSServer() != tt.want {
				t.Fatal("empty setting should preserve custom server")
			}
			resolver := GetCustomResolver()
			if !resolver.PreferGo || resolver.Dial == nil {
				t.Fatal("custom resolver must use Go resolver and custom dialer")
			}
		})
	}
}

func TestIPVersionPreference(t *testing.T) {
	for _, value := range []string{"", "4", "6", "ipv4", " 4", "5"} {
		want := ""
		if value == "4" || value == "6" {
			want = value
		}
		if got := normalizeIPVersionPreference(value); got != want {
			t.Errorf("normalize(%q) = %q, want %q", value, got, want)
		}
	}
	for _, tt := range []struct {
		preference string
		want       []string
	}{
		{"4", []string{"192.0.2.1", "::ffff:192.0.2.2", "invalid", "2001:db8::1", "2001:db8::2"}},
		{"6", []string{"2001:db8::1", "2001:db8::2", "invalid", "192.0.2.1", "::ffff:192.0.2.2"}},
	} {
		ips := []string{"invalid", "2001:db8::1", "192.0.2.1", "2001:db8::2", "::ffff:192.0.2.2"}
		sortIPsByPreference(ips, tt.preference)
		if !reflect.DeepEqual(ips, tt.want) {
			t.Errorf("preference %s: got %v, want %v", tt.preference, ips, tt.want)
		}
		sortIPsByPreference(nil, tt.preference)
	}
}

func TestHTTPClientCacheAndOptions(t *testing.T) {
	oldClients, oldUnsafe, oldDNS := httpClients, flags.IgnoreUnsafeCert, CustomDNSServer
	t.Cleanup(func() {
		for _, client := range httpClients {
			client.CloseIdleConnections()
		}
		httpClients, flags.IgnoreUnsafeCert, CustomDNSServer = oldClients, oldUnsafe, oldDNS
	})
	httpClients = make(map[httpClientKey]*http.Client)
	CustomDNSServer = ""
	flags.IgnoreUnsafeCert = false
	base := GetHTTPClient(0)
	if base.Timeout != 30*time.Second || GetHTTPClient(-1) != base || GetHTTPClientWithPreference(0, "invalid") != base {
		t.Fatal("default timeout and invalid preference should share cached client")
	}
	if GetHTTPClient(time.Second) == base {
		t.Fatal("different timeout reused client")
	}
	v4 := GetHTTPClientWithPreference(0, "4")
	if v4 == base || GetHTTPClientWithPreference(0, "4") != v4 || GetHTTPClientWithPreference(0, "6") == v4 {
		t.Fatal("IP preference must partition client cache")
	}
	stream := GetHTTPClientWithoutHTTP2(0, "4")
	transport := stream.Transport.(*http.Transport)
	if stream == v4 || transport.ForceAttemptHTTP2 || transport.TLSNextProto == nil || len(transport.TLSNextProto) != 0 {
		t.Fatal("stream client must disable HTTP/2 and have separate cache entry")
	}
	flags.IgnoreUnsafeCert = true
	unsafe := GetHTTPClient(0)
	if unsafe == base || !unsafe.Transport.(*http.Transport).TLSClientConfig.InsecureSkipVerify || base.Transport.(*http.Transport).TLSClientConfig.InsecureSkipVerify {
		t.Fatal("TLS verification option must partition client cache")
	}
}

func TestDialerAndTransportConfiguration(t *testing.T) {
	old := CustomDNSServer
	t.Cleanup(func() { CustomDNSServer = old })
	CustomDNSServer = ""
	for _, tt := range []struct{ input, want time.Duration }{{0, 5 * time.Second}, {-1, 5 * time.Second}, {time.Second, time.Second}} {
		d := GetNetDialer(tt.input)
		if d.Timeout != tt.want || d.KeepAlive != 30*time.Second || d.Resolver != net.DefaultResolver {
			t.Fatalf("dialer = %+v", d)
		}
	}
	tlsConfig := &tls.Config{ServerName: "example.test"}
	transport := buildTransport(0, tlsConfig)
	defer transport.CloseIdleConnections()
	if transport.TLSClientConfig != tlsConfig || !transport.ForceAttemptHTTP2 || transport.Proxy == nil || transport.TLSHandshakeTimeout != 10*time.Second {
		t.Fatal("transport lost TLS, HTTP/2, proxy or handshake settings")
	}
	// Invalid addresses fail before any DNS lookup or socket connection.
	for _, dial := range []func(context.Context, string, string) (net.Conn, error){
		transport.DialContext, GetDialContext(0), GetDialContextWithPreference(time.Second, "6"),
	} {
		if conn, err := dial(context.Background(), "tcp", "missing-port"); err == nil || conn != nil {
			t.Fatalf("invalid address returned %v, %v", conn, err)
		}
	}
}
