package docker

import (
	"context"
	"net"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"golang.org/x/sys/unix"
)

type projectCommand struct {
	dockerChannelCommand
	ServiceID      string `json:"serviceId"`
	Port           uint16 `json:"port"`
	WorkloadID     string `json:"workloadId"`
	PeerID         string `json:"peerId"`
	InstallationID string `json:"installationId"`
	AllocationID   string `json:"allocationId"`
	RuntimeID      string `json:"runtimeId"`
	Image          string `json:"image"`
	Generation     int64  `json:"generation"`
}

type projectContainer struct {
	ID, Name   string
	HostConfig struct{ NetworkMode string }
	State      struct {
		Running bool
		Pid     int
	}
	Config struct {
		Image  string
		Labels map[string]string
	}
}

var containerDigest = regexp.MustCompile("^[0-9a-f]{64}$")
var projectImage = regexp.MustCompile("^(docker[.]io/)?netbirdio/netbird@sha256:[0-9a-f]{64}$")

func (command projectCommand) matches(peer projectContainer) bool {
	labels := peer.Config.Labels
	_, workload := labels["io.hitchlet.allocation"]
	const prefix = "io.hitchlet.project-peer."
	return peer.ID == command.PeerID && peer.Name == "/hitchlet-peer-"+command.WorkloadID &&
		peer.State.Running && peer.State.Pid > 1 && peer.HostConfig.NetworkMode == "bridge" &&
		projectImage.MatchString(command.Image) && peer.Config.Image == command.Image && !workload &&
		labels["io.hitchlet.project.mode"] == "isolated-v1" &&
		labels[prefix+"workload"] == command.WorkloadID &&
		command.InstallationID != "" && labels[prefix+"installation"] == command.InstallationID &&
		command.RuntimeID != "" && labels[prefix+"runtime"] == command.RuntimeID &&
		command.AllocationID != "" && labels[prefix+"allocation"] == command.AllocationID &&
		labels[prefix+"generation"] == strconv.FormatInt(command.Generation, 10)
}

func openProjectService(ctx context.Context, client devicechannel.Client, command projectCommand) {
	lifetime, stop := context.WithCancel(ctx)
	defer stop()
	serveBoundListener(lifetime, client, command.ID, command.ServiceID, func(setup context.Context) net.Listener {
		return projectListener(setup, command, lifetime, stop)
	})
}

// The Agent accepts no destination or host bind address from a service stream.
// The controller owns the one upstream. Listen only in this peer's netns.
func projectListener(ctx context.Context, command projectCommand, lifetime context.Context, stop context.CancelFunc) net.Listener {
	if !relayID.MatchString(command.ServiceID) || command.EngineID == "" || command.Port == 0 ||
		!containerDigest.MatchString(command.PeerID) || !containerDigest.MatchString(command.WorkloadID) {
		return nil
	}
	endpoint, observed := findCurrentDocker(ctx, command.EngineID)
	if endpoint != systemDockerSocket || observed.OSType != "linux" {
		return nil
	}
	t := localDockerTransport(endpoint)
	defer t.CloseIdleConnections()
	inspect := func() int {
		var peer projectContainer
		if localDockerRead(ctx, t, "/containers/"+command.PeerID+"/json", &peer) != nil || !command.matches(peer) {
			return 0
		}
		return peer.State.Pid
	}
	pid := inspect()
	if pid == 0 {
		return nil
	}
	fd, err := unix.PidfdOpen(pid, 0)
	if err != nil {
		return nil
	}
	listener := func() net.Listener {
		namespace, err := os.Open("/proc/" + strconv.Itoa(pid) + "/ns/net")
		if err != nil {
			return nil
		}
		defer namespace.Close()
		host, err := os.Stat("/proc/self/ns/net")
		if err != nil {
			return nil
		}
		target, err := namespace.Stat()
		if err != nil || os.SameFile(host, target) || inspect() != pid {
			return nil
		}
		return listenInPeer(namespace, command.Port)
	}()
	if listener == nil {
		_ = unix.Close(fd)
		return nil
	}
	// The old namespace must not stay pinned after a sidecar exits. A
	// successor with the same Docker ID still gets its own listener.
	go func() {
		defer unix.Close(fd)
		tick := time.NewTicker(500 * time.Millisecond)
		defer tick.Stop()
		poll := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
		for {
			select {
			case <-lifetime.Done():
				return
			case <-tick.C:
				n, err := unix.Poll(poll, 0)
				if err != unix.EINTR && (n != 0 || err != nil) {
					stop()
					return
				}
			}
		}
	}()
	return listener
}

func listenInPeer(ns *os.File, port uint16) net.Listener {
	result := make(chan net.Listener)
	go func() {
		// Go parks its initial OS thread forever when a locked goroutine
		// exits on it. Restore explicitly or the deleted peer's veth can
		// remain pinned, blocking the next incarnation of the same lease.
		runtime.LockOSThread()
		original, err := os.Open("/proc/thread-self/ns/net")
		if err != nil {
			runtime.UnlockOSThread()
			result <- nil
			return
		}
		defer original.Close()
		if unix.Setns(int(ns.Fd()), unix.CLONE_NEWNET) != nil {
			runtime.UnlockOSThread()
			result <- nil
			return
		}
		listener, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: int(port)})
		if unix.Setns(int(original.Fd()), unix.CLONE_NEWNET) != nil {
			// Never return a thread in the peer namespace to the scheduler.
			if listener != nil {
				_ = listener.Close()
			}
			result <- nil
			return
		}
		runtime.UnlockOSThread()
		if err != nil {
			result <- nil
			return
		}
		result <- listener
	}()
	return <-result
}
