package docker

import (
	"strings"
	"testing"
)

func TestProjectServiceMatchesOnlyOwnedPeer(t *testing.T) {
	cmd := projectCommand{WorkloadID: strings.Repeat("a", 64), PeerID: strings.Repeat("b", 64), Image: "netbirdio/netbird@sha256:" + strings.Repeat("c", 64), InstallationID: "i", RuntimeID: "r", AllocationID: "a", Generation: 2}
	peer := projectContainer{ID: cmd.PeerID, Name: "/hitchlet-peer-" + cmd.WorkloadID}
	peer.State.Running = true
	peer.State.Pid = 12345
	peer.HostConfig.NetworkMode = "bridge"
	peer.Config.Image = cmd.Image
	peer.Config.Labels = map[string]string{
		"io.hitchlet.project.mode":              "isolated-v1",
		"io.hitchlet.project-peer.installation": "i",
		"io.hitchlet.project-peer.runtime":      "r",
		"io.hitchlet.project-peer.allocation":   "a",
		"io.hitchlet.project-peer.generation":   "2",
		"io.hitchlet.project-peer.workload":     cmd.WorkloadID,
	}
	if !cmd.matches(peer) {
		t.Fatal("expected owned peer")
	}
	for key, value := range peer.Config.Labels {
		peer.Config.Labels[key] = "changed"
		if cmd.matches(peer) {
			t.Fatal("ignored", key)
		}
		peer.Config.Labels[key] = value
	}
	for _, mode := range []string{"host", "container:" + cmd.WorkloadID, "none"} {
		peer.HostConfig.NetworkMode = mode
		if cmd.matches(peer) {
			t.Fatal("accepted", mode)
		}
	}
	peer.HostConfig.NetworkMode = "bridge"
	peer.State.Running = false
	if cmd.matches(peer) {
		t.Fatal("accepted dead peer")
	}
	peer.State.Running = true
	peer.Config.Labels["io.hitchlet.allocation"] = "a"
	if cmd.matches(peer) {
		t.Fatal("accepted workload")
	}
}
