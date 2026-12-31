package docker

import (
	"bufio"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
	"golang.org/x/sys/unix"
)

type dockerArchiveBacking struct {
	SourceRef   string `json:"sourceRef"`
	Protocol    string `json:"protocol"`
	MountPoint  string `json:"mountPoint"`
	MountSource string `json:"mountSource"`
}

type dockerWorkspaceMarker struct {
	Fence           nativearchive.SaveFence `json:"fence"`
	SlotID          string                  `json:"slotId"`
	ParentVersionID string                  `json:"parentVersionId"`
	ReplicaID       string                  `json:"replicaId"`
	StopPointID     string                  `json:"stopPointId"`
	EvidenceID      string                  `json:"evidenceId"`
	BlankSeed       *dockerBlankSeedWitness `json:"blankSeed,omitempty"`
}

// The native capturer stores the verified blank identity alongside the child
// stop marker. The backing-relative directory stays local to the Runtime.
type dockerBlankSeedWitness struct {
	OwnerID     string `json:"ownerId"`
	VersionID   string `json:"versionId"`
	ReplicaID   string `json:"replicaId"`
	SlotID      string `json:"slotId"`
	RelativeDir string `json:"relativeDir"`
}

type workspaceFileSeal struct {
	device, inode uint64
	ctime, mtime  unix.Timespec
}

type workspaceSeal struct {
	mount          uint64
	backing, upper workspaceFileSeal
	marker         workspaceFileSeal
	blank          workspaceFileSeal
}

type dockerWorkspaceReadback struct {
	upper *os.File
	blank *os.File
	seal  workspaceSeal
}

func (readback *dockerWorkspaceReadback) close() {
	_ = readback.upper.Close()
	if readback.blank != nil {
		_ = readback.blank.Close()
	}
}

func openDockerArchiveWorkspace(runtimes []localNetworkRuntime, request nativearchive.Request) (*dockerWorkspaceReadback, error) {
	replica := request.Replica
	var seed *nativearchive.Replica
	var authority nativearchive.StorageReleaseAuthority
	var slotID, parentVersionID, locationDigest string
	if blank := request.DockerBlankWorkspace; blank != nil {
		seed = &request.Replica
		replica, authority = blank.Child, blank.ReleaseAuthority
		slotID, parentVersionID, locationDigest = blank.SlotID, seed.VersionID, blank.LocationDigest
	} else {
		workspace := request.DockerWorkspace
		authority = workspace.ReleaseAuthority
		slotID, parentVersionID, locationDigest = workspace.SlotID, workspace.ParentVersionID, workspace.LocationDigest
	}
	namespace := ".hitchlet-checkout-" + authority.Identity.RuntimeID
	marker := dockerWorkspaceMarker{Fence: authority.SaveFence, SlotID: slotID,
		ParentVersionID: parentVersionID, ReplicaID: replica.ReplicaID,
		StopPointID: replica.StopPointID, EvidenceID: replica.EvidenceID}
	for _, runtime := range runtimes {
		for _, backing := range runtime.StorageRoots {
			location := filepath.Join(backing.SourceRef, namespace, "replicas", replica.ReplicaID, "upper")
			digest := sha256.Sum256([]byte("docker-overlay:" + location))
			if fmt.Sprintf("sha256:%x", digest) == locationDigest {
				return backing.open(namespace, marker, seed)
			}
		}
	}
	return nil, nativearchive.ErrUnverifiedReplica
}

func (backing dockerArchiveBacking) open(namespace string, expected dockerWorkspaceMarker, seed *nativearchive.Replica) (*dockerWorkspaceReadback, error) {
	if backing.Protocol != "local" || backing.MountSource == "" {
		return nil, nativearchive.ErrSourceUnsupported
	}
	if !filepath.IsAbs(backing.SourceRef) || filepath.Clean(backing.SourceRef) != backing.SourceRef ||
		backing.SourceRef == "/" || os.Geteuid() != 0 {
		return nil, nativearchive.ErrUnverifiedReplica
	}
	for path := backing.SourceRef; path != "/"; path = filepath.Dir(path) {
		var info unix.Stat_t
		if err := unix.Lstat(path, &info); err != nil || info.Mode&unix.S_IFMT != unix.S_IFDIR || info.Mode&0o022 != 0 || info.Uid != 0 {
			return nil, nativearchive.ErrUnverifiedReplica
		}
	}
	root, err := unix.Openat2(unix.AT_FDCWD, backing.SourceRef, &unix.OpenHow{
		Flags: unix.O_DIRECTORY | unix.O_RDONLY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_NO_SYMLINKS,
	})
	if err != nil {
		return nil, workspaceOpenError(err)
	}
	defer unix.Close(root)
	var rootInfo unix.Stat_t
	if err := unix.Fstat(root, &rootInfo); err != nil || rootInfo.Uid != 0 || rootInfo.Mode&0o022 != 0 {
		return nil, nativearchive.ErrUnverifiedReplica
	}
	upperPath := filepath.Join(backing.SourceRef, namespace, "replicas", expected.ReplicaID, "upper")
	mount, err := backing.checkMount(root, upperPath)
	if err != nil {
		return nil, err
	}
	parent := root
	for _, component := range []string{namespace, "replicas", expected.ReplicaID} {
		directory, err := openWorkspaceChild(parent, component, unix.O_DIRECTORY)
		if err != nil {
			return nil, err
		}
		defer unix.Close(directory)
		var info unix.Stat_t
		if err := unix.Fstat(directory, &info); err != nil || info.Uid != 0 || info.Mode&0o077 != 0 {
			return nil, nativearchive.ErrUnverifiedReplica
		}
		parent = directory
	}
	marker, witness, err := verifyWorkspaceMarker(parent, expected)
	if err != nil {
		return nil, err
	}
	upper, err := openWorkspaceChild(parent, "upper", unix.O_DIRECTORY)
	if err != nil {
		return nil, err
	}
	var upperInfo unix.Stat_t
	if err := unix.Fstat(upper, &upperInfo); err != nil {
		_ = unix.Close(upper)
		return nil, nativearchive.ErrUnverifiedReplica
	}
	readback := &dockerWorkspaceReadback{upper: os.NewFile(uintptr(upper), "sealed workspace upper"), seal: workspaceSeal{
		mount: mount, backing: fileSeal(rootInfo), upper: fileSeal(upperInfo), marker: marker,
	}}
	if seed != nil {
		readback.blank, readback.seal.blank, err = backing.openBlankSeed(root, expected.SlotID, *seed, witness)
		if err != nil {
			readback.close()
			return nil, err
		}
	}
	return readback, nil
}

func openWorkspaceChild(parent int, name string, mode uint64) (int, error) {
	fd, err := unix.Openat2(parent, name, &unix.OpenHow{
		Flags:   mode | unix.O_RDONLY | unix.O_CLOEXEC | unix.O_NOATIME | unix.O_NONBLOCK,
		Resolve: unix.RESOLVE_BENEATH | unix.RESOLVE_NO_SYMLINKS | unix.RESOLVE_NO_XDEV,
	})
	if err != nil {
		return -1, workspaceOpenError(err)
	}
	return fd, nil
}

func workspaceOpenError(err error) error {
	if errors.Is(err, unix.ENOENT) {
		return nativearchive.ErrSourcePending
	}
	if errors.Is(err, unix.ENOSYS) {
		return nativearchive.ErrSourceUnsupported
	}
	return nativearchive.ErrUnverifiedReplica
}

func verifyWorkspaceMarker(parent int, expected dockerWorkspaceMarker) (workspaceFileSeal, *dockerBlankSeedWitness, error) {
	fd, err := openWorkspaceChild(parent, "owner.json", 0)
	if err != nil {
		return workspaceFileSeal{}, nil, err
	}
	file := os.NewFile(uintptr(fd), "workspace ownership marker")
	defer file.Close()
	var before, after unix.Stat_t
	if err := unix.Fstat(fd, &before); err != nil || before.Uid != 0 || before.Mode&unix.S_IFMT != unix.S_IFREG ||
		before.Mode&0o077 != 0 || before.Nlink != 1 || before.Size < 1 || before.Size > 4096 {
		return workspaceFileSeal{}, nil, nativearchive.ErrUnverifiedReplica
	}
	decoder := json.NewDecoder(io.LimitReader(file, 4097))
	decoder.DisallowUnknownFields()
	var marker dockerWorkspaceMarker
	if decoder.Decode(&marker) != nil || decoder.Decode(new(any)) != io.EOF ||
		unix.Fstat(fd, &after) != nil || fileSeal(before) != fileSeal(after) {
		return workspaceFileSeal{}, nil, nativearchive.ErrUnverifiedReplica
	}
	witness := marker.BlankSeed
	marker.BlankSeed = nil
	if marker != expected {
		return workspaceFileSeal{}, nil, nativearchive.ErrUnverifiedReplica
	}
	return fileSeal(before), witness, nil
}

func fileSeal(info unix.Stat_t) workspaceFileSeal {
	return workspaceFileSeal{device: uint64(info.Dev), inode: info.Ino, ctime: info.Ctim, mtime: info.Mtim}
}

func (backing dockerArchiveBacking) checkMount(fd int, upper string) (uint64, error) {
	var info unix.Statx_t
	if err := unix.Statx(fd, "", unix.AT_EMPTY_PATH, unix.STATX_MNT_ID, &info); err != nil || info.Mask&unix.STATX_MNT_ID == 0 {
		return 0, nativearchive.ErrSourceUnsupported
	}
	file, err := os.Open("/proc/self/mountinfo")
	if err != nil {
		return 0, nativearchive.ErrUnverifiedReplica
	}
	defer file.Close()
	id := strconv.FormatUint(info.Mnt_id, 10)
	escapes := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	matched := false
	lines := bufio.NewScanner(file)
	lines.Buffer(make([]byte, 4096), 1024*1024)
	for lines.Scan() {
		left, right, ok := strings.Cut(lines.Text(), " - ")
		fields, details := strings.Fields(left), strings.Fields(right)
		if !ok || len(fields) < 5 || len(details) < 2 {
			return 0, nativearchive.ErrUnverifiedReplica
		}
		point := escapes.Replace(fields[4])
		if point == upper || strings.HasPrefix(point, upper+"/") {
			return 0, nativearchive.ErrUnverifiedReplica
		}
		if details[0] == "overlay" && len(details) > 2 {
			for _, option := range strings.Split(details[2], ",") {
				if value, found := strings.CutPrefix(option, "upperdir="); found && escapes.Replace(value) == upper {
					return 0, nativearchive.ErrUnverifiedReplica
				}
			}
		}
		if fields[0] == id && point == backing.MountPoint && escapes.Replace(details[1]) == backing.MountSource {
			matched = true
		}
	}
	if lines.Err() != nil || !matched {
		return 0, nativearchive.ErrUnverifiedReplica
	}
	return info.Mnt_id, nil
}
