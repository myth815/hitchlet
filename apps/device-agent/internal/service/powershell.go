package service

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// Both directions use the Microsoft release shipped with the device artifacts.
var powerShellSHA256 = map[string]string{
	"amd64": "6be9b24d7675e053209e4c7a388f01524d95c8eb083523b45ee40523d91a463a",
	"arm64": "ae726960c8259f5423cae95a2043c45550320077f4f24df5d75affc5f4d1e268",
}

func managedPowerShell(directory string) string {
	return filepath.Join(directory, "tools", "powershell-7.6.11", "pwsh.exe")
}

func findPowerShell(directory string) string {
	programFiles := os.Getenv("ProgramFiles")
	if programFiles == "" {
		programFiles = "C:\\Program Files"
	}
	for _, path := range []string{
		os.Getenv("HITCHLET_PWSH_PATH"),
		filepath.Join(programFiles, "PowerShell", "7", "pwsh.exe"),
		managedPowerShell(directory),
	} {
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		major, err := CommandOutput(ctx, path, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major")
		cancel()
		if err == nil && major == "7" {
			return path
		}
	}
	return ""
}

func savePowerShell(directory, path string) error {
	return WriteInstalledFile(filepath.Join(directory, "tools", "powershell.path"), 0600, func(dst io.Writer) error {
		_, err := io.WriteString(dst, path)
		return err
	})
}

func selectedPowerShell(directory string) (string, error) {
	data, err := os.ReadFile(filepath.Join(directory, "tools", "powershell.path"))
	if err != nil {
		return "", err
	}
	path := string(data)
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return "", errors.New("invalid device PowerShell path")
	}
	return path, nil
}

func preparePowerShell(directory, origin string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	var source io.ReadCloser
	if origin == "" {
		executable, err := os.Executable()
		if err != nil {
			return err
		}
		source, err = os.Open(executable + ".pwsh.zip")
		if err != nil {
			return err
		}
	} else {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, origin+"/join/device/windows/"+runtime.GOARCH+"?runtime=pwsh", nil)
		if err != nil {
			return err
		}
		response, err := http.DefaultClient.Do(request)
		if err != nil {
			return err
		}
		source = response.Body
		if response.StatusCode != http.StatusOK {
			source.Close()
			return fmt.Errorf("PowerShell download: HTTP %d", response.StatusCode)
		}
	}
	defer source.Close()
	return installPowerShell(ctx, directory, source, powerShellSHA256[runtime.GOARCH])
}

func installPowerShell(ctx context.Context, directory string, source io.Reader, digest string) error {
	target := filepath.Dir(managedPowerShell(directory))
	parent := filepath.Dir(target)
	if err := os.MkdirAll(parent, 0700); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(parent, ".pwsh-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	archive := filepath.Join(stage, "runtime.zip")
	hash := sha256.New()
	if err := WriteInstalledFile(archive, 0600, func(file io.Writer) error {
		_, err := io.Copy(io.MultiWriter(file, hash), io.LimitReader(source, 200<<20))
		return err
	}); err != nil {
		return err
	}
	if fmt.Sprintf("%x", hash.Sum(nil)) != digest {
		return errors.New("PowerShell archive digest mismatch")
	}
	files, err := zip.OpenReader(archive)
	if err != nil {
		return err
	}
	defer files.Close()
	contents := filepath.Join(stage, "contents")
	for _, entry := range files.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		if entry.FileInfo().IsDir() {
			continue
		}
		if !filepath.IsLocal(entry.Name) || !entry.Mode().IsRegular() {
			return errors.New("invalid PowerShell archive entry")
		}
		path := filepath.Join(contents, entry.Name)
		if err := WriteInstalledFile(path, 0700, func(dst io.Writer) error {
			data, err := entry.Open()
			if err != nil {
				return err
			}
			defer data.Close()
			_, err = io.Copy(dst, data)
			return err
		}); err != nil {
			return err
		}
	}
	version, err := CommandOutput(ctx, filepath.Join(contents, "pwsh.exe"), "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()")
	if err != nil {
		return err
	}
	if version != "7.6.11" {
		return errors.New("unexpected PowerShell release")
	}
	// Only replace the device-owned cache, after the new executable has run.
	// The existing installation and administrator-selected paths are read-only.
	previous := filepath.Join(stage, "previous")
	err = os.Rename(target, previous)
	if errors.Is(err, os.ErrNotExist) {
		return os.Rename(contents, target)
	}
	if err != nil {
		return err
	}
	if err := os.Rename(contents, target); err != nil {
		return errors.Join(err, os.Rename(previous, target))
	}
	return nil
}
