package docker

import (
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestContainerdInstallRisk(t *testing.T) {
	system := dockerRuntimeSettings{Namespace: "moby", PluginsNamespace: "plugins.moby"}
	tests := []struct {
		name    string
		address string
		ns      string
		plugins string
		rootful bool
		live    bool
		shared  bool
		want    error
	}{
		{"embedded daemon would switch after installation", "", "moby", "plugins.moby", true, false, false, containerdAutodiscovery},
		{"rootless daemon has a user runtime", "", "moby", "plugins.moby", false, false, false, nil},
		{"explicit private socket", "/run/docker-independent/containerd.sock", "moby", "plugins.moby", true, false, false, nil},
		{"shared socket through alias", "/var/run/containerd/containerd.sock", "moby", "plugins.custom", true, true, true, containerdNamespaceConflict},
		{"shared socket with conflicting plugins", systemContainerdSocket, "moby.custom", "plugins.moby", true, true, true, containerdNamespaceConflict},
		{"shared socket with separate namespaces", systemContainerdSocket, "moby.custom", "plugins.custom", true, true, true, nil},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			existing := dockerRuntimeSettings{Address: test.address, Namespace: test.ns, PluginsNamespace: test.plugins}
			shared, err := containerdInstallRisk(existing, system, test.rootful, test.live)
			if shared != test.shared || !errors.Is(err, test.want) {
				t.Fatalf("risk = %v, %v, want %v, %v", shared, err, test.shared, test.want)
			}
		})
	}
}

func TestDockerRuntimeSettingsReadDaemonConfigAndArguments(t *testing.T) {
	path := filepath.Join(t.TempDir(), "daemon.json")
	if err := os.WriteFile(path, []byte(`{"containerd":"/run/private/containerd.sock","containerd-namespace":"custom"}`), 0600); err != nil {
		t.Fatal(err)
	}
	settings, err := dockerSettings(path, []string{"--containerd-plugins-namespace", "plugins.custom"})
	if err != nil {
		t.Fatal(err)
	}
	if settings.Address != "/run/private/containerd.sock" || settings.Namespace != "custom" || settings.PluginsNamespace != "plugins.custom" {
		t.Fatalf("unexpected settings: %#v", settings)
	}
}

func TestDockerDaemonConfigDoesNotWaitForPipeWriter(t *testing.T) {
	path := filepath.Join(t.TempDir(), "daemon.json")
	if err := syscall.Mkfifo(path, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readDockerDaemonConfig(path); err == nil {
		t.Fatal("FIFO accepted as a daemon configuration")
	}
}
