package vm

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
	"path/filepath"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

var errVMEngineRestartRequired = errors.New("a reboot is required to finish VM engine removal")

// RestartRequired reports whether a VM engine retirement error requires exiting the service for a reboot.
func RestartRequired(err error) bool { return errors.Is(err, errVMEngineRestartRequired) }

type vmEngineRetirement struct {
	OperationID    string `json:"operationId"`
	Provider       string `json:"provider"`
	InstallationID string `json:"installationId"`
	NamespaceID    string `json:"nativeRuntimeNamespaceId"`
	RemoveEngine   bool   `json:"removeEngine"`
	Uninstall      bool   `json:"uninstall,omitempty"`
	ManagedRuntime bool   `json:"managedRuntime,omitempty"`
	Type           string `json:"type,omitempty"`
	Finalized      bool   `json:"finalized,omitempty"`
}

func retireVMEngineForController(parent context.Context, client devicechannel.Client, directory, requestID string, runtimeChanged func()) {
	ctx, stop := context.WithTimeout(parent, 95*time.Second)
	defer stop()
	reconnect := false
	_ = client.Respond(ctx, requestID, 4096, func(payload []byte) (any, error) {
		var request vmEngineRetirement
		if err := json.Unmarshal(payload, &request); err != nil || request.Provider != platformVMEngine ||
			!relayID.MatchString(request.OperationID) || !relayID.MatchString(request.InstallationID) || !relayID.MatchString(request.NamespaceID) {
			return map[string]string{"type": "retry"}, nil
		}
		vmEngineInstaller.Lock()
		defer vmEngineInstaller.Unlock()
		outcome, updated, err := retireVMEngine(ctx, directory, request)
		reconnect = updated
		if err != nil {
			log.Printf("%s engine retirement: %v", request.Provider, err)
			return map[string]string{"type": "retry"}, nil
		}
		return map[string]string{"type": outcome}, nil
	})
	if reconnect {
		runtimeChanged()
	}
}

func retireVMEngine(ctx context.Context, directory string, request vmEngineRetirement) (string, bool, error) {
	receiptPath := filepath.Join(directory, request.Provider+"-retirement.json")
	data, err := os.ReadFile(receiptPath)
	var prior vmEngineRetirement
	if err == nil && json.Unmarshal(data, &prior) == nil && prior.OperationID == request.OperationID &&
		prior.NamespaceID == request.NamespaceID && prior.InstallationID == request.InstallationID && prior.Uninstall == request.Uninstall {
		if prior.Finalized {
			return prior.Type, false, nil
		}
		changed, err := finalizeVMEngineRetirement(directory, receiptPath, prior)
		return prior.Type, changed, err
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", false, err
	}

	loader := filepath.Join(directory, "vm-runtime.json")
	data, err = os.ReadFile(loader)
	if errors.Is(err, os.ErrNotExist) {
		return "retained", false, nil
	}
	if err != nil {
		return "", false, err
	}
	var config vmRuntimeConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return "", false, err
	}
	identity, err := configuredVMIdentity(config.Config, request.InstallationID)
	if err != nil {
		return "", false, err
	}
	if identity == nil || identity.NamespaceID != request.NamespaceID {
		return "retained", false, nil
	}
	outcome := "retained"
	if request.RemoveEngine {
		managed, err := vmEngineInstall(directory)
		if err != nil {
			return "", false, err
		}
		if managed != nil || (request.Uninstall && request.Provider == "hyperv") {
			outcome, err = retirePlatformVMEngine(ctx, directory, config.Config)
			if err != nil || outcome == "restart_required" {
				return outcome, false, err
			}
		}
	}
	if request.Uninstall && outcome != "removed" {
		return outcome, false, nil
	}
	request.Type = outcome
	request.ManagedRuntime = ownsVMRuntime(config, directory, request.Provider)
	if err := saveVMEngineRetirement(receiptPath, request); err != nil {
		return "", false, err
	}
	changed, err := finalizeVMEngineRetirement(directory, receiptPath, request)
	return outcome, changed, err
}

func saveVMEngineRetirement(path string, receipt vmEngineRetirement) error {
	return service.WriteInstalledFile(path, 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(receipt)
	})
}

func finalizeVMEngineRetirement(directory, path string, receipt vmEngineRetirement) (bool, error) {
	changed, err := completeLocalVMRemoval(directory, receipt.Provider, receipt.Type, receipt.ManagedRuntime)
	if err != nil {
		return changed, err
	}
	receipt.Finalized = true
	return changed, saveVMEngineRetirement(path, receipt)
}

func finishInterruptedVMEngineRetirement(directory string) (bool, error) {
	path := filepath.Join(directory, platformVMEngine+"-retirement.json")
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var saved vmEngineRetirement
	if err := json.Unmarshal(data, &saved); err != nil || saved.Provider != platformVMEngine ||
		!relayID.MatchString(saved.OperationID) || (saved.Type != "removed" && saved.Type != "retained") {
		return false, errors.New("invalid VM engine retirement receipt")
	}
	if saved.Finalized {
		return false, nil
	}
	return finalizeVMEngineRetirement(directory, path, saved)
}

func completeLocalVMRemoval(directory, provider, outcome string, managedRuntime bool) (bool, error) {
	if outcome == "removed" {
		if err := service.RemoveFile(vmEngineInstallMarker(directory)); err != nil {
			return false, err
		}
	}
	if !managedRuntime {
		return false, nil
	}
	loaderPath := filepath.Join(directory, "vm-runtime.json")
	data, err := os.ReadFile(loaderPath)
	changed := err == nil
	if changed {
		var loader vmRuntimeConfig
		if err := json.Unmarshal(data, &loader); err != nil {
			return false, err
		}
		if !ownsVMRuntime(loader, directory, provider) {
			return false, errors.New("managed VM Runtime configuration changed during removal")
		}
		if err := service.RemoveFile(loaderPath); err != nil {
			return false, err
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return false, err
	}
	if err := service.RemoveFile(managedVMRuntimeConfig(directory, provider)); err != nil {
		return changed, err
	}
	return changed, os.RemoveAll(vmEngineReleaseDirectory(directory))
}

// Device retirement also drops its own engine when the local namespace and use can be confirmed.
func RetireHostEngine(parent context.Context, directory string) error {
	if platformVMEngine == "" {
		return nil
	}
	vmEngineInstaller.Lock()
	defer vmEngineInstaller.Unlock()
	if _, err := finishInterruptedVMEngineRetirement(directory); err != nil {
		return err
	}
	installed, err := vmEngineInstall(directory)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(directory, "vm-runtime.json"))
	if errors.Is(err, os.ErrNotExist) {
		// No VM Runtime can be running once the device launcher has been closed.
		return os.RemoveAll(vmEngineReleaseDirectory(directory))
	}
	if err != nil {
		return err
	}
	var loader vmRuntimeConfig
	if err := json.Unmarshal(data, &loader); err != nil {
		return err
	}
	data, err = os.ReadFile(loader.Config)
	if err != nil {
		return err
	}
	var config vmEngineRuntimeConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return err
	}
	identity, err := configuredVMIdentity(loader.Config, config.InstallationID)
	if err != nil || identity == nil {
		return err
	}
	outcome := "retained"
	if installed != nil {
		ctx, stop := context.WithTimeout(parent, 90*time.Second)
		defer stop()
		outcome, err = retirePlatformVMEngine(ctx, directory, loader.Config)
		if err != nil {
			return err
		}
		if outcome == "restart_required" {
			return errVMEngineRestartRequired
		}
	}
	if !ownsVMRuntime(loader, directory, platformVMEngine) {
		_, err = completeLocalVMRemoval(directory, platformVMEngine, outcome, false)
		return err
	}
	// Native removal is complete. Persist the decision before deleting the loader
	// so an interrupted file cleanup can finish without re-running native actions.
	receipt := vmEngineRetirement{
		OperationID:    identity.RuntimeIdentityID,
		Provider:       platformVMEngine,
		InstallationID: identity.InstallationID,
		NamespaceID:    identity.NamespaceID,
		ManagedRuntime: true,
		Type:           outcome,
	}
	path := filepath.Join(directory, platformVMEngine+"-retirement.json")
	if err := saveVMEngineRetirement(path, receipt); err != nil {
		return err
	}
	_, err = finalizeVMEngineRetirement(directory, path, receipt)
	return err
}
