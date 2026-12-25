package vm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"regexp"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

var vmEngineInstaller sync.Mutex
var relayID = regexp.MustCompile(`^[a-f0-9-]{36}$`)

type vmEngineSetup struct {
	OperationID       string          `json:"operationId"`
	Provider          string          `json:"provider"`
	InstallationID    string          `json:"installationId"`
	RuntimeIdentityID string          `json:"runtimeIdentityId"`
	Assets            *vmEngineAssets `json:"assets,omitempty"`
}

type vmEngineSetupReceipt struct {
	Phase     string                   `json:"phase"`
	Ownership string                   `json:"ownership,omitempty"`
	Issue     string                   `json:"issue,omitempty"`
	Runtime   *vmEngineRuntimeIdentity `json:"runtime,omitempty"`
}

func RegisterSetup(serviceContext context.Context, client devicechannel.Client, directory string, commands map[string]devicechannel.CommandHandler, runtimePrepared func()) {
	if platformVMEngine == "" {
		return
	}
	commands["vm.engine.retire"] = func(_ context.Context, raw json.RawMessage) error {
		var request struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &request); err != nil {
			return err
		}
		if relayID.MatchString(request.ID) {
			go retireVMEngineForController(serviceContext, client, directory, request.ID, runtimePrepared)
		}
		return nil
	}
	commands["vm.engine.prepare"] = func(_ context.Context, raw json.RawMessage) error {
		var request struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(raw, &request); err != nil {
			return err
		}
		if !relayID.MatchString(request.ID) {
			return nil
		}
		go prepareVMEngineForController(serviceContext, client, directory, request.ID, runtimePrepared)
		return nil
	}
}

func prepareVMEngineForController(parent context.Context, client devicechannel.Client, directory, requestID string, runtimePrepared func()) {
	ctx, stop := context.WithTimeout(parent, 4*time.Minute)
	defer stop()
	reconnect := false
	_ = client.Respond(ctx, requestID, 4096, func(payload []byte) (any, error) {
		var request vmEngineSetup
		if err := json.Unmarshal(payload, &request); err != nil || request.Provider != platformVMEngine || !relayID.MatchString(request.OperationID) ||
			!relayID.MatchString(request.InstallationID) || !relayID.MatchString(request.RuntimeIdentityID) {
			return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
		}
		vmEngineInstaller.Lock()
		defer vmEngineInstaller.Unlock()
		priorChanged, err := finishInterruptedVMEngineRetirement(directory)
		reconnect = priorChanged
		if err != nil {
			return vmEngineSetupReceipt{Phase: "failed", Issue: "native_setup_failed"}, nil
		}
		if request.Assets != nil {
			if err := stageVMEngineAssets(ctx, client.OpenArtifact, directory, request); err != nil {
				log.Printf("VM engine artifacts: %v", err)
				return vmEngineSetupReceipt{Phase: "failed", Issue: "artifact_unavailable"}, nil
			}
		}
		result, err := preparePlatformVMEngine(ctx, directory, request)
		if err != nil {
			log.Printf("%s engine setup: %v", request.Provider, err)
			return vmEngineSetupReceipt{Phase: "failed", Issue: "native_setup_failed"}, nil
		}
		if result.Phase == "ready" {
			var runtimeChanged bool
			result.Runtime, runtimeChanged, err = prepareEngineRuntime(ctx, directory, request)
			reconnect = reconnect || runtimeChanged
			if err != nil {
				log.Printf("%s runtime setup: %v", request.Provider, err)
				return vmEngineSetupReceipt{Phase: "failed", Issue: "runtime_setup_failed"}, nil
			}
		}
		return result, nil
	})
	if reconnect {
		runtimePrepared()
	}
}

func vmEngineInstallMarker(directory string) string {
	return filepath.Join(directory, platformVMEngine+"-installation.json")
}

type vmEngineInstallRecord struct {
	OperationID             string `json:"operationId"`
	Provider                string `json:"provider"`
	ArtifactDigest          string `json:"artifactDigest,omitempty"`
	ManagedHyperVPowerShell bool   `json:"managedHyperVPowerShell,omitempty"`
	HyperVRestartBoot       string `json:"hyperVRestartBoot,omitempty"`
}

func recordVMEngineInstall(directory, operationID, artifactDigest string) error {
	return writeVMEngineInstall(directory, vmEngineInstallRecord{
		OperationID: operationID, ArtifactDigest: artifactDigest,
	})
}

func writeVMEngineInstall(directory string, record vmEngineInstallRecord) error {
	record.Provider = platformVMEngine
	return service.WriteInstalledFile(vmEngineInstallMarker(directory), 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(record)
	})
}

func vmEngineInstall(directory string) (*vmEngineInstallRecord, error) {
	data, err := os.ReadFile(vmEngineInstallMarker(directory))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var record vmEngineInstallRecord
	if err := json.Unmarshal(data, &record); err != nil || record.Provider != platformVMEngine || !relayID.MatchString(record.OperationID) {
		return nil, errors.New("invalid native engine ownership record")
	}
	return &record, nil
}
