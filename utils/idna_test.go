package utils

import "testing"

func TestConvertIDNToASCII(t *testing.T) {
	for _, tt := range []struct{ input, want string }{
		{"https://bücher.example:8443/path?q=value#part", "https://xn--bcher-kva.example:8443/path?q=value#part"},
		{"https://user:pass@bücher.example/path", "https://user:pass@xn--bcher-kva.example/path"},
		{"http://127.0.0.1:8080/path", "http://127.0.0.1:8080/path"},
		{"http://[::1]:8080/path", "http://[::1]:8080/path"},
		{"https://example.com", "https://example.com"},
	} {
		t.Run(tt.input, func(t *testing.T) {
			got, err := ConvertIDNToASCII(tt.input)
			if err != nil || got != tt.want {
				t.Fatalf("ConvertIDNToASCII(%q) = %q, %v; want %q", tt.input, got, err, tt.want)
			}
		})
	}
	t.Run("invalid URL", func(t *testing.T) {
		const input = "http://example.com/%zz"
		if got, err := ConvertIDNToASCII(input); err == nil || got != input {
			t.Fatalf("invalid URL = %q, %v; want original input and error", got, err)
		}
	})
}

func TestConvertHostToASCII(t *testing.T) {
	for _, tt := range []struct{ input, want string }{
		{"bücher.example", "xn--bcher-kva.example"},
		{"bücher.example:8080", "xn--bcher-kva.example:8080"},
		{"example.com:443", "example.com:443"},
		{"127.0.0.1:8080", "127.0.0.1:8080"},
		{"::1", "::1"},
		{"[::1]", "[::1]"},
		{"[::1]:8080", "[::1]:8080"},
	} {
		t.Run(tt.input, func(t *testing.T) {
			got, err := ConvertHostToASCII(tt.input)
			if err != nil || got != tt.want {
				t.Fatalf("ConvertHostToASCII(%q) = %q, %v; want %q", tt.input, got, err, tt.want)
			}
		})
	}
}
