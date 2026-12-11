package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/komari-monitor/komari-agent/dnsresolver"
	monitoring "github.com/komari-monitor/komari-agent/monitoring/unit"
	"github.com/komari-monitor/komari-agent/update"
)

const capabilityInterval = time.Minute

type capabilityBattery struct {
	Available bool    `json:"available"`
	Level     float64 `json:"level,omitempty"`
	Charging  bool    `json:"charging"`
	Status    string  `json:"status,omitempty"`
	Reason    string  `json:"reason,omitempty"`
}

type capabilityTemperature struct {
	Available bool   `json:"available"`
	Reason    string `json:"reason,omitempty"`
}

// capabilityPayload deliberately omits uuid. The panel resolves the device
// from the authenticated Agent token; an optional client UUID can be added by
// future agents and must be checked against that authenticated identity.
type capabilityPayload struct {
	ReportedAt  string                `json:"reported_at"`
	AgentVersion string                `json:"agent_version"`
	Battery     capabilityBattery     `json:"battery"`
	Temperature capabilityTemperature `json:"temperature"`
}

// UpdateCapabilities sends one independent capability heartbeat. A failure is
// returned to the caller and never interrupts the normal monitoring loop.
func UpdateCapabilities() error {
	if strings.TrimSpace(flags.Endpoint) == "" || strings.TrimSpace(flags.Token) == "" {
		return fmt.Errorf("endpoint and token are required")
	}

	battery := capabilityBattery{Available: false, Reason: "not_present"}
	if !flags.EnableBattery {
		battery.Reason = "disabled"
	} else if level := monitoring.BatteryLevel(); level >= 0 {
		charging, status := monitoring.BatteryStatus()
		battery = capabilityBattery{Available: true, Level: level, Charging: charging, Status: status}
	}

	temperature := capabilityTemperature{Available: false, Reason: "not_detected"}
	if monitoring.CPUTemperature() > 0 {
		temperature = capabilityTemperature{Available: true}
	}
	payload := capabilityPayload{
		ReportedAt: time.Now().UTC().Format(time.RFC3339),
		AgentVersion: update.CurrentVersion,
		Battery: battery,
		Temperature: temperature,
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	// Komari identifies Agent client tokens from the `token` query parameter.
	// Authorization: Bearer is reserved for API keys and would make the panel
	// classify a normal Agent token as anonymous (or as an API key).
	endpoint := strings.TrimSuffix(flags.Endpoint, "/") + "/api/cpu-model/capabilities?token=" + url.QueryEscape(flags.Token)
	req, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	client := dnsresolver.GetHTTPClientWithPreference(15*time.Second, flags.PreferIPVersion)
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("capability heartbeat returned %s", resp.Status)
	}
	return nil
}

// DoUploadCapabilitiesWorks periodically reports hardware capability state.
// The first report is performed by the caller so startup does not wait a full
// interval; this loop only schedules retries and refreshes.
func DoUploadCapabilitiesWorks(ctx context.Context) {
	ticker := time.NewTicker(capabilityInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if err := UpdateCapabilities(); err != nil {
				log.Println("Error uploading capability heartbeat:", err)
			}
		}
	}
}

