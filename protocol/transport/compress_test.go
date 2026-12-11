package transport

import (
	"bytes"
	"compress/gzip"
	"io"
	"testing"
)

func TestGzipBytesRoundTrip(t *testing.T) {
	for _, tt := range []struct {
		name string
		data []byte
	}{
		{"nil", nil},
		{"empty", []byte{}},
		{"text", []byte("离线监控报告")},
		{"binary", bytes.Repeat([]byte{0, 1, 127, 128, 255}, 4096)},
	} {
		t.Run(tt.name, func(t *testing.T) {
			compressed, err := GzipBytes(tt.data)
			if err != nil {
				t.Fatal(err)
			}
			reader, err := gzip.NewReader(bytes.NewReader(compressed))
			if err != nil {
				t.Fatal(err)
			}
			defer reader.Close()
			got, err := io.ReadAll(reader)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, tt.data) {
				t.Fatalf("decompressed data differs: got %d bytes, want %d", len(got), len(tt.data))
			}
		})
	}
}
