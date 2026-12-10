package main

import (
	"context"
	"errors"
	"path/filepath"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"golang.org/x/sys/unix"
)

type dockerDiskReceipt struct {
	Type         string `json:"type"`
	Root         string `json:"root"`
	AvailableMiB uint64 `json:"availableMiB"`
	ObservedAtMS int64  `json:"observedAtMs"`
}

func sendDockerDiskFacts(parent context.Context, client devicechannel.Client, command dockerChannelCommand) {
	if !relayID.MatchString(command.ID) || command.EngineID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(parent, 8*time.Second)
	defer cancel()
	facts, err := dockerDiskFacts(ctx, command.EngineID)
	if err != nil {
		_ = client.SendReceipt(ctx, dockerStreamPath(command.ID), struct {
			Type string `json:"type"`
		}{"failed"})
		return
	}
	_ = client.SendReceipt(ctx, dockerStreamPath(command.ID), facts)
}

func dockerDiskFacts(ctx context.Context, engineID string) (dockerDiskReceipt, error) {
	var receipt dockerDiskReceipt
	address, info := findCurrentDocker(ctx, engineID)
	if address == "" || !filepath.IsAbs(info.DockerRootDir) {
		return receipt, errors.New("Docker image-store identity is unavailable")
	}
	root, err := filepath.EvalSymlinks(info.DockerRootDir)
	if err != nil || root != info.DockerRootDir {
		return receipt, errors.New("Docker image-store root is not stable")
	}
	var capacity unix.Statfs_t
	if err := unix.Statfs(root, &capacity); err != nil {
		return receipt, err
	}
	if capacity.Type == unix.OVERLAYFS_SUPER_MAGIC || capacity.Type == unix.TMPFS_MAGIC {
		return receipt, errors.New("Docker image-store is not a durable filesystem")
	}
	return dockerDiskReceipt{
		Type: "ready", Root: root, ObservedAtMS: time.Now().UnixMilli(),
		AvailableMiB: capacity.Bavail * uint64(capacity.Bsize) / (1024 * 1024),
	}, nil
}
