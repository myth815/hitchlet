package main

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/service"
)

const vmAssetLimit = 512 * 1024 * 1024

var vmAssetDigest = regexp.MustCompile(`^[a-f0-9]{64}$`)

type vmEngineAsset struct {
	Digest string `json:"digest"`
	Bytes  int64  `json:"bytes"`
	Format string `json:"format,omitempty"`
}

type vmEngineAssets struct {
	Runtime vmEngineAsset  `json:"runtime"`
	Tart    *vmEngineAsset `json:"tart,omitempty"`
}

type openVMAsset func(context.Context, string) (io.ReadCloser, error)

func stageVMEngineAssets(ctx context.Context, open openVMAsset, directory string, request vmEngineSetup) error {
	if request.Provider != "tart" && request.Provider != "hyperv" {
		return errors.New("invalid VM engine platform")
	}
	if _, err := os.Stat(filepath.Join(directory, "vm-runtime.json")); err == nil {
		return nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	staging := vmEngineReleaseDirectory(directory)
	if err := os.MkdirAll(staging, 0700); err != nil {
		return err
	}
	if !vmAssetDigest.MatchString(request.Assets.Runtime.Digest) {
		return errors.New("invalid VM Runtime release digest")
	}
	bundle := filepath.Join(staging, "runtime-"+request.Assets.Runtime.Digest)
	if localVMRuntimeBundle(directory, request.Provider, &request.Assets.Runtime) == bundle &&
		!validVMRuntimeBundle(bundle, request.Provider) {
		// This path is the exact content-addressed cache owned by the device.
		if err := os.RemoveAll(bundle); err != nil {
			return err
		}
		if err := stageVMRuntimeBundle(ctx, open, staging, bundle, request); err != nil {
			return err
		}
	}
	if request.Provider == "tart" && request.Assets.Tart != nil && locateTartForRuntime(ctx, directory) == "" {
		if !vmAssetDigest.MatchString(request.Assets.Tart.Digest) {
			return errors.New("invalid Tart release digest")
		}
		target := filepath.Join(staging, "tart-"+request.Assets.Tart.Digest)
		if localTartAsset(directory, request.Assets.Tart) == target && !isVMAssetFile(target) {
			if err := os.RemoveAll(target); err != nil {
				return err
			}
			return downloadVMEngineAsset(ctx, open, request.Provider, "tart", *request.Assets.Tart, target, 0700)
		}
	}
	return nil
}

func vmEngineReleaseDirectory(directory string) string {
	return filepath.Join(directory, "engine-assets", "controller-releases")
}

func localVMRuntimeBundle(directory, provider string, asset *vmEngineAsset) string {
	manual := filepath.Join(directory, "engine-assets", "vm-runtime")
	if asset == nil || !vmAssetDigest.MatchString(asset.Digest) || validVMRuntimeBundle(manual, provider) {
		return manual
	}
	return filepath.Join(vmEngineReleaseDirectory(directory), "runtime-"+asset.Digest)
}

func localTartAsset(directory string, asset *vmEngineAsset) string {
	manual := filepath.Join(directory, "engine-assets", "tart")
	if asset == nil || !vmAssetDigest.MatchString(asset.Digest) || (asset.Format != "bundle" && isVMAssetFile(manual)) {
		return manual
	}
	return filepath.Join(vmEngineReleaseDirectory(directory), "tart-"+asset.Digest)
}

func isVMAssetFile(filename string) bool {
	info, err := os.Stat(filename)
	return err == nil && info.Mode().IsRegular()
}

func vmRuntimeBundleFiles(provider string) (node, entrypoint string) {
	node = "node"
	if provider == "hyperv" {
		node += ".exe"
	}
	return node, filepath.Join("dist", provider+"-main.js")
}

func validVMRuntimeBundle(directory, provider string) bool {
	node, entrypoint := vmRuntimeBundleFiles(provider)
	return isVMAssetFile(filepath.Join(directory, node)) &&
		isVMAssetFile(filepath.Join(directory, entrypoint)) &&
		isVMAssetFile(filepath.Join(directory, "package.json"))
}

func stageVMRuntimeBundle(ctx context.Context, open openVMAsset, staging, bundle string, request vmEngineSetup) error {
	stage, err := os.MkdirTemp(staging, ".runtime-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(stage)
	archive := filepath.Join(stage, "runtime.tar.gz")
	if err := downloadVMEngineAsset(ctx, open, request.Provider, "runtime", request.Assets.Runtime, archive, 0600); err != nil {
		return err
	}
	target := filepath.Join(stage, "contents")
	if err := unpackVMRuntime(archive, target, request.Provider); err != nil {
		return err
	}
	return os.Rename(target, bundle)
}

func downloadVMEngineAsset(ctx context.Context, open openVMAsset, provider, kind string, asset vmEngineAsset, target string, mode os.FileMode) error {
	if !vmAssetDigest.MatchString(asset.Digest) || asset.Bytes < 1 || asset.Bytes > vmAssetLimit {
		return errors.New("invalid VM engine artifact")
	}
	return downloadEngineArtifact(ctx, open, "/join/vm-engine-assets/"+provider+"/"+asset.Digest+"/"+kind, asset, target, mode)
}

func downloadEngineArtifact(ctx context.Context, open openVMAsset, route string, asset vmEngineAsset, target string, mode os.FileMode) error {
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

func unpackVMRuntime(archive, destination, provider string) error {
	if err := unpackVMEngineArchive(archive, destination); err != nil {
		return err
	}
	if !validVMRuntimeBundle(destination, provider) {
		return errors.New("VM Runtime archive is missing a required file")
	}
	return nil
}

func unpackVMEngineArchive(archive, destination string) error {
	file, err := os.Open(archive)
	if err != nil {
		return err
	}
	defer file.Close()
	compressed, err := gzip.NewReader(file)
	if err != nil {
		return err
	}
	defer compressed.Close()
	files := tar.NewReader(compressed)
	var expanded int64
	var entries int
	for {
		entry, err := files.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		name := path.Clean(strings.TrimPrefix(entry.Name, "./"))
		if name == "." && entry.Typeflag == tar.TypeDir {
			continue
		}
		entries++
		for _, part := range strings.Split(name, "/") {
			if strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
				return errors.New("VM Runtime archive contains an ambiguous path")
			}
		}
		if entries > 50_000 || !filepath.IsLocal(filepath.FromSlash(name)) ||
			strings.ContainsRune(entry.Name, 92) || strings.ContainsRune(entry.Name, ':') ||
			strings.IndexByte(entry.Name, 0) >= 0 || strings.HasPrefix(name, "/") ||
			name == ".." || strings.HasPrefix(name, "../") {
			return errors.New("invalid path in VM Runtime archive")
		}
		target := filepath.Join(destination, filepath.FromSlash(name))
		switch entry.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0700); err != nil {
				return err
			}
		case tar.TypeReg:
			expanded += entry.Size
			if entry.Size < 0 || expanded > 2*vmAssetLimit {
				return errors.New("VM Runtime archive is too large")
			}
			mode := os.FileMode(0600) | os.FileMode(entry.Mode)&0100
			if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
				return err
			}
			output, err := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
			if err != nil {
				return err
			}
			_, copyErr := io.CopyN(output, files, entry.Size)
			closeErr := output.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
		default:
			return errors.New("VM Runtime archive contains a non-regular file")
		}
	}
	return nil
}
