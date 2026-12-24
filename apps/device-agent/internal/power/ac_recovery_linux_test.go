package power

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLinuxFirmwareUsesOnlyCurrentValue(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, "test", "attributes", "PowerManagement")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, step := range []struct{ file, value, want string }{
		{"display_name", "After Power Loss\n", ""},
		{"default_value", "Power On\n", ""},
		{"current_value", "Power Off\n", "off"},
		{"current_value", "Previous State\n", "lastState"},
	} {
		if err := os.WriteFile(filepath.Join(dir, step.file), []byte(step.value), 0600); err != nil {
			t.Fatal(err)
		}
		if got := linuxACRecovery(t.Context(), root); string(got) != step.want {
			t.Errorf("%s: %q", step.file, got)
		}
	}
}
