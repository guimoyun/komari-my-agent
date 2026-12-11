package v2

import (
	"encoding/json"
	"errors"
	"math"
	"testing"
)

func TestBindParamsInvalidTargetsAndValues(t *testing.T) {
	var nilTarget *StartupConfigParams
	for _, target := range []interface{}{nil, nilTarget, StartupConfigParams{}} {
		err := BindParams(map[string]string{"request_id": "r"}, target)
		var invalid *json.InvalidUnmarshalError
		if !errors.As(err, &invalid) {
			t.Fatalf("target %T: error = %v", target, err)
		}
	}
	for _, raw := range []interface{}{math.Inf(1), math.NaN(), make(chan int), json.RawMessage(`{`)} {
		var target interface{}
		if err := BindResult(raw, &target); err == nil {
			t.Fatalf("accepted invalid JSON value %T", raw)
		}
	}
}

func TestBindParamsNullUnknownAndNumericBoundaries(t *testing.T) {
	target := StartupConfigParams{RequestID: "preserved"}
	if err := BindParams(nil, &target); err != nil || target.RequestID != "preserved" {
		t.Fatalf("null binding = %+v, %v", target, err)
	}
	if err := BindParams(json.RawMessage(`{"request_id":"new","future":{"nested":true}}`), &target); err != nil || target.RequestID != "new" {
		t.Fatalf("unknown fields = %+v, %v", target, err)
	}
	var number struct {
		Value uint8 `json:"value"`
	}
	for _, data := range []string{`{"value":-1}`, `{"value":256}`, `{"value":1.5}`} {
		if err := BindResult(json.RawMessage(data), &number); err == nil {
			t.Fatalf("accepted out-of-range value %s", data)
		}
	}
	if err := BindResult(json.RawMessage(`{"value":255}`), &number); err != nil || number.Value != 255 {
		t.Fatalf("boundary binding = %+v, %v", number, err)
	}
}

func TestRequestIDAndOptionalFieldEncoding(t *testing.T) {
	for _, id := range []interface{}{nil, "", 0, "request", json.Number("9007199254740993")} {
		var fields map[string]json.RawMessage
		if err := json.Unmarshal(NewRequest(id, MethodAgentPull, nil), &fields); err != nil {
			t.Fatal(err)
		}
		if _, ok := fields["params"]; ok {
			t.Fatal("nil params were not omitted")
		}
		if id == nil {
			if _, ok := fields["id"]; ok {
				t.Fatal("nil ID was not omitted")
			}
		} else {
			want, err := json.Marshal(id)
			if err != nil {
				t.Fatal(err)
			}
			if string(fields["id"]) != string(want) {
				t.Fatalf("ID = %s, want %s", fields["id"], want)
			}
		}
	}
}

func TestReportPayloadNullAndEmptyAcknowledgments(t *testing.T) {
	for _, report := range [][]byte{nil, []byte("null"), []byte(`[]`)} {
		var envelope struct {
			Params map[string]json.RawMessage `json:"params"`
		}
		if err := json.Unmarshal(BuildReportRequest("r", report, []string{}), &envelope); err != nil {
			t.Fatal(err)
		}
		if _, ok := envelope.Params["ack_event_ids"]; ok {
			t.Fatal("empty acknowledgment list was not omitted")
		}
		want := string(report)
		if report == nil {
			want = "null"
		}
		if string(envelope.Params["report"]) != want {
			t.Fatalf("report = %s, want %s", envelope.Params["report"], want)
		}
	}
}
