package server

import (
	"strings"
	"testing"
	"time"

	v2 "github.com/komari-monitor/komari-agent/protocol/v2"
)

func isolateOfflineEvents(t *testing.T) {
	t.Helper()
	v2AckMu.Lock()
	oldSeen, oldAck := v2SeenEvents, v2AckEventIDs
	v2SeenEvents, v2AckEventIDs = make(map[string]time.Time), nil
	v2AckMu.Unlock()
	t.Cleanup(func() {
		v2AckMu.Lock()
		v2SeenEvents, v2AckEventIDs = oldSeen, oldAck
		v2AckMu.Unlock()
	})
}

func TestProcessV2EventInvalidParams(t *testing.T) {
	isolateOfflineEvents(t)
	for _, method := range []string{v2.MethodAgentExec, v2.MethodAgentPing, v2.MethodAgentTerminal, v2.MethodAgentFile, v2.MethodAgentStartupConfig, v2.MethodAgentSwitchVersion} {
		t.Run(method, func(t *testing.T) {
			if processV2Event(nil, method, "not an object", "", func() { t.Error("unexpected restart") }) {
				t.Fatal("invalid params accepted")
			}
		})
	}
}

func TestProcessV2EventUnknownAndMissingRequestID(t *testing.T) {
	isolateOfflineEvents(t)
	if processV2Event(nil, "agent.unknown", nil, "", nil) {
		t.Fatal("unknown method accepted")
	}
	if processV2Event(nil, v2.MethodAgentStartupConfig, map[string]interface{}{}, "", nil) {
		t.Fatal("startup config without request ID accepted")
	}
}

func TestProcessV2ResponseEventsAcknowledgesOnlyHandled(t *testing.T) {
	isolateOfflineEvents(t)
	for _, response := range []*v2.Response{nil, {}, {Result: "invalid"}} {
		processV2ResponseEvents(response, nil)
	}
	processV2ResponseEvents(&v2.Response{Result: v2.EventResult{Events: []v2.Event{
		{ID: "handled", Method: v2.MethodAgentMessage},
		{ID: "unknown", Method: "agent.unknown"},
		{ID: "invalid", Method: v2.MethodAgentExec, Params: "invalid"},
	}}}, nil)
	if ids := snapshotV2AckEventIDs(); len(ids) != 1 || ids[0] != "handled" {
		t.Fatalf("acknowledgments = %v", ids)
	}
}

func TestV2AcknowledgmentSnapshotAndClear(t *testing.T) {
	isolateOfflineEvents(t)
	addV2AckEventID("")
	addV2AckEventID("sent")
	batch := snapshotV2AckEventIDs()
	batch[0] = "mutated"
	if snapshotV2AckEventIDs()[0] != "sent" {
		t.Fatal("snapshot aliases queue")
	}
	addV2AckEventID("new")
	clearV2AckEventIDs(nil)
	clearV2AckEventIDs([]string{"sent"})
	if ids := snapshotV2AckEventIDs(); len(ids) != 1 || ids[0] != "new" {
		t.Fatalf("pending acknowledgments = %v", ids)
	}
}

func TestMarkV2EventSeenExpiryAndEviction(t *testing.T) {
	isolateOfflineEvents(t)
	if !markV2EventSeen("") || !markV2EventSeen("") {
		t.Fatal("anonymous event suppressed")
	}
	if !markV2EventSeen("duplicate") || markV2EventSeen("duplicate") {
		t.Fatal("duplicate detection failed")
	}
	v2SeenEvents["duplicate"] = time.Now().Add(-v2SeenEventTTL - time.Second)
	if !markV2EventSeen("duplicate") {
		t.Fatal("expired event suppressed")
	}
	for i := 0; i < v2SeenEventLimit-1; i++ {
		v2SeenEvents[strings.Repeat("x", i+1)] = time.Now()
	}
	v2SeenEvents["duplicate"] = time.Now().Add(-time.Minute)
	if !markV2EventSeen("new") || len(v2SeenEvents) != v2SeenEventLimit {
		t.Fatal("cache limit was not maintained")
	}
	if _, ok := v2SeenEvents["duplicate"]; ok {
		t.Fatal("oldest event was not evicted")
	}
}

func TestParseV2ResponseErrors(t *testing.T) {
	for _, tc := range []struct {
		body, want string
		response   bool
	}{
		{`{`, "invalid v2 JSON-RPC response", false},
		{`{"jsonrpc":"1.0"}`, "invalid v2 JSON-RPC version", false},
		{`{"jsonrpc":"2.0","error":{"code":-32601,"message":"Method not found"}}`, "v2 rpc error -32601: Method not found", true},
	} {
		t.Run(tc.want, func(t *testing.T) {
			response, err := parseV2Response([]byte(tc.body))
			if err == nil || !strings.Contains(err.Error(), tc.want) || (response != nil) != tc.response {
				t.Fatalf("response = %+v, error = %v", response, err)
			}
		})
	}
	response, err := parseV2Response([]byte(`{"jsonrpc":"2.0","id":"ok","result":{}}`))
	if err != nil || response.ID != "ok" {
		t.Fatalf("response = %+v, error = %v", response, err)
	}
}
