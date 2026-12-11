package terminal

import (
	"errors"
	"io"
	"testing"
	"time"
)

func TestParseControlInvalidFrames(t *testing.T) {
	for _, data := range []string{"", "{", "null", "[]", `"input"`, `{}`, `{"type":""}`, `{"type":7}`, `{"type":"resize","cols":"80"}`} {
		t.Run(data, func(t *testing.T) {
			if msg, ok := parseControl([]byte(data)); ok || msg != (controlMessage{}) {
				t.Fatalf("parseControl(%q) = %+v, %v", data, msg, ok)
			}
		})
	}
}

func TestParseControlForwardCompatibilityAndBoundaries(t *testing.T) {
	for _, tc := range []struct {
		data string
		want controlMessage
	}{
		{`{"type":"future","unknown":{"nested":true}}`, controlMessage{Type: "future"}},
		{`{"type":"resize","cols":0,"rows":-1}`, controlMessage{Type: "resize", Rows: -1}},
		{`{"type":"input","input":"你好\n\u0000"}`, controlMessage{Type: "input", Input: "你好\n\x00"}},
	} {
		if got, ok := parseControl([]byte(tc.data)); !ok || got != tc.want {
			t.Fatalf("parseControl(%q) = %+v, %v", tc.data, got, ok)
		}
	}
}

func TestTerminalRejectsDisabledAndEmptyID(t *testing.T) {
	resetAgentSessions(t)
	old := flags.DisableWebSsh
	t.Cleanup(func() { flags.DisableWebSsh = old })
	for _, disabled := range []bool{false, true} {
		flags.DisableWebSsh = disabled
		client, peer := newAgentWSPair(t)
		id := ""
		if disabled {
			id = "disabled-session"
		}
		if StartTerminal(client, id) {
			t.Fatal("rejected terminal requested retry")
		}
		if msg := readAgentControl(t, peer, time.Second); msg.Type != controlTypeTerminate {
			t.Fatalf("message = %+v", msg)
		}
		if HasSession(id) {
			t.Fatal("rejected terminal created session")
		}
	}
}

func TestAcquireSessionMissingAndRemoved(t *testing.T) {
	resetAgentSessions(t)
	if session, first, err := acquireSession("missing", nil, false); session != nil || first || !errors.Is(err, errSessionGone) {
		t.Fatalf("acquire = %v, %v, %v", session, first, err)
	}
	sessionsMu.Lock()
	sessions["removed"] = &terminalSession{id: "removed", removed: true}
	sessionsMu.Unlock()
	if session, first, err := acquireSession("removed", nil, false); session != nil || first || !errors.Is(err, errSessionGone) {
		t.Fatalf("acquire = %v, %v, %v", session, first, err)
	}
	for _, id := range []string{"", "missing", "removed"} {
		if HasSession(id) {
			t.Fatalf("HasSession(%q) = true", id)
		}
		if deadline, ok := SessionDeadline(id); ok || !deadline.IsZero() {
			t.Fatalf("SessionDeadline(%q) = %v, %v", id, deadline, ok)
		}
	}
}

func TestSessionTimerDoesNotExtendOrRevive(t *testing.T) {
	s := &terminalSession{}
	s.startTimerLocked(time.Hour)
	defer s.stopTimerLocked()
	deadline, gen, timer := s.timerDeadline, s.timerGen, s.timer
	s.startTimerLocked(2 * time.Hour)
	if !s.timerDeadline.Equal(deadline) || s.timerGen != gen || s.timer != timer {
		t.Fatal("repeated suspension extended retention")
	}
	s.markBrowserActive()
	if s.timer != nil || !s.timerDeadline.IsZero() || s.browserDetached {
		t.Fatal("activation did not clear timer")
	}
	s.removed = true
	s.markBrowserDetached()
	if s.timer != nil || s.browserDetached {
		t.Fatal("removed session was revived")
	}
}

func TestCloseSessionIgnoresStaleSession(t *testing.T) {
	resetAgentSessions(t)
	pty := newFakePTY()
	current := &terminalSession{id: "current", term: pty}
	sessionsMu.Lock()
	sessions[current.id] = current
	sessionsMu.Unlock()
	closeSession(current.id, nil, false)
	closeSession(current.id, &terminalSession{}, false)
	CloseSession("")
	CloseSession("missing")
	if !HasSession(current.id) || pty.isClosed() {
		t.Fatal("stale close removed current session")
	}
}

func TestGracefulCloseReturnsCloseErrorAfterWriteFailure(t *testing.T) {
	pty := newFakePTY()
	pty.closed = true // First interrupt fails immediately; no shutdown sleeps.
	pty.closeErr = io.ErrClosedPipe
	if err := gracefulClose(pty); !errors.Is(err, io.ErrClosedPipe) {
		t.Fatalf("close error = %v", err)
	}
	if len(pty.writes) != 0 {
		t.Fatal("shutdown continued after write failure")
	}
	notifyTerminate(nil)
	stop, refresh := startConnKeepalive(nil)
	refresh()
	stop()
	stop()
}
