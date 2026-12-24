package docker

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

// A socket alias is not evidence that removing the OS package removes that daemon.
func dockerSystemPackage(ctx context.Context, address string) (string, string, string) {
	if address != systemDockerSocket {
		return "", "", ""
	}
	socket, err := filepath.EvalSymlinks(address)
	if err != nil || socket != "/run/docker.sock" {
		return "", "", ""
	}
	pid, err := service.CommandOutput(ctx, "systemctl", "show", "-p", "MainPID", "--value", "docker.service")
	if number, parseErr := strconv.Atoi(pid); err != nil || parseErr != nil || number <= 1 {
		return "", "", ""
	}
	executable, err := os.Readlink(filepath.Join("/proc", pid, "exe"))
	if err != nil || (executable != "/usr/bin/dockerd" && executable != "/usr/sbin/dockerd") {
		return "", "", ""
	}
	if !ownsLocalSocket(pid, socket, systemDockerSocket) {
		return "", "", ""
	}
	owner, err := service.CommandOutput(ctx, "dpkg-query", "-S", executable)
	if err != nil {
		return "", "", ""
	}
	pkg, _, _ := strings.Cut(owner, ":")
	switch pkg {
	case "docker.io", "docker-ce":
		return pkg, executable, pid
	default:
		return "", "", ""
	}
}

func ownsLocalSocket(pid string, sockets ...string) bool {
	table, err := os.ReadFile(filepath.Join("/proc", pid, "net", "unix"))
	if err != nil {
		return false
	}
	descriptors, err := os.ReadDir(filepath.Join("/proc", pid, "fd"))
	if err != nil {
		return false
	}
	inodes := make(map[string]bool)
	for _, line := range strings.Split(string(table), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 8 && slices.Contains(sockets, fields[7]) {
			inodes["socket:["+fields[6]+"]"] = true
		}
	}
	for _, descriptor := range descriptors {
		link, err := os.Readlink(filepath.Join("/proc", pid, "fd", descriptor.Name()))
		if err == nil && inodes[link] {
			return true
		}
	}
	return false
}

func sharedDockerExecutable(executable, ownerPID string) (bool, error) {
	installed, err := os.Stat(executable)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	processes, err := os.ReadDir("/proc")
	if err != nil {
		return false, err
	}
	for _, process := range processes {
		pid := process.Name()
		if _, err := strconv.Atoi(pid); err != nil || pid == ownerPID {
			continue
		}
		other, err := os.Stat(filepath.Join("/proc", pid, "exe"))
		if err == nil && os.SameFile(installed, other) {
			return true, nil
		}
	}
	return false, nil
}

func removeSelectedDocker(ctx context.Context, path string, request *dockerRetirement) (string, error) {
	info, probeErr := readLocalDockerInfo(ctx, systemDockerSocket)
	if probeErr == nil && info.ID != request.EngineID {
		return "retained", nil
	}
	if !request.Removing {
		if probeErr != nil {
			return "", probeErr
		}
		pkg, executable, _ := dockerSystemPackage(ctx, systemDockerSocket)
		if pkg == "" {
			return "retained", nil
		}
		request.Package, request.Executable = pkg, executable
	}
	if (request.Package != "docker.io" && request.Package != "docker-ce") ||
		(request.Executable != "/usr/bin/dockerd" && request.Executable != "/usr/sbin/dockerd") {
		return "", errors.New("invalid Docker removal scope")
	}
	plan, err := dockerRemovalPlan(ctx, request.Package)
	if err != nil {
		return "", err
	}
	if !onlySelectedDockerPackage(plan, request.Package) {
		return "retained", nil
	}
	// A restarted service can have acquired workloads again after an interruption.
	if probeErr == nil {
		pkg, executable, pid := dockerSystemPackage(ctx, systemDockerSocket)
		if pkg != request.Package || executable != request.Executable {
			return "retained", nil
		}
		shared, err := sharedDockerExecutable(executable, pid)
		if err != nil {
			return "", err
		}
		if shared || !dockerIsUnused(ctx) {
			return "retained", nil
		}
		if !request.Removing {
			request.Removing = true
			if err := saveDockerRetirement(path, *request); err != nil {
				return "", err
			}
		}
		if err := service.RunCommand(ctx, "systemctl", "stop", "docker.socket", "docker.service"); err != nil {
			return "", err
		}
	}
	if shared, err := sharedDockerExecutable(request.Executable, ""); err != nil || shared {
		return "retained", err
	}
	if err := aptDocker(ctx, "-o", "DPkg::Lock::Timeout=30", "--no-auto-remove", "--no-purge", "remove", "-y", request.Package); err != nil {
		return "", err
	}
	if _, err := os.Stat(request.Executable); !errors.Is(err, os.ErrNotExist) {
		return "", errors.New("Docker package removal could not be verified")
	}
	return "removed", nil
}

func dockerRemovalPlan(ctx context.Context, name string) (string, error) {
	command := exec.CommandContext(ctx, "apt-get", "-s", "--no-auto-remove", "--no-purge", "remove", name)
	command.Env = append(os.Environ(), "LC_ALL=C")
	output, err := command.Output()
	return string(output), err
}

// Removing a Docker engine may only remove its own package; configurations and
// dependency packages remain available to other host workloads.
func onlySelectedDockerPackage(plan, selected string) bool {
	for _, line := range strings.Split(plan, "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		name, _, _ := strings.Cut(fields[1], ":")
		switch fields[0] {
		case "Remv":
			if name != selected {
				return false
			}
		case "Purg", "Inst", "Conf":
			return false
		}
	}
	return true
}
