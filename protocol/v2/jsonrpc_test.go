package v2

import (
	"encoding/json"
	"testing"
	"time"
)

func TestNewNotificationAndRequest(t *testing.T) {
	params := map[string]string{"key": "value"}
	for _, tt := range []struct {
		name string
		data []byte
		want Request
	}{
		{"notification", NewNotification(MethodAgentMessage, params), Request{JSONRPC: Version, Method: MethodAgentMessage, Params: map[string]interface{}{"key": "value"}}},
		{"request", NewRequest(7, MethodAgentExec, params), Request{JSONRPC: Version, Method: MethodAgentExec, Params: map[string]interface{}{"key": "value"}, ID: float64(7)}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var got Request
			if err := json.Unmarshal(tt.data, &got); err != nil {
				t.Fatal(err)
			}
			if got.JSONRPC != tt.want.JSONRPC || got.Method != tt.want.Method || got.ID != tt.want.ID {
				t.Fatalf("decoded request = %+v, want %+v", got, tt.want)
			}
			gotParams, ok := got.Params.(map[string]interface{})
			if !ok || gotParams["key"] != "value" {
				t.Fatalf("decoded params = %#v", got.Params)
			}
		})
	}
}

func TestBuildReportPayloadAndRequest(t *testing.T) {
	report := []byte(`{"cpu":42}`)
	for _, tt := range []struct {
		name     string
		data     []byte
		wantID   interface{}
		wantAcks []string
	}{
		{"notification", BuildReportPayload(report), nil, nil},
		{"request", BuildReportRequest("req-1", report, []string{"event-1", "event-2"}), "req-1", []string{"event-1", "event-2"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var envelope struct {
				Request
				Params struct {
					Report      json.RawMessage `json:"report"`
					AckEventIDs []string        `json:"ack_event_ids"`
				} `json:"params"`
			}
			if err := json.Unmarshal(tt.data, &envelope); err != nil {
				t.Fatal(err)
			}
			if envelope.JSONRPC != Version || envelope.Method != MethodAgentReport || envelope.ID != tt.wantID {
				t.Fatalf("envelope = %+v, want JSON-RPC report with ID %v", envelope, tt.wantID)
			}
			if string(envelope.Params.Report) != string(report) {
				t.Fatalf("report = %s, want %s", envelope.Params.Report, report)
			}
			if len(envelope.Params.AckEventIDs) != len(tt.wantAcks) {
				t.Fatalf("ack event IDs = %v, want %v", envelope.Params.AckEventIDs, tt.wantAcks)
			}
			for i := range tt.wantAcks {
				if envelope.Params.AckEventIDs[i] != tt.wantAcks[i] {
					t.Fatalf("ack event IDs = %v, want %v", envelope.Params.AckEventIDs, tt.wantAcks)
				}
			}
		})
	}
}

func TestBuildBasicInfoPayload(t *testing.T) {
	data := BuildBasicInfoPayload(map[string]interface{}{"hostname": "test-host", "cores": 4})
	var got Request
	if err := json.Unmarshal(data, &got); err != nil {
		t.Fatal(err)
	}
	if got.JSONRPC != Version || got.Method != MethodAgentBasicInfo {
		t.Fatalf("request = %+v", got)
	}
	params, ok := got.Params.(map[string]interface{})
	if !ok {
		t.Fatalf("params type = %T", got.Params)
	}
	info, ok := params["info"].(map[string]interface{})
	if !ok || info["hostname"] != "test-host" || info["cores"] != float64(4) {
		t.Fatalf("info = %#v", params["info"])
	}
}

func TestBuildPingResultPayload(t *testing.T) {
	finishedAt := time.Date(2024, 6, 1, 12, 30, 0, 123456789, time.FixedZone("UTC+8", 8*60*60))
	request, ok := BuildPingResultPayload(42, "tcp", 17, finishedAt).(Request)
	if !ok {
		t.Fatal("BuildPingResultPayload did not return Request")
	}
	if request.JSONRPC != Version || request.Method != MethodAgentPingResult {
		t.Fatalf("request = %+v", request)
	}
	params, ok := request.Params.(map[string]interface{})
	if !ok || params["task_id"] != uint(42) || params["ping_type"] != "tcp" || params["value"] != 17 || params["finished_at"] != finishedAt.Format(time.RFC3339Nano) {
		t.Fatalf("params = %#v", request.Params)
	}
}

func TestBindParamsAndResult(t *testing.T) {
	var params StartupConfigParams
	if err := BindParams(map[string]interface{}{"request_id": "r-1"}, &params); err != nil {
		t.Fatal(err)
	}
	if params.RequestID != "r-1" {
		t.Fatalf("params = %+v", params)
	}

	var result FileResult
	if err := BindResult(map[string]interface{}{"uuid": "u-1", "ok": true, "result": json.RawMessage(`{"name":"file"}`)}, &result); err != nil {
		t.Fatal(err)
	}
	if result.UUID != "u-1" || !result.OK || string(result.Result) != `{"name":"file"}` {
		t.Fatalf("result = %+v", result)
	}

	if err := BindParams(func() {}, &params); err == nil {
		t.Fatal("BindParams should reject values that cannot be marshaled")
	}
	if err := BindParams(map[string]interface{}{"request_id": 123}, &params); err == nil {
		t.Fatal("BindParams should reject a number for a string field")
	}
	if err := BindResult(map[string]interface{}{"ok": "yes"}, &result); err == nil {
		t.Fatal("BindResult should reject a string for a boolean field")
	}
}
