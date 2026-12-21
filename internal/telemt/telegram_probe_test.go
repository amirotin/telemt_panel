package telemt

import (
	"encoding/json"
	"reflect"
	"testing"
)

func TestTelegramProbeProjectionRoundTrip(t *testing.T) {
	projections := []struct {
		name string
		new  func() any
	}{
		{"stats", func() any { return &UpstreamsData{} }},
		{"runtime", func() any { return &RuntimeUpstreamQualityData{} }},
	}
	for _, projection := range projections {
		t.Run(projection.name, func(t *testing.T) {
			for _, mode := range []string{"", "observe", "telegram"} {
				name := mode
				if mode == "" {
					name = "legacy"
				}
				t.Run(name, func(t *testing.T) {
					probe := ""
					if mode != "" {
						probe = `{"mode":"` + mode + `","last_check_age_secs":8,"dc":[
							{"dc":2,"status":"timeout","connect_ms":5,"response_ms":null},
							{"dc":3,"status":"connect_error","connect_ms":null,"response_ms":null},
							{"dc":203,"status":"ok","connect_ms":0,"response_ms":21.5}]}`
					}
					payload := `{"enabled":true,"upstreams":[{"upstream_id":1,"dc":[]`
					if probe != "" {
						payload += `,"telegram_probe":` + probe
					}
					payload += `}]}`

					data := projection.new()
					if err := json.Unmarshal([]byte(payload), data); err != nil {
						t.Fatal(err)
					}
					encoded, err := json.Marshal(data)
					if err != nil {
						t.Fatal(err)
					}
					var result struct {
						Upstreams []map[string]json.RawMessage `json:"upstreams"`
					}
					if err := json.Unmarshal(encoded, &result); err != nil {
						t.Fatal(err)
					}
					if len(result.Upstreams) != 1 {
						t.Fatalf("upstreams = %d, want 1", len(result.Upstreams))
					}
					raw, present := result.Upstreams[0]["telegram_probe"]
					if present != (probe != "") {
						t.Fatalf("telegram_probe present = %v for %s", present, name)
					}
					if present {
						var got, want any
						if err := json.Unmarshal(raw, &got); err != nil {
							t.Fatal(err)
						}
						if err := json.Unmarshal([]byte(probe), &want); err != nil {
							t.Fatal(err)
						}
						if !reflect.DeepEqual(got, want) {
							t.Errorf("telegram_probe = %s, want %s", raw, probe)
						}
					}
				})
			}
		})
	}
}
