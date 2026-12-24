package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
	"golang.org/x/sys/unix"
)

const platformVMEngine = "tart"

func preparePlatformVMEngine(ctx context.Context, directory string, request vmEngineSetup) (vmEngineSetupReceipt, error) {
	if runtime.GOARCH != "arm64" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	managed := managedTartInstallation(directory)
	if _, err := os.Stat(managed); err == nil {
		owned, err := verifiedTartInstall(directory, managed)
		if err != nil || !owned {
			return vmEngineSetupReceipt{}, errors.New("managed Tart path has no ownership record")
		}
		if _, err := service.CommandOutput(ctx, managed, "--version"); err != nil {
			return vmEngineSetupReceipt{}, err
		}
		return vmEngineSetupReceipt{Phase: "ready", Ownership: "managed"}, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return vmEngineSetupReceipt{}, err
	}
	for _, executable := range []string{"/opt/homebrew/bin/tart", "/usr/local/bin/tart"} {
		if _, err := service.CommandOutput(ctx, executable, "--version"); err == nil {
			return vmEngineSetupReceipt{Phase: "ready", Ownership: "attached"}, nil
		}
	}
	var asset *vmEngineAsset
	if request.Assets != nil {
		asset = request.Assets.Tart
	}
	if asset != nil && asset.Format == "bundle" {
		return installTartBundle(ctx, directory, request.OperationID, localTartAsset(directory, asset))
	}
	source, err := os.Open(localTartAsset(directory, asset))
	if errors.Is(err, os.ErrNotExist) {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "installer_unavailable"}, nil
	}
	if err != nil {
		return vmEngineSetupReceipt{}, err
	}
	defer source.Close()
	info, err := source.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return vmEngineSetupReceipt{}, errors.New("staged Tart executable is unavailable")
	}
	hash := sha256.New()
	if _, err := io.Copy(hash, source); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if _, err := source.Seek(0, io.SeekStart); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if err := recordVMEngineInstall(directory, request.OperationID, hex.EncodeToString(hash.Sum(nil))); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if err := os.MkdirAll(filepath.Dir(managed), 0700); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if err := service.WriteInstalledFile(managed, 0700, func(destination io.Writer) error {
		_, err := io.Copy(destination, source)
		return err
	}); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if _, err := service.CommandOutput(ctx, managed, "--version"); err != nil {
		_ = service.RemoveFile(managed)
		return vmEngineSetupReceipt{}, err
	}
	return vmEngineSetupReceipt{Phase: "ready", Ownership: "managed"}, nil
}

func retirePlatformVMEngine(ctx context.Context, directory, configFile string) (string, error) {
	executable := managedTartInstallation(directory)
	if _, err := os.Stat(executable); errors.Is(err, os.ErrNotExist) {
		if executable == managedTartBundleBinary(directory) {
			if _, err := os.Lstat(filepath.Join(directory, "engines", "tart.app")); err == nil {
				return "retained", nil
			} else if !errors.Is(err, os.ErrNotExist) {
				return "", err
			}
		}
		return "removed", nil
	} else if err != nil {
		return "", err
	}
	owned, err := verifiedTartInstall(directory, executable)
	if err != nil {
		return "", err
	}
	if !owned {
		return "retained", nil
	}
	data, err := os.ReadFile(configFile)
	if err != nil {
		return "", err
	}
	var config struct {
		Executable string `json:"executable"`
		TartHome   string `json:"tartHome"`
	}
	if err := json.Unmarshal(data, &config); err != nil {
		return "", err
	}
	if config.Executable != executable || !filepath.IsAbs(config.TartHome) {
		return "retained", nil
	}
	command := exec.CommandContext(ctx, executable, "list", "--source", "local", "--format", "json")
	command.Env = append(os.Environ(), "TART_HOME="+config.TartHome)
	list, err := command.Output()
	if err != nil {
		return "", err
	}
	var vms []json.RawMessage
	if err := json.Unmarshal(list, &vms); err != nil || vms == nil {
		return "", errors.New("Tart VM inventory is incomplete")
	}
	if len(vms) > 0 {
		return "retained", nil
	}
	if executable == managedTartBundleBinary(directory) {
		bundle := filepath.Join(directory, "engines", "tart.app")
		if err := service.RunCommand(ctx, "/usr/bin/codesign", "--verify", "--strict", "--deep", bundle); err != nil {
			return "retained", nil
		}
		if err := os.RemoveAll(bundle); err != nil {
			return "", err
		}
	} else if err := service.RemoveFile(executable); err != nil {
		return "", err
	}
	return "removed", nil
}

func managedTartInstallation(directory string) string {
	binary := managedTartBundleBinary(directory)
	if _, err := os.Lstat(filepath.Join(directory, "engines", "tart.app")); !errors.Is(err, os.ErrNotExist) {
		return binary
	}
	return filepath.Join(directory, "engines", "tart")
}

func installTartBundle(ctx context.Context, directory, operationID, archive string) (vmEngineSetupReceipt, error) {
	var failed vmEngineSetupReceipt
	if _, err := os.Stat(archive); errors.Is(err, os.ErrNotExist) {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "installer_unavailable"}, nil
	}
	engines := filepath.Join(directory, "engines")
	if err := os.MkdirAll(engines, 0700); err != nil {
		return failed, err
	}
	stage, err := os.MkdirTemp(engines, ".tart-bundle-")
	if err != nil {
		return failed, err
	}
	defer os.RemoveAll(stage)
	if err := unpackVMEngineArchive(archive, stage); err != nil {
		return failed, err
	}
	bundle := filepath.Join(stage, "tart.app")
	if err := service.RunCommand(ctx, "/usr/bin/codesign", "--verify", "--strict", "--deep", bundle); err != nil {
		return failed, err
	}
	binary := filepath.Join(bundle, "Contents", "MacOS", "tart")
	if _, err := service.CommandOutput(ctx, binary, "--version"); err != nil {
		return failed, err
	}
	digest, err := tartExecutableDigest(binary)
	if err != nil {
		return failed, err
	}
	if err := recordVMEngineInstall(directory, operationID, digest); err != nil {
		return failed, err
	}
	if err := unix.RenamexNp(bundle, filepath.Join(engines, "tart.app"), unix.RENAME_EXCL); err != nil {
		return failed, err
	}
	return vmEngineSetupReceipt{Phase: "ready", Ownership: "managed"}, nil
}

func verifiedTartInstall(directory, path string) (bool, error) {
	record, err := vmEngineInstall(directory)
	if err != nil || record == nil {
		return false, err
	}
	digest, err := tartExecutableDigest(path)
	return err == nil && record.ArtifactDigest == digest, err
}

func tartExecutableDigest(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}
