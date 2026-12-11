package transport

import (
	"bytes"
	"compress/gzip"
	"encoding/binary"
	"hash/crc32"
	"io"
	"testing"
)

func TestGzipBytesBlockBoundariesAndTrailer(t *testing.T) {
	for _, size := range []int{1, 32767, 32768, 32769, 65535, 65536, 65537} {
		data := make([]byte, size)
		for i := range data {
			data[i] = byte(i*31 + i/251)
		}
		before := bytes.Clone(data)
		compressed, err := GzipBytes(data)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(data, before) {
			t.Fatalf("size %d: input mutated", size)
		}
		if len(compressed) < 18 {
			t.Fatalf("size %d: truncated gzip", size)
		}
		trailer := compressed[len(compressed)-8:]
		if binary.LittleEndian.Uint32(trailer[:4]) != crc32.ChecksumIEEE(data) || binary.LittleEndian.Uint32(trailer[4:]) != uint32(size) {
			t.Fatalf("size %d: incorrect gzip trailer", size)
		}
		r, err := gzip.NewReader(bytes.NewReader(compressed))
		if err != nil {
			t.Fatal(err)
		}
		decoded, err := io.ReadAll(r)
		_ = r.Close()
		if err != nil || !bytes.Equal(decoded, data) {
			t.Fatalf("size %d: roundtrip error %v", size, err)
		}
	}
}

func TestGzipBytesIndependentStreams(t *testing.T) {
	first, err := GzipBytes([]byte("first"))
	if err != nil {
		t.Fatal(err)
	}
	saved := bytes.Clone(first)
	second, err := GzipBytes([]byte("second"))
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(first, saved) {
		t.Fatal("second compression mutated previous output")
	}
	r, err := gzip.NewReader(bytes.NewReader(append(first, second...)))
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	decoded, err := io.ReadAll(r)
	if err != nil || string(decoded) != "firstsecond" {
		t.Fatalf("concatenated gzip streams = %q, %v", decoded, err)
	}
}
