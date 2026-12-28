package agent

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

func TestRetirementResumesLocallyWithoutCredentials(t *testing.T) {
	failure := errors.New("native removal failed")
	restart := errors.New("reboot required")
	for _, first := range []error{failure, restart} {
		t.Run(first.Error(), func(t *testing.T) {
			dir := t.TempDir()
			cfg := service.NewConfig("http://controller.invalid", "fixture")
			if err := service.CreateConfig(dir, cfg); err != nil {
				t.Fatal(err)
			}
			loader := filepath.Join(dir, "vm-runtime.json")
			if err := os.WriteFile(loader, []byte("owned loader"), 0600); err != nil {
				t.Fatal(err)
			}
			for _, file := range []string{"device-key.pem", "device-trust.json"} {
				if err := os.WriteFile(filepath.Join(dir, file), []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			var attempts, docker, removed int
			options := Options{
				StartRuntime: func(context.Context, string) (Runtime, func(), error) {
					t.Fatal("a retired service must not load a runtime")
					return nil, nil, nil
				},
				RetireHostVMEngine: func(context.Context, string) error {
					attempts++
					if data, err := os.ReadFile(loader); err != nil || string(data) != "owned loader" {
						t.Fatal("missing original cleanup configuration")
					}
					if attempts == 1 {
						return first
					}
					return nil
				},
				VMRestartRequired: func(err error) bool { return errors.Is(err, restart) },
				RetireManagedDocker: func(context.Context, string) error {
					docker++
					return nil
				},
			}
			removeService := func() error { removed++; return nil }
			err := retireDevice(context.Background(), dir, cfg.Identity, options, removeService)
			if (first == failure && !errors.Is(err, failure)) || (first == restart && err != nil) {
				t.Fatalf("unexpected first result: %v", err)
			}
			if attempts != 1 || docker != 1 || removed != 0 {
				t.Fatalf("unexpected first cleanup: VM=%d Docker=%d service=%d", attempts, docker, removed)
			}
			if retired, err := service.ReadConfig(dir); err == nil || retired.Identity != cfg.Identity ||
				retired.Credential != "" || retired.Controller != "" {
				t.Fatal("cleanup must keep only the retired identity")
			}
			if err := run(context.Background(), dir, options, removeService); err != nil {
				t.Fatal(err)
			}
			if attempts != 2 || removed != 1 {
				t.Fatalf("unexpected resumed cleanup: VM=%d service=%d", attempts, removed)
			}
			for _, path := range []string{loader, filepath.Join(dir, "device.json"), filepath.Join(dir, "device-key.pem"), filepath.Join(dir, "device-trust.json")} {
				if _, err := os.Stat(path); !os.IsNotExist(err) {
					t.Fatalf("retired file remains: %s", path)
				}
			}
		})
	}
}
