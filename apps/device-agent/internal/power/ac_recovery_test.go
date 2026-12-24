package power

import (
	"encoding/json"
	"testing"

	"github.com/hitchlet/hitchlet/device-agent/internal/host"
)

func TestFirmwareACRecovery(t *testing.T) {
	for data, expected := range map[string]host.ACRecoveryMode{
		`{"asus":{"success":true,"error":0,"value":0},"rows":[]}`:                                          "always",
		`{"asus":{"success":true,"error":0,"value":1}}`:                                                    "off",
		`{"asus":{"success":true,"error":0,"value":2}}`:                                                    "lastState",
		`{"asus":{"success":true,"error":14,"value":0}}`:                                                   "",
		`{"asus":{"success":false,"error":0,"value":0}}`:                                                   "",
		`{"asus":{"success":true,"error":0,"value":9}}`:                                                    "",
		`{"asus":{"success":true,"value":0}}`:                                                              "",
		`{"asus":{"success":true,"error":0}}`:                                                              "",
		`{"asus":{"success":true,"error":0,"value":0},"rows":[{"name":"ACRecovery","value":"Power Off"}]}`: "",
		`{"rows":[{"name":"AcPwrRcvry","value":"Last"}]}`:                                                  "lastState",
		`{"rows":[{"name":"After Power Loss","value":"Power On"}]}`:                                        "always",
		`{"rows":[{"name":"AutoReboot","value":"On"},{"name":"Wake On LAN","value":"On"}]}`:                "",
		`{"rows":[{"name":"AC Recovery","value":"0"}]}`:                                                    "",
	} {
		var p windowsACSettings
		if err := json.Unmarshal([]byte(data), &p); err != nil {
			t.Fatal(err)
		}
		if got := p.recovery(); got != expected {
			t.Errorf("%s: got %q want %q", data, got, expected)
		}
	}
}
