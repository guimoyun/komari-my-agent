//go:build linux

package monitoring

import (
	"os"
	"path/filepath"
	"testing"
)

func TestProcessCountUsesHostProc(t *testing.T) {
	old := flags.HostProc
	t.Cleanup(func() { flags.HostProc = old })
	root := t.TempDir()
	for _, name := range []string{"1", "42", "31415", "self", "thread-self", "sys", "12abc"} {
		if err := os.Mkdir(filepath.Join(root, name), 0700); err != nil {
			t.Fatal(err)
		}
	}
	flags.HostProc = root
	if got := ProcessCount(); got != 3 {
		t.Fatalf("process count = %d, want 3", got)
	}
}

func TestProcessCountEmptyHostProc(t *testing.T) {
	old := flags.HostProc
	t.Cleanup(func() { flags.HostProc = old })
	flags.HostProc = t.TempDir()
	if got := ProcessCount(); got != 0 {
		t.Fatalf("empty proc count = %d", got)
	}
}
