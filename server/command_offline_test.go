package server

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRunTaskCommandOutputAndExitErrors(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell commands")
	}
	for _, tc := range []struct {
		name, command, output string
		code                  int
	}{
		{"stderr only", "printf problem >&2", "problem", 0},
		{"both streams", "printf output; printf problem >&2", "output\nproblem", 0},
		{"nonzero exit", "printf failed >&2; exit 23", "failed", 23},
		{"empty nonzero", "exit 7", "", 7},
		{"normalize CRLF", "printf 'first\\r\\nsecond\\r\\n'", "first\nsecond\n", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			output, code := runTaskCommand(tc.command)
			if output != tc.output || code != tc.code {
				t.Fatalf("got (%q, %d), want (%q, %d)", output, code, tc.output, tc.code)
			}
		})
	}
}

func TestRunTaskCommandMissingShell(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell lookup")
	}
	t.Setenv("PATH", t.TempDir())
	output, code := runTaskCommand("printf unreachable")
	if code != -1 || !strings.Contains(output, "executable file not found") {
		t.Fatalf("got (%q, %d)", output, code)
	}
}

func TestNewTaskMissingIDDoesNotExecute(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell command")
	}
	offlineTransportConfig(t)
	// Invalid endpoint also makes accidental uploads fail locally.
	flags.Endpoint = ":invalid"
	marker := filepath.Join(t.TempDir(), "executed")
	NewTask("", "printf executed > "+shellSingleQuote(marker))
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatalf("task without ID executed: stat error = %v", err)
	}
}
