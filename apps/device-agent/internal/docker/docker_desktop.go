//go:build darwin || windows

package docker

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

var dockerDesktopLifecycle sync.Mutex
var errDesktopDockerConflict = errors.New("another installation occupies the Docker Desktop footprint")
var desktopDockerAssetDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type desktopDockerInstall struct {
	OperationID string             `json:"operationId"`
	Artifact    desktopDockerAsset `json:"artifact"`
}

type desktopDockerAsset struct {
	Digest string `json:"digest"`
	Bytes  int64  `json:"bytes"`
	Format string `json:"format,omitempty"`
}

type openDockerArtifact func(context.Context, string) (io.ReadCloser, error)

type desktopDockerState struct {
	desktopDockerInstall
	Fingerprint string `json:"fingerprint,omitempty"`
	EngineID    string `json:"engineId,omitempty"`
	Removing    string `json:"removing,omitempty"`
	Issue       string `json:"issue,omitempty"`
}

func registerPlatformDockerCommands(service context.Context, client devicechannel.Client, directory string, commands map[string]devicechannel.CommandHandler) {
	handle := func(respond func(context.Context, []byte) any) devicechannel.CommandHandler {
		return func(ctx context.Context, raw json.RawMessage) error {
			var command dockerChannelCommand
			if err := json.Unmarshal(raw, &command); err != nil {
				return err
			}
			if !relayID.MatchString(command.ID) {
				return nil
			}
			go func() {
				ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
				defer cancel()
				_ = client.Respond(ctx, command.ID, 4096, func(data []byte) (any, error) {
					return respond(ctx, data), nil
				})
			}()
			return nil
		}
	}
	commands["docker.install.desktop"] = handle(func(ctx context.Context, data []byte) any {
		var request desktopDockerInstall
		if json.Unmarshal(data, &request) != nil || !relayID.MatchString(request.OperationID) ||
			!desktopDockerAssetDigest.MatchString(request.Artifact.Digest) || request.Artifact.Bytes < 1 || request.Artifact.Bytes >= math.MaxInt64 {
			return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_artifact_unavailable"}
		}
		return ensureDesktopDocker(ctx, service, client.OpenArtifact, directory, request)
	})
	commands["docker.retire.checked"] = handle(func(ctx context.Context, data []byte) any {
		var request struct {
			OperationID string `json:"operationId"`
			EngineID    string `json:"engineId"`
			Uninstall   bool   `json:"uninstall"`
		}
		result := "retry"
		if json.Unmarshal(data, &request) == nil && relayID.MatchString(request.OperationID) && request.EngineID != "" && request.Uninstall {
			result = retireDesktopDocker(ctx, service, directory, request.OperationID, request.EngineID)
		}
		return map[string]string{"type": result}
	})
}

func desktopDockerStatePath(directory string) string {
	return filepath.Join(directory, "docker-desktop.json")
}

func readDesktopDockerState(directory string) (*desktopDockerState, error) {
	data, err := os.ReadFile(desktopDockerStatePath(directory))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var state desktopDockerState
	if json.Unmarshal(data, &state) != nil || !relayID.MatchString(state.OperationID) ||
		!desktopDockerAssetDigest.MatchString(state.Artifact.Digest) || state.Artifact.Bytes < 1 || state.Artifact.Bytes >= math.MaxInt64 ||
		(state.Fingerprint != "" && !desktopDockerAssetDigest.MatchString(state.Fingerprint)) ||
		(state.Removing != "" && !relayID.MatchString(state.Removing)) {
		return nil, errors.New("invalid Docker Desktop installation receipt")
	}
	return &state, nil
}

func saveDesktopDockerState(directory string, state *desktopDockerState) error {
	return service.WriteInstalledFile(desktopDockerStatePath(directory), 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(state)
	})
}

// Only product-specific endpoints may associate a daemon with Desktop.
func desktopDockerEndpoints() []dockerEndpoint {
	var result []dockerEndpoint
	for _, endpoint := range dockerEndpoints() {
		if strings.HasPrefix(endpoint.source, "Docker Desktop") {
			result = append(result, endpoint)
		}
	}
	return result
}

type desktopDockerObservation struct {
	address string
	info    localDockerInfo
}

func desktopDockerObservations(ctx context.Context) []desktopDockerObservation {
	endpoints := desktopDockerEndpoints()
	probe, stop := context.WithTimeout(ctx, 2*time.Second)
	defer stop()
	replies := make(chan desktopDockerObservation, len(endpoints))
	for _, endpoint := range endpoints {
		go func() {
			info, _ := readLocalDockerInfo(probe, endpoint.address)
			replies <- desktopDockerObservation{address: endpoint.address, info: info}
		}()
	}
	var observations []desktopDockerObservation
	for range endpoints {
		observation := <-replies
		if observation.info.ID != "" {
			observations = append(observations, observation)
		}
	}
	return observations
}

func ensureDesktopDocker(ctx, serviceContext context.Context, open openDockerArtifact, directory string, request desktopDockerInstall) dockerInstallReceipt {
	if !dockerDesktopLifecycle.TryLock() {
		return dockerInstallReceipt{Type: "pending"}
	}

	// A background install owns the lock until native preparation finishes.
	background := false
	defer func() {
		if !background {
			dockerDesktopLifecycle.Unlock()
		}
	}()
	state, err := readDesktopDockerState(directory)
	if err != nil {
		return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
	}
	if state != nil && state.Removing != "" {
		if !platformDockerDesktopAbsent() {
			return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
		}
		state = nil
	}
	if state != nil && state.Issue != "" {
		issue := state.Issue
		if err := service.RemoveFile(desktopDockerStatePath(directory)); err != nil {
			return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
		}
		if issue == "installation_failed" {
			issue = ""
		}
		return dockerInstallReceipt{Type: "failed", Issue: issue}
	}
	fingerprint, err := desktopDockerFingerprint()
	if err != nil {
		return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
	}
	if fingerprint != "" {
		managed := state != nil && state.Fingerprint == fingerprint
		observed := desktopDockerObservations(ctx)
		if len(observed) > 1 {
			return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
		}
		if len(observed) == 1 && observed[0].info.OSType == "linux" && observed[0].info.ServerVersion != "" {
			info := observed[0].info
			if managed && state.EngineID != info.ID {
				if state.EngineID != "" {
					return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
				}
				state.EngineID = info.ID
				if err := saveDesktopDockerState(directory, state); err != nil {
					return dockerInstallReceipt{Type: "failed"}
				}
			}
			return dockerInstallReceipt{Type: "ready", NativeID: info.ID, Version: info.ServerVersion, Managed: &managed}
		}
		if dockerDesktopVirtualizationUnavailable(ctx) {
			return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_virtualization_unavailable"}
		}
		return dockerInstallReceipt{Type: "pending", Issue: "docker_desktop_needs_start"}
	}
	if dockerDesktopVirtualizationUnavailable(ctx) {
		return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_virtualization_unavailable"}
	}
	if state != nil && state.Fingerprint != "" {
		return dockerInstallReceipt{Type: "failed", Issue: "docker_desktop_package_conflict"}
	}
	if state == nil {
		state = &desktopDockerState{desktopDockerInstall: request}
		if err := saveDesktopDockerState(directory, state); err != nil {
			return dockerInstallReceipt{Type: "failed"}
		}
	}
	background = true
	go func() {
		defer dockerDesktopLifecycle.Unlock()
		artifact, issue, err := stageDesktopDocker(serviceContext, open, directory, state.Artifact)
		if err == nil {
			defer os.Remove(artifact)
			issue = ""
			if err = installPlatformDockerDesktop(serviceContext, artifact); err == nil {
				state.Fingerprint, err = desktopDockerFingerprint()
				if err == nil && state.Fingerprint == "" {
					err = errors.New("installed Docker Desktop package is missing")
				}
			}
		}
		if err != nil {
			if serviceContext.Err() != nil {
				return
			}
			log.Printf("Docker Desktop installation: %v", err)
			if errors.Is(err, errDesktopDockerConflict) {
				issue = "docker_desktop_package_conflict"
			}
			state.Issue = issue
			if state.Issue == "" {
				state.Issue = "installation_failed"
			}
		}
		if err := saveDesktopDockerState(directory, state); err != nil {
			log.Printf("Docker Desktop installation receipt: %v", err)
		}
	}()
	return dockerInstallReceipt{Type: "pending"}
}

func stageDesktopDocker(ctx context.Context, open openDockerArtifact, directory string, asset desktopDockerAsset) (string, string, error) {
	const issue = "docker_desktop_artifact_unavailable"
	name := asset.Digest
	platform := runtime.GOOS
	if platform == "darwin" {
		platform = "macos"
		name += ".dmg"
	} else {
		name += ".exe"
	}
	target := filepath.Join(directory, "docker-engine-assets", name)
	if err := downloadDockerDesktopArtifact(ctx, open, "/join/docker-engine-assets/"+platform+"/"+runtime.GOARCH+"/"+asset.Digest, asset, target, 0600); err != nil {
		return "", issue, err
	}
	return target, "", nil
}

func downloadDockerDesktopArtifact(ctx context.Context, open openDockerArtifact, route string, asset desktopDockerAsset, target string, mode os.FileMode) error {
	reader, err := open(ctx, route)
	if err != nil {
		return err
	}
	defer reader.Close()
	return service.WriteInstalledFile(target, mode, func(file io.Writer) error {
		digest := sha256.New()
		size, err := io.Copy(io.MultiWriter(file, digest), io.LimitReader(reader, asset.Bytes+1))
		if err != nil {
			return err
		}
		if size != asset.Bytes || hex.EncodeToString(digest.Sum(nil)) != asset.Digest {
			return errors.New("engine artifact checksum mismatch")
		}
		return nil
	})
}

func desktopDockerFingerprint() (string, error) {
	if platformDockerDesktopAbsent() {
		return "", nil
	}
	// Include both the application and its uninstaller. A replacement or a
	// partially removed application cannot inherit a managed removal intent.
	digest := sha256.New()
	for _, path := range platformDockerDesktopFootprint() {
		real, err := filepath.EvalSymlinks(path)
		if err != nil {
			return "", err
		}
		if real != path && !(runtime.GOOS == "windows" && strings.EqualFold(real, path)) {
			return "", errors.New("Docker Desktop package path was redirected")
		}
		if err := hashDesktopDockerFile(digest, path); err != nil {
			return "", err
		}
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

func hashDesktopDockerFile(digest io.Writer, path string) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("Docker Desktop package file is not regular")
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return err
	}
	_, err = digest.Write(hash.Sum(nil))
	return err
}

func retireDesktopDocker(ctx, service context.Context, directory, operationID, engineID string) string {
	if !dockerDesktopLifecycle.TryLock() {
		return "retry"
	}
	background := false
	defer func() {
		if !background {
			dockerDesktopLifecycle.Unlock()
		}
	}()
	state, err := readDesktopDockerState(directory)
	if err != nil {
		return "retry"
	}
	if state == nil || state.EngineID != engineID || state.Fingerprint == "" {
		return "retained"
	}
	if state.Removing == operationID && platformDockerDesktopAbsent() {
		return "removed"
	}
	fingerprint, err := desktopDockerFingerprint()
	if err != nil {
		return "retry"
	}
	if fingerprint == "" || fingerprint != state.Fingerprint {
		return "retained"
	}
	if state.Removing != "" && state.Removing != operationID {
		return "retry"
	}
	if state.Issue != "" {
		return "retained"
	}
	if !desktopDockerCanRemove(ctx, engineID) {
		return "retained"
	}
	state.Removing = operationID
	if err := saveDesktopDockerState(directory, state); err != nil {
		return "retry"
	}
	background = true
	go func() {
		defer dockerDesktopLifecycle.Unlock()
		if err := removePlatformDockerDesktop(service); err != nil && service.Err() == nil {
			log.Printf("Docker Desktop uninstall: %v", err)
			state.Issue = "docker_desktop_package_conflict"
			if err := saveDesktopDockerState(directory, state); err != nil {
				log.Printf("Docker Desktop removal receipt: %v", err)
			}
		}
	}()
	return "retry"
}

func desktopDockerCanRemove(ctx context.Context, selected string) bool {
	// Other Desktop daemons can share this installation. Refuse to remove it
	// when the engine is ambiguous, changed, or has workloads outside Hitchlet.
	observed := desktopDockerObservations(ctx)
	if len(observed) != 1 {
		return false
	}
	engine := observed[0]
	return engine.info.ID == selected && localDockerHasNoWorkload(ctx, engine.address) && platformDockerDesktopDataScope()
}

func localDockerHasNoWorkload(ctx context.Context, address string) bool {
	transport := localDockerTransport(address)
	defer transport.CloseIdleConnections()
	var containers []json.RawMessage
	if err := localDockerRead(ctx, transport, "/containers/json?all=true", &containers); err != nil || containers == nil || len(containers) != 0 {
		return false
	}
	// The Windows vendor uninstaller preserves data. The macOS uninstaller
	// deletes the Desktop VM store, so even unreferenced images count as data.
	if runtime.GOOS == "windows" {
		return true
	}
	var images []json.RawMessage
	if err := localDockerRead(ctx, transport, "/images/json?all=true", &images); err != nil || images == nil || len(images) != 0 {
		return false
	}
	var volumes struct{ Volumes []json.RawMessage }
	if err := localDockerRead(ctx, transport, "/volumes", &volumes); err != nil || len(volumes.Volumes) != 0 {
		return false
	}
	var networks []struct {
		Name  string
		Scope string
	}
	if err := localDockerRead(ctx, transport, "/networks", &networks); err != nil || networks == nil {
		return false
	}
	for _, network := range networks {
		if network.Scope != "local" || (network.Name != "bridge" && network.Name != "host" && network.Name != "none") {
			return false
		}
	}
	return true
}

// Host cleanup waits for any native invocation to leave its receipt and reuses
// the same removal decision as the selected engine's retirement.
func RetireManaged(ctx context.Context, directory string) error {
	dockerDesktopLifecycle.Lock()
	defer dockerDesktopLifecycle.Unlock()
	state, err := readDesktopDockerState(directory)
	if err != nil || state == nil {
		return err
	}
	fingerprint, err := desktopDockerFingerprint()
	if err != nil {
		return err
	}
	if state.EngineID != "" && fingerprint != "" && fingerprint == state.Fingerprint && desktopDockerCanRemove(ctx, state.EngineID) {
		if err := removePlatformDockerDesktop(ctx); err != nil {
			return err
		}
	}
	return service.RemoveFile(desktopDockerStatePath(directory))
}
