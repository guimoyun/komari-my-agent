//go:build !windows

package terminal

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestUnixTerminalUninitializedErrors(t *testing.T) {
	term := &unixTerminal{}
	if n, err := term.Read(make([]byte, 1)); n != 0 || err == nil {
		t.Fatalf("Read = %d, %v", n, err)
	}
	if n, err := term.Write([]byte("input")); n != 0 || err == nil {
		t.Fatalf("Write = %d, %v", n, err)
	}
	if err := term.Resize(80, 24); err == nil {
		t.Fatal("Resize accepted nil tty")
	}
	if err := term.Wait(); err == nil {
		t.Fatal("Wait accepted nil command")
	}
	if err := term.Close(); err == nil {
		t.Fatal("Close accepted nil command")
	}
	term.cmd = exec.Command("unused")
	if err := term.Wait(); err == nil {
		t.Fatal("Wait accepted unstarted command")
	}
	if err := term.Close(); err == nil {
		t.Fatal("Close accepted unstarted command")
	}
}

func TestUnixTerminalCloseReleasesFileWhenProcessMissing(t *testing.T) {
	file, err := os.Create(filepath.Join(t.TempDir(), "tty"))
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	term := &unixTerminal{tty: file}
	if err := term.Close(); err == nil || !strings.Contains(err.Error(), "not started") {
		t.Fatalf("Close = %v", err)
	}
	if _, err := file.Write([]byte("closed")); !errors.Is(err, os.ErrClosed) {
		t.Fatalf("write after terminal close = %v, want closed file", err)
	}
}
