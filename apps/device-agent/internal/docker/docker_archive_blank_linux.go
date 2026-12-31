package docker

import (
	"archive/tar"
	"context"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
	"golang.org/x/sys/unix"
)

const blankWorkspaceTar = "lower.tar"

func (backing dockerArchiveBacking) openBlankSeed(root int, slotID string, seed nativearchive.Replica, witness *dockerBlankSeedWitness) (*os.File, workspaceFileSeal, error) {
	if witness == nil || !canReadOverlayMetadata() {
		return nil, workspaceFileSeal{}, nativearchive.ErrSourcePending
	}
	if witness.OwnerID != seed.OwnerID || witness.VersionID != seed.VersionID ||
		witness.ReplicaID != seed.ReplicaID || witness.SlotID != slotID {
		return nil, workspaceFileSeal{}, nativearchive.ErrUnverifiedReplica
	}
	path := witness.RelativeDir
	if !filepath.IsLocal(path) || filepath.Clean(path) != path || path == "." {
		return nil, workspaceFileSeal{}, nativearchive.ErrUnverifiedReplica
	}
	if _, err := backing.checkMount(root, filepath.Join(backing.SourceRef, path)); err != nil {
		return nil, workspaceFileSeal{}, err
	}
	parent := root
	for component := range strings.SplitSeq(path, "/") {
		fd, err := openWorkspaceChild(parent, component, unix.O_DIRECTORY)
		if err != nil {
			return nil, workspaceFileSeal{}, err
		}
		defer unix.Close(fd)
		var info unix.Stat_t
		if err := unix.Fstat(fd, &info); err != nil || info.Uid != 0 || info.Mode&0o022 != 0 {
			return nil, workspaceFileSeal{}, nativearchive.ErrUnverifiedReplica
		}
		parent = fd
	}
	fd, err := openWorkspaceChild(parent, ".", unix.O_DIRECTORY)
	if err != nil {
		return nil, workspaceFileSeal{}, err
	}
	seedDir := os.NewFile(uintptr(fd), "registered blank Workspace lower")
	var initial, final unix.Stat_t
	if unix.Fstat(fd, &initial) != nil {
		_ = seedDir.Close()
		return nil, workspaceFileSeal{}, nativearchive.ErrUnverifiedReplica
	}
	entries, readErr := seedDir.ReadDir(1)
	attributes, attrErr := unix.Flistxattr(fd, nil)
	if len(entries) != 0 || attributes > 0 {
		_ = seedDir.Close()
		return nil, workspaceFileSeal{}, nativearchive.ErrUnverifiedReplica
	}
	if readErr != io.EOF || attrErr != nil || unix.Fstat(fd, &final) != nil {
		_ = seedDir.Close()
		return nil, workspaceFileSeal{}, nativearchive.ErrSourcePending
	}
	if fileSeal(initial) != fileSeal(final) {
		_ = seedDir.Close()
		return nil, workspaceFileSeal{}, nativearchive.ErrReplicaChanged
	}
	return seedDir, fileSeal(final), nil
}

func exportDockerBlankWorkspace(ctx context.Context, directory string, request nativearchive.Request, workspace *dockerWorkspaceReadback, runtimes []localNetworkRuntime) (*nativearchive.Package, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	var lower unix.Stat_t
	if unix.Fstat(int(workspace.blank.Fd()), &lower) != nil || fileSeal(lower) != workspace.seal.blank {
		return nil, nativearchive.ErrReplicaChanged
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
	file, err := root.OpenFile(blankWorkspaceTar, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	stream := tar.NewWriter(file)
	headerErr := stream.WriteHeader(&tar.Header{
		Name: "./", Typeflag: tar.TypeDir, Mode: int64(lower.Mode & 0o7777),
		Uid: int(lower.Uid), Gid: int(lower.Gid), ModTime: time.Unix(0, 0), Format: tar.FormatUSTAR,
	})
	tarErr := stream.Close()
	info, statErr := file.Stat()
	closeErr := file.Close()
	if headerErr != nil || tarErr != nil || statErr != nil || closeErr != nil {
		return nil, nativearchive.ErrSourcePending
	}
	size := info.Size()
	pack, err := nativearchive.Prepare(ctx, request, []nativearchive.Readback{{
		Replica: request.Replica, Root: root, Verified: true, Format: nativearchive.Filesystem,
		Members: []nativearchive.Member{{Name: blankWorkspaceTar, RelativePath: blankWorkspaceTar, FileSizeBytes: size, SizeBytes: size}},
	}})
	if err != nil {
		return nil, err
	}
	confirmed, err := openDockerArchiveWorkspace(runtimes, request)
	if err != nil {
		_ = pack.Close()
		return nil, err
	}
	confirmed.close()
	if confirmed.seal != workspace.seal {
		_ = pack.Close()
		return nil, nativearchive.ErrReplicaChanged
	}
	return pack, nil
}
