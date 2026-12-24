package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

var (
	toolPackName   = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,79}$`)
	toolPackDigest = regexp.MustCompile(`^sha256:([0-9a-f]{64})$`)
)

func toolInstallPath(name, digest string) (string, error) {
	match := toolPackDigest.FindStringSubmatch(digest)
	if !toolPackName.MatchString(name) || len(match) != 2 {
		return "", errors.New("provide the tool-pack name and a sha256 digest")
	}
	return filepath.Join(service.StateDirectory(), "tools", "pack-"+name, match[1]), nil
}

func installDeviceTool(out io.Writer, arguments []string) error {
	if len(arguments) != 3 {
		return errors.New("usage: hitchlet tool install <name> <sha256:digest> <image-or-url>")
	}
	if err := service.CheckInstallPrivilege(); err != nil {
		return err
	}
	if _, err := service.ReadConfig(service.StateDirectory()); err != nil {
		return fmt.Errorf("read device registration: %w", err)
	}
	path, err := toolInstallPath(arguments[0], arguments[1])
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	defer cancel()
	if err := extractDeviceTool(ctx, path, arguments[1], arguments[2]); err != nil {
		return err
	}
	_, err = fmt.Fprintln(out, path)
	return err
}

func removeDeviceTool(arguments []string) error {
	if len(arguments) != 2 {
		return errors.New("usage: hitchlet tool remove-installed <name> <sha256:digest>")
	}
	if err := service.CheckInstallPrivilege(); err != nil {
		return err
	}
	path, err := toolInstallPath(arguments[0], arguments[1])
	if err != nil {
		return err
	}
	return os.RemoveAll(path)
}

func extractDeviceTool(ctx context.Context, path, digest, source string) error {
	if installed, err := alreadyInstalled(path); err != nil || installed {
		return err
	}
	parent := filepath.Dir(path)
	if err := os.MkdirAll(parent, 0755); err != nil {
		return err
	}
	stage, err := os.MkdirTemp(parent, ".extract-*")
	if err != nil {
		return err
	}
	detached := true
	defer func() {
		if detached {
			_ = os.RemoveAll(stage)
		}
	}()
	image := filepath.Join(stage, "disk"+deviceToolImageSuffix)
	if err := downloadDeviceImage(ctx, source, image, digest); err != nil {
		return err
	}
	mountpoint := filepath.Join(stage, "volume")
	if err := os.Mkdir(mountpoint, 0700); err != nil {
		return err
	}
	volume, unmount, err := mountDeviceTool(ctx, image, mountpoint)
	if unmount == nil {
		return err
	}
	contents := filepath.Join(stage, "contents")
	if err == nil {
		err = copyDeviceTool(ctx, volume, contents)
	}
	unmountContext, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	unmountErr := unmount(unmountContext)
	detached = unmountErr == nil
	if failure := errors.Join(err, unmountErr); failure != nil {
		return failure
	}
	if err := os.Rename(contents, path); err != nil {
		// Another install of the same immutable release may have finished first.
		if installed, _ := alreadyInstalled(path); installed {
			return nil
		}
		return err
	}
	return nil
}

func alreadyInstalled(path string) (bool, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.IsDir() {
		return false, fmt.Errorf("tool location %q is already occupied", path)
	}
	return true, nil
}

func downloadDeviceImage(ctx context.Context, source, path, digest string) error {
	reader, err := openDeviceImage(ctx, source)
	if err != nil {
		return err
	}
	defer reader.Close()
	return service.WriteInstalledFile(path, 0600, func(file io.Writer) error {
		checksum := sha256.New()
		if _, err := io.Copy(io.MultiWriter(file, checksum), reader); err != nil {
			return err
		}
		if "sha256:"+hex.EncodeToString(checksum.Sum(nil)) != digest {
			return errors.New("tool image does not match the published digest")
		}
		return nil
	})
}

func openDeviceImage(ctx context.Context, source string) (io.ReadCloser, error) {
	if !strings.HasPrefix(source, "http://") && !strings.HasPrefix(source, "https://") {
		info, err := os.Stat(source)
		if err != nil {
			return nil, err
		}
		if !info.Mode().IsRegular() {
			return nil, errors.New("tool image source must be a regular file")
		}
		return os.Open(source)
	}
	address, err := url.Parse(source)
	if err != nil || address.Hostname() == "" {
		return nil, errors.New("invalid tool image URL")
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, address.String(), nil)
	if err != nil {
		return nil, err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		return nil, fmt.Errorf("download tool image: HTTP %d", response.StatusCode)
	}
	return response.Body, nil
}

func copyDeviceTool(ctx context.Context, source, destination string) error {
	return filepath.WalkDir(source, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		relative, err := filepath.Rel(source, path)
		if err != nil {
			return err
		}
		target := filepath.Join(destination, relative)
		switch {
		case entry.IsDir():
			return os.Mkdir(target, 0755)
		case entry.Type()&os.ModeSymlink != 0:
			link, err := os.Readlink(path)
			if err != nil {
				return err
			}
			if filepath.IsAbs(link) || !filepath.IsLocal(filepath.Join(filepath.Dir(relative), link)) {
				return errors.New("tool image contains a link outside its installation")
			}
			return os.Symlink(link, target)
		case entry.Type().IsRegular():
			info, err := entry.Info()
			if err != nil {
				return err
			}
			file, err := os.Open(path)
			if err != nil {
				return err
			}
			defer file.Close()
			return service.WriteInstalledFile(target, info.Mode().Perm()&0755, func(output io.Writer) error {
				_, err := io.Copy(output, file)
				return err
			})
		default:
			return fmt.Errorf("tool image contains unsupported file %q", relative)
		}
	})
}
