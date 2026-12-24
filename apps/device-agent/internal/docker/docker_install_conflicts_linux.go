package docker

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const systemContainerdSocket = "/run/containerd/containerd.sock"

type dockerInstallConflict string

func (conflict dockerInstallConflict) Error() string { return string(conflict) }

const (
	containerdAutodiscovery     dockerInstallConflict = "containerd_autodiscovery"
	containerdNamespaceConflict dockerInstallConflict = "containerd_namespace_conflict"
	containerdSocketConflict    dockerInstallConflict = "containerd_socket_conflict"
	containerdPackageChange     dockerInstallConflict = "containerd_package_change"
	dockerPackageConflict       dockerInstallConflict = "docker_package_conflict"
)

type dockerRuntimeSettings struct {
	Address          string `json:"containerd"`
	Namespace        string `json:"containerd-namespace"`
	PluginsNamespace string `json:"containerd-plugins-namespace"`
}

func dockerSettings(path string, args []string) (dockerRuntimeSettings, error) {
	settings := dockerRuntimeSettings{Namespace: "moby", PluginsNamespace: "plugins.moby"}
	if path != "" {
		data, err := readDockerDaemonConfig(path)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return settings, err
		}
		if len(bytes.TrimSpace(data)) > 0 {
			if err := json.Unmarshal(data, &settings); err != nil {
				return settings, err
			}
		}
	}
	for _, option := range []struct {
		flag  string
		value *string
	}{
		{"--containerd", &settings.Address},
		{"--containerd-namespace", &settings.Namespace},
		{"--containerd-plugins-namespace", &settings.PluginsNamespace},
	} {
		if value, ok := dockerFlag(args, option.flag); ok {
			*option.value = value
		}
	}
	return settings, nil
}

// Daemon arguments can point outside the usual configuration directory.
func readDockerDaemonConfig(path string) ([]byte, error) {
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		if null, err := os.Stat("/dev/null"); err == nil && os.SameFile(info, null) {
			return nil, nil
		}
		return nil, errors.New("Docker daemon configuration is not a regular file")
	}
	const maxBytes = 1 << 20
	data, err := io.ReadAll(io.LimitReader(file, maxBytes+1))
	if len(data) > maxBytes {
		return nil, errors.New("Docker daemon configuration exceeds 1 MiB")
	}
	return data, err
}

func dockerFlag(args []string, flag string) (string, bool) {
	for i, value := range args {
		if value == flag && i+1 < len(args) {
			return args[i+1], true
		}
		if value, ok := strings.CutPrefix(value, flag+"="); ok {
			return value, true
		}
	}
	return "", false
}

func usesSystemContainerd(address string) bool {
	address = filepath.Clean(strings.TrimPrefix(address, "unix://"))
	switch address {
	case systemContainerdSocket, "/var/run/containerd/containerd.sock":
		return true
	}
	a, aErr := os.Stat(address)
	b, bErr := os.Stat(systemContainerdSocket)
	return aErr == nil && bErr == nil && os.SameFile(a, b)
}

func containerdInstallRisk(existing, system dockerRuntimeSettings, rootful, systemSocketLive bool) (bool, error) {
	if existing.Address == "" && (!rootful || !systemSocketLive) {
		if rootful {
			return false, containerdAutodiscovery
		}
		return false, nil
	}
	if existing.Address != "" && !usesSystemContainerd(existing.Address) {
		return false, nil
	}
	if existing.Namespace == system.Namespace || existing.Namespace == system.PluginsNamespace ||
		existing.PluginsNamespace == system.Namespace || existing.PluginsNamespace == system.PluginsNamespace {
		return true, containerdNamespaceConflict
	}
	return true, nil
}

// Inspect the live host before introducing Ubuntu's system containerd or changing its package.
func inspectDockerContainerd(ctx context.Context) (bool, error) {
	var dialer net.Dialer
	dialer.Timeout = 250 * time.Millisecond
	conn, _ := dialer.DialContext(ctx, "unix", systemContainerdSocket)
	systemSocketLive := conn != nil
	if systemSocketLive {
		conn.Close()
		pid, err := service.CommandOutput(ctx, "systemctl", "show", "-p", "MainPID", "--value", "containerd.service")
		if err != nil || !ownsLocalSocket(pid, systemContainerdSocket, "/var/run/containerd/containerd.sock") {
			return false, containerdSocketConflict
		}
	}
	system, err := dockerSettings("/etc/docker/daemon.json", nil)
	if err != nil {
		return false, err
	}
	systemPID, _ := service.CommandOutput(ctx, "systemctl", "show", "-p", "MainPID", "--value", "docker.service")
	processes, err := os.ReadDir("/proc")
	if err != nil {
		return false, err
	}
	shared := false
	for _, process := range processes {
		pid := process.Name()
		if _, err := strconv.Atoi(pid); err != nil || pid == systemPID {
			continue
		}
		dir := filepath.Join("/proc", pid)
		name, err := os.ReadFile(filepath.Join(dir, "comm"))
		if err != nil || strings.TrimSpace(string(name)) != "dockerd" || !sameRuntimeDirectory(dir) {
			continue
		}
		args, err := os.ReadFile(filepath.Join(dir, "cmdline"))
		if err != nil || len(args) == 0 {
			continue
		}
		flags := strings.Split(strings.TrimRight(string(args), "\x00"), "\x00")[1:]
		status, err := os.ReadFile(filepath.Join(dir, "status"))
		if err != nil {
			continue
		}
		rootful := false
		for _, line := range strings.Split(string(status), "\n") {
			fields := strings.Fields(line)
			if len(fields) >= 3 && fields[0] == "Uid:" {
				rootful = fields[2] == "0"
				break
			}
		}
		settings, err := dockerSettings(processDockerConfig(dir, flags, rootful), flags)
		if err != nil {
			continue
		}
		usesSystem, risk := containerdInstallRisk(settings, system, rootful, systemSocketLive)
		if risk != nil {
			return false, risk
		}
		shared = shared || usesSystem
	}
	return shared, nil
}

func processDockerConfig(dir string, args []string, rootful bool) string {
	path, specified := dockerFlag(args, "--config-file")
	if !specified {
		if rootful {
			path = "/etc/docker/daemon.json"
		} else {
			environment, _ := os.ReadFile(filepath.Join(dir, "environ"))
			var home, config string
			for _, value := range strings.Split(string(environment), "\x00") {
				key, val, _ := strings.Cut(value, "=")
				switch key {
				case "HOME":
					home = val
				case "XDG_CONFIG_HOME":
					config = val
				}
			}
			if config == "" && home != "" {
				config = filepath.Join(home, ".config")
			}
			if config != "" {
				path = filepath.Join(config, "docker/daemon.json")
			}
		}
	}
	if path == "" {
		return ""
	}
	if !filepath.IsAbs(path) {
		return filepath.Join(dir, "cwd", path)
	}
	return filepath.Join(dir, "root", path)
}

func sameRuntimeDirectory(process string) bool {
	for _, directory := range []string{"/run/containerd", "/run"} {
		host, hostErr := os.Stat(directory)
		guest, guestErr := os.Stat(filepath.Join(process, "root", directory))
		if errors.Is(hostErr, os.ErrNotExist) && errors.Is(guestErr, os.ErrNotExist) {
			continue
		}
		return hostErr == nil && guestErr == nil && os.SameFile(host, guest)
	}
	return false
}

func checkUbuntuDockerPackagePlan(ctx context.Context, sharedRuntime bool) error {
	command := exec.CommandContext(ctx, "apt-get", "-s", "install", ubuntuDockerPackage)
	command.Env = append(os.Environ(), "LC_ALL=C")
	output, err := command.Output()
	if err != nil {
		return err
	}
	for _, line := range strings.Split(string(output), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name, _, _ := strings.Cut(fields[1], ":")
		if sharedRuntime && fields[0] == "Inst" && (name == "containerd" || name == "containerd.io") {
			return containerdPackageChange
		}
		if fields[0] == "Remv" {
			return dockerPackageConflict
		}
	}
	return nil
}
