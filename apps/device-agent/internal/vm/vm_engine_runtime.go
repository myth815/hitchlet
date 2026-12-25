package vm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

type vmEngineRuntimeIdentity struct {
	InstallationID    string `json:"installationId"`
	RuntimeIdentityID string `json:"runtimeIdentityId"`
	NamespaceID       string `json:"nativeRuntimeNamespaceId"`
	ManagedByDevice   bool   `json:"managedByDevice,omitempty"`
}

type vmEngineRuntimeConfig struct {
	vmEngineRuntimeIdentity
	NamespaceFile  string `json:"namespaceFile,omitempty"`
	StateDirectory string `json:"stateDirectory,omitempty"`
}

func prepareEngineRuntime(ctx context.Context, directory string, request vmEngineSetup) (*vmEngineRuntimeIdentity, bool, error) {
	file := filepath.Join(directory, "vm-runtime.json")
	var loader vmRuntimeConfig
	if data, err := os.ReadFile(file); err == nil {
		if err := json.Unmarshal(data, &loader); err != nil {
			return nil, false, err
		}
		identity, err := configuredVMIdentity(loader.Config, request.InstallationID)
		if err != nil {
			return nil, false, err
		}
		if identity == nil {
			return nil, false, errors.New("VM runtime belongs to a different installation")
		}
		identity.ManagedByDevice = ownsVMRuntime(loader, directory, request.Provider)
		return identity, false, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}

	var asset *vmEngineAsset
	if request.Assets != nil {
		asset = &request.Assets.Runtime
	}
	bundle := localVMRuntimeBundle(directory, request.Provider, asset)
	if !validVMRuntimeBundle(bundle, request.Provider) {
		return nil, false, nil
	}
	node, entrypoint := vmRuntimeBundleFiles(request.Provider)
	loader.Node = filepath.Join(bundle, node)
	loader.Entrypoint = filepath.Join(bundle, entrypoint)
	root := filepath.Join(directory, "engines", request.Provider+"-runtime")
	if err := os.MkdirAll(root, 0700); err != nil {
		return nil, false, err
	}
	loader.Config = managedVMRuntimeConfig(directory, request.Provider)
	loader.ManagedByDevice = true
	settings := map[string]any{"installationId": request.InstallationID}
	marker := filepath.Join(root, "namespace.json")
	environment := "HITCHLET_HYPERV_RUNTIME_CONFIG"
	if request.Provider == "hyperv" {
		marker = filepath.Join(root, "state", "namespace.json")
		settings["stateDirectory"] = filepath.Join(root, "state")
		settings["workRoot"] = filepath.Join(root, "virtual-machines")
	} else {
		environment = "HITCHLET_TART_RUNTIME_CONFIG"
		executable := locateTartForRuntime(ctx, directory)
		if executable == "" {
			return nil, false, errors.New("the prepared Tart executable is unavailable")
		}
		settings["enabled"] = true
		settings["executable"] = executable
		settings["tartHome"] = filepath.Join(root, "tart-home")
		settings["manifestDirectory"] = filepath.Join(root, "manifests")
		settings["templateRegistryDirectory"] = filepath.Join(root, "templates")
		settings["journalFile"] = filepath.Join(root, "journal.json")
		settings["namespaceFile"] = marker
	}
	// A retired engine keeps its namespace, templates and journal. Report the
	// original identity so the Controller can verify its previous binding.
	runtimeID := request.RuntimeIdentityID
	retained, err := readVMNamespace(marker, request.InstallationID)
	if err == nil {
		runtimeID = retained.RuntimeIdentityID
	} else if !errors.Is(err, os.ErrNotExist) {
		return nil, false, err
	}
	settings["runtimeIdentityId"] = runtimeID
	if err := service.WriteInstalledFile(loader.Config, 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(settings)
	}); err != nil {
		return nil, false, err
	}
	identity, err := configuredVMIdentity(loader.Config, request.InstallationID)
	if errors.Is(err, os.ErrNotExist) {
		command := exec.CommandContext(ctx, loader.Node, loader.Entrypoint, "--init")
		command.Env = append(os.Environ(), environment+"="+loader.Config)
		if output, err := command.CombinedOutput(); err != nil {
			return nil, false, fmt.Errorf("initialise VM ownership: %w: %.300s", err, output)
		}
		identity, err = configuredVMIdentity(loader.Config, request.InstallationID)
	}
	if err != nil {
		return nil, false, err
	}
	if identity == nil || identity.RuntimeIdentityID != runtimeID ||
		(retained != nil && identity.NamespaceID != retained.NamespaceID) {
		return nil, false, errors.New("VM namespace belongs to a different setup")
	}
	if err := service.WriteInstalledFile(file, 0600, func(file io.Writer) error {
		return json.NewEncoder(file).Encode(loader)
	}); err != nil {
		return nil, false, err
	}
	identity.ManagedByDevice = true
	return identity, true, nil
}

func managedVMRuntimeConfig(directory, provider string) string {
	return filepath.Join(directory, "engines", provider+"-runtime", "config.json")
}

func ownsVMRuntime(loader vmRuntimeConfig, directory, provider string) bool {
	return loader.ManagedByDevice && loader.Config == managedVMRuntimeConfig(directory, provider)
}

func configuredVMIdentity(configFile, installationID string) (*vmEngineRuntimeIdentity, error) {
	data, err := os.ReadFile(configFile)
	if err != nil {
		return nil, err
	}
	var config vmEngineRuntimeConfig
	if err := json.Unmarshal(data, &config); err != nil {
		return nil, err
	}
	if config.InstallationID != installationID {
		return nil, nil
	}
	marker := config.NamespaceFile
	if platformVMEngine == "hyperv" {
		marker = filepath.Join(config.StateDirectory, "namespace.json")
	}
	identity, err := readVMNamespace(marker, installationID)
	if err != nil {
		return nil, err
	}
	if identity.RuntimeIdentityID != config.RuntimeIdentityID {
		return nil, errors.New("VM ownership marker differs from the Runtime configuration")
	}
	return identity, nil
}

func readVMNamespace(marker, installationID string) (*vmEngineRuntimeIdentity, error) {
	if !filepath.IsAbs(marker) {
		return nil, errors.New("VM ownership marker must be an absolute path")
	}
	data, err := os.ReadFile(marker)
	if err != nil {
		return nil, err
	}
	var identity vmEngineRuntimeIdentity
	if err := json.Unmarshal(data, &identity); err != nil {
		return nil, err
	}
	if identity.InstallationID != installationID ||
		!relayID.MatchString(identity.RuntimeIdentityID) || !relayID.MatchString(identity.NamespaceID) {
		return nil, errors.New("VM ownership marker differs from the Runtime configuration")
	}
	return &identity, nil
}

func locateTartForRuntime(ctx context.Context, directory string) string {
	for _, name := range []string{managedTartBundleBinary(directory), filepath.Join(directory, "engines", "tart"), "/opt/homebrew/bin/tart", "/usr/local/bin/tart"} {
		if _, err := service.CommandOutput(ctx, name, "--version"); err == nil {
			return name
		}
	}
	return ""
}

func managedTartBundleBinary(directory string) string {
	return filepath.Join(directory, "engines", "tart.app", "Contents", "MacOS", "tart")
}
