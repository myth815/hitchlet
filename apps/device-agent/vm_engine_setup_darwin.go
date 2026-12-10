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
)

const platformVMEngine = "tart"

func preparePlatformVMEngine(ctx context.Context, directory string, request vmEngineSetup) (vmEngineSetupReceipt, error) {
	if runtime.GOARCH != "arm64" {
		return vmEngineSetupReceipt{Phase: "failed", Issue: "unsupported_platform"}, nil
	}
	managed := filepath.Join(directory, "engines", "tart")
	if _, err := os.Stat(managed); err == nil {
		owned, err := verifiedTartInstall(directory, managed)
		if err != nil || !owned {
			return vmEngineSetupReceipt{}, errors.New("managed Tart path has no ownership record")
		}
		if _, err := deviceCommandOutput(ctx, managed, "--version"); err != nil {
			return vmEngineSetupReceipt{}, err
		}
		return vmEngineSetupReceipt{Phase: "ready", Ownership: "managed"}, nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return vmEngineSetupReceipt{}, err
	}
	for _, executable := range []string{"/opt/homebrew/bin/tart", "/usr/local/bin/tart"} {
		if _, err := deviceCommandOutput(ctx, executable, "--version"); err == nil {
			return vmEngineSetupReceipt{Phase: "ready", Ownership: "attached"}, nil
		}
	}
	var asset *vmEngineAsset
	if request.Assets != nil {
		asset = request.Assets.Tart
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
	if err := writeInstalledFile(managed, 0700, func(destination io.Writer) error {
		_, err := io.Copy(destination, source)
		return err
	}); err != nil {
		return vmEngineSetupReceipt{}, err
	}
	if _, err := deviceCommandOutput(ctx, managed, "--version"); err != nil {
		_ = removeDeviceFile(managed)
		return vmEngineSetupReceipt{}, err
	}
	return vmEngineSetupReceipt{Phase: "ready", Ownership: "managed"}, nil
}

func retirePlatformVMEngine(ctx context.Context, directory, configFile string) (string, error) {
	executable := filepath.Join(directory, "engines", "tart")
	if _, err := os.Stat(executable); errors.Is(err, os.ErrNotExist) {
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
	if err := removeDeviceFile(executable); err != nil {
		return "", err
	}
	return "removed", nil
}

func verifiedTartInstall(directory, path string) (bool, error) {
	record, err := vmEngineInstall(directory)
	if err != nil || record == nil {
		return false, err
	}
	file, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return false, err
	}
	return record.ArtifactDigest == hex.EncodeToString(digest.Sum(nil)), nil
}
