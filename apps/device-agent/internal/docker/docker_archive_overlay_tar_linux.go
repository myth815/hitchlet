package docker

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
	"golang.org/x/sys/unix"
)

const (
	dockerOverlayTar       = "upper.tar"
	overlayAttributePrefix = "trusted.overlay."
)

// A cold mount builds its own inode identity. These cache/identity attributes
// are meaningful only for the original upper and its source filesystem.
var overlayLocalIdentity = []string{"uuid", "impure", "origin"}

func exportDockerWorkspace(ctx context.Context, directory string, request nativearchive.Request, workspace *dockerWorkspaceReadback, runtimes []localNetworkRuntime) (*nativearchive.Package, error) {
	if !canReadOverlayMetadata() {
		return nil, nativearchive.ErrSourceUnsupported
	}
	if err := checkPortableOverlay(ctx, workspace.upper, workspace.seal.upper.device); err != nil {
		return nil, err
	}
	stage, err := os.MkdirTemp(directory, ".archive-export-")
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	defer os.RemoveAll(stage)
	root, err := os.OpenRoot(stage)
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	defer root.Close()
	file, err := root.OpenFile(dockerOverlayTar, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	digest := sha256.New()
	tarErr := writeOverlayTar(ctx, workspace.upper, io.MultiWriter(file, digest))
	closeErr := file.Close()
	if tarErr != nil {
		return nil, tarErr
	}
	info, err := root.Stat(dockerOverlayTar)
	if closeErr != nil || err != nil || info.Size() == 0 {
		return nil, nativearchive.ErrSourcePending
	}
	size := info.Size()
	selection := request.DockerWorkspace
	pack, err := nativearchive.Prepare(ctx, request, []nativearchive.Readback{{
		Replica: request.Replica, Verified: true, Format: nativearchive.DockerOverlay, Root: root,
		ParentVersionIDs: []string{selection.ParentVersionID}, Members: []nativearchive.Member{{
			Name: dockerOverlayTar, RelativePath: dockerOverlayTar, FileSizeBytes: size, SizeBytes: size,
			Digest: fmt.Sprintf("sha256:%x", digest.Sum(nil)),
		}},
	}})
	if err != nil {
		return nil, err
	}
	confirmed, err := openDockerArchiveWorkspace(runtimes, request)
	if err != nil {
		_ = pack.Close()
		return nil, err
	}
	_ = confirmed.upper.Close()
	if confirmed.seal != workspace.seal {
		_ = pack.Close()
		return nil, nativearchive.ErrReplicaChanged
	}
	return pack, nil
}

func canReadOverlayMetadata() bool {
	var caps [2]unix.CapUserData
	header := unix.CapUserHeader{Version: unix.LINUX_CAPABILITY_VERSION_3}
	return unix.Capget(&header, &caps[0]) == nil && caps[0].Effective&(1<<unix.CAP_SYS_ADMIN) != 0
}

func checkPortableOverlay(ctx context.Context, upper *os.File, device uint64) error {
	anchor := fmt.Sprintf("/proc/self/fd/%d", upper.Fd())
	root, err := os.OpenRoot(anchor)
	if err != nil {
		return nativearchive.ErrUnverifiedReplica
	}
	defer root.Close()
	return fs.WalkDir(root.FS(), ".", func(path string, _ fs.DirEntry, fault error) error {
		if fault != nil {
			return nativearchive.ErrReplicaChanged
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		// Keep the final component un-followed, including when inspecting a
		// symbolic link. The root descriptor anchors all lookups to the replica.
		filename := anchor + "/" + filepath.FromSlash(path)
		var info unix.Stat_t
		if err := unix.Lstat(filename, &info); err != nil || uint64(info.Dev) != device {
			return nativearchive.ErrReplicaChanged
		}
		switch info.Mode & unix.S_IFMT {
		case unix.S_IFDIR, unix.S_IFREG, unix.S_IFLNK, unix.S_IFIFO:
		case unix.S_IFCHR:
			if info.Rdev != 0 {
				return nativearchive.ErrSourceUnsupported
			}
		default:
			return nativearchive.ErrSourceUnsupported
		}
		return checkOverlayXattrs(filename)
	})
}

func checkOverlayXattrs(filename string) error {
	size, err := unix.Llistxattr(filename, nil)
	if err != nil {
		return nativearchive.ErrSourceUnsupported
	}
	if size == 0 {
		return nil
	}
	names := make([]byte, size)
	read, err := unix.Llistxattr(filename, names)
	if err != nil || read != size {
		return nativearchive.ErrReplicaChanged
	}
	for name := range strings.SplitSeq(string(names), "\x00") {
		if strings.HasPrefix(name, "user.overlay.") {
			// The system Docker Runtime cold-mounts trusted OverlayFS metadata.
			return nativearchive.ErrSourceUnsupported
		}
		kind, overlay := strings.CutPrefix(name, overlayAttributePrefix)
		if overlay && kind != "opaque" && kind != "whiteout" && !slices.Contains(overlayLocalIdentity, kind) {
			// Redirect and metadata-only copy-up can depend on data outside
			// this upper layer.
			return nativearchive.ErrSourceUnsupported
		}
	}
	return nil
}

func writeOverlayTar(ctx context.Context, upper *os.File, output io.Writer) error {
	const hostTar = "/usr/bin/tar"
	cleanEnv := []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "TZ=UTC"}
	probe := exec.CommandContext(ctx, hostTar, "--version")
	probe.Env = cleanEnv
	version, err := probe.Output()
	if err != nil || !strings.HasPrefix(string(version), "tar (GNU tar)") {
		return nativearchive.ErrSourceUnsupported
	}
	args := []string{
		"--create", "--file=-", "--format=pax", "--sort=name", "--sparse", "--sparse-version=1.0",
		"--xattrs", "--xattrs-include=*", "--acls", "--selinux", "--numeric-owner", "--check-links",
		"--one-file-system", "--atime-preserve=system", "--pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime",
	}
	for _, name := range overlayLocalIdentity {
		args = append(args, "--xattrs-exclude="+overlayAttributePrefix+name)
	}
	args = append(args, "--directory=/proc/self/fd/3", "--", ".")
	command := exec.CommandContext(ctx, hostTar, args...)
	command.ExtraFiles = []*os.File{upper}
	command.Env = cleanEnv
	var diagnostic overlayTarDiagnostic
	command.Stdout, command.Stderr = output, &diagnostic
	if err := command.Run(); err != nil || diagnostic.present {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if errors.Is(err, unix.ENOSPC) {
			return nativearchive.ErrSourcePending
		}
		return nativearchive.ErrReplicaChanged
	}
	return nil
}

type overlayTarDiagnostic struct{ present bool }

func (diagnostic *overlayTarDiagnostic) Write(p []byte) (int, error) {
	diagnostic.present = diagnostic.present || len(p) != 0
	return len(p), nil
}
