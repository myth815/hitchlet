package docker

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
	"golang.org/x/sys/unix"
)

const archiveStageAction = "archive.stage"
const archiveStageCleanupAction = "archive.stage.cleanup"

// RegisterArchiveStage receives an authenticated, operation-bound Registry
// selection; no caller URL, absolute filesystem path, or raw Docker access is
// exported. The enrolled Runtime and approved local backing select all paths.
func RegisterArchiveStage(client devicechannel.Client, commands map[string]devicechannel.CommandHandler, installationID string) {
	if installationID == "" || !client.UsesManagementTLS() {
		return
	}
	for _, action := range []string{archiveStageAction, archiveStageCleanupAction} {
		commands[action] = func(session context.Context, raw json.RawMessage) error {
			var envelope struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(raw, &envelope) != nil || !stageOpaqueID.MatchString(envelope.ID) {
				return errStageInvalid
			}
			go func() {
				_ = client.RespondCancellable(session, envelope.ID, stageRequestLimit, func(ctx context.Context, body []byte) (any, error) {
					cmd, err := parseArchiveStage(body, installationID, action == archiveStageCleanupAction)
					if err != nil {
						return archiveStageResult{archiveStageReceipt: archiveStageReceipt{Status: "rejected"}}, nil
					}
					receipt, err := serveArchiveStage(ctx, cmd, action == archiveStageCleanupAction, func(ctx context.Context, dst io.Writer) error {
						return receiveStageBytes(ctx, cmd.Request.Members[0], dst, func(ctx context.Context, connection io.ReadWriteCloser) error {
							return client.RelayService(ctx, cmd.ServiceID, connection)
						})
					})
					if err != nil {
						status := "pending"
						if errors.Is(err, errStageInvalid) || errors.Is(err, nativearchive.ErrUnverifiedReplica) {
							status = "rejected"
						}
						if errors.Is(err, nativearchive.ErrSourceUnsupported) {
							status = "unsupported"
						}
						receipt = archiveStageReceipt{Status: status}
					}
					return archiveStageResult{archiveStageReceipt: receipt, Request: &cmd.Request}, nil
				})
			}()
			return nil
		}
	}
}

type stageBacking struct {
	root      int
	namespace int
	replicas  int
	pending   int
	lock      int
	backing   dockerArchiveBacking
	rootPath  string
}

func (b *stageBacking) close() {
	for _, fd := range []int{b.lock, b.pending, b.replicas, b.namespace, b.root} {
		if fd >= 0 {
			_ = unix.Close(fd)
		}
	}
}
func fdPath(fd int) string { return fmt.Sprintf("/proc/self/fd/%d", fd) }
func privateStageChild(parent int, name string, create bool) (int, error) {
	if create {
		if err := unix.Mkdirat(parent, name, 0o700); err != nil && !errors.Is(err, unix.EEXIST) {
			return -1, err
		}
	}
	fd, err := openWorkspaceChild(parent, name, unix.O_DIRECTORY)
	if err != nil {
		return -1, err
	}
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Uid != 0 || st.Mode&0o077 != 0 {
		_ = unix.Close(fd)
		return -1, errStageInvalid
	}
	return fd, nil
}
func openStageBacking(ctx context.Context, request archiveStageRequest) (*stageBacking, error) {
	runtimes, err := registeredDockerArchive(ctx, request.EngineID, nativearchive.NativeIdentity{InstallationID: request.InstallationID, RuntimeID: request.RuntimeID})
	if err != nil {
		return nil, err
	}
	var chosen *dockerArchiveBacking
	for _, runtime := range runtimes {
		for _, root := range runtime.StorageRoots {
			if stageSHA(root.SourceRef) != request.BackingPathDigest {
				continue
			}
			if chosen != nil && *chosen != root {
				return nil, errStageInvalid
			}
			copy := root
			chosen = &copy
		}
	}
	if chosen == nil {
		return nil, nativearchive.ErrSourceUnsupported
	}
	if chosen.Protocol != "local" || chosen.MountSource == "" || !filepath.IsAbs(chosen.SourceRef) || filepath.Clean(chosen.SourceRef) != chosen.SourceRef ||
		chosen.SourceRef == "/" || strings.ContainsAny(chosen.SourceRef, ",:\\\x00\r\n") || os.Geteuid() != 0 {
		return nil, errStageInvalid
	}
	for p := chosen.SourceRef; p != "/"; p = filepath.Dir(p) {
		var st unix.Stat_t
		if unix.Lstat(p, &st) != nil || st.Mode&unix.S_IFMT != unix.S_IFDIR || st.Mode&0o022 != 0 || st.Uid != 0 {
			return nil, errStageInvalid
		}
	}
	b := &stageBacking{root: -1, namespace: -1, replicas: -1, pending: -1, lock: -1, backing: *chosen,
		rootPath: filepath.Join(chosen.SourceRef, ".hitchlet-checkout-"+request.RuntimeID)}
	ok := false
	defer func() {
		if !ok {
			b.close()
		}
	}()
	b.root, err = unix.Openat2(unix.AT_FDCWD, chosen.SourceRef, &unix.OpenHow{Flags: unix.O_RDONLY | unix.O_DIRECTORY | unix.O_CLOEXEC, Resolve: unix.RESOLVE_NO_SYMLINKS})
	if err != nil {
		return nil, err
	}
	var rootInfo unix.Stat_t
	if unix.Fstat(b.root, &rootInfo) != nil || rootInfo.Uid != 0 || rootInfo.Mode&0o022 != 0 {
		return nil, errStageInvalid
	}
	if _, err = chosen.checkMount(b.root, b.upper(request)); err != nil {
		return nil, err
	}
	b.namespace, err = privateStageChild(b.root, filepath.Base(b.rootPath), true)
	if err != nil {
		return nil, err
	}
	b.replicas, err = privateStageChild(b.namespace, "replicas", true)
	if err != nil {
		return nil, err
	}
	b.pending, err = privateStageChild(b.namespace, ".archive-staging", true)
	if err != nil {
		return nil, err
	}
	if err = unix.Fsync(b.root); err != nil {
		return nil, err
	}
	if err = unix.Fsync(b.namespace); err != nil {
		return nil, err
	}
	b.lock, err = unix.Openat(b.pending, request.ReplicaID+".lock", unix.O_CREAT|unix.O_RDWR|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, err
	}
	var lockInfo unix.Stat_t
	if unix.Fstat(b.lock, &lockInfo) != nil || lockInfo.Mode&unix.S_IFMT != unix.S_IFREG || lockInfo.Mode&0o077 != 0 || lockInfo.Uid != 0 || lockInfo.Nlink != 1 {
		return nil, errStageInvalid
	}
	if err = unix.Flock(b.lock, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	ok = true
	return b, nil
}
func (b *stageBacking) upper(r archiveStageRequest) string {
	return filepath.Join(b.rootPath, "replicas", r.ReplicaID, "upper")
}
func stageTempName(r archiveStageRequest) string { return r.ReplicaID + "-" + r.OperationID }
func stagePresent(parent int, name string) (bool, error) {
	var st unix.Stat_t
	err := unix.Fstatat(parent, name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return true, nil
}
func writeStageMarker(parent int, name string, data any) error {
	body, err := json.Marshal(data)
	if err != nil {
		return err
	}
	fd, err := unix.Openat(parent, name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_CLOEXEC|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	f := os.NewFile(uintptr(fd), name)
	_, err = f.Write(body)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	return closeErr
}
func readStageMarker[T any](parent int, name string) (T, error) {
	var result T
	fd, err := openWorkspaceChild(parent, name, 0)
	if err != nil {
		return result, err
	}
	file := os.NewFile(uintptr(fd), name)
	defer file.Close()
	var st, after unix.Stat_t
	if unix.Fstat(fd, &st) != nil || st.Uid != 0 || st.Nlink != 1 || st.Mode&0o077 != 0 || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Size <= 0 || st.Size > stageRequestLimit {
		return result, errStageInvalid
	}
	decoder := json.NewDecoder(io.LimitReader(file, stageRequestLimit+1))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&result) != nil || decoder.Decode(new(any)) != io.EOF || unix.Fstat(fd, &after) != nil || fileSeal(st) != fileSeal(after) {
		return result, errStageInvalid
	}
	return result, nil
}
func newStageEvidenceID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	b[6] = b[6]&15 | 64
	b[8] = b[8]&63 | 128
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:]), nil
}

// Readback never fabricates an original stop owner marker. The existing target
// must be the exact staged request and its actual upper inode must match.
func (b *stageBacking) observed(r archiveStageRequest) (*archiveStageMarker, error) {
	present, err := stagePresent(b.replicas, r.ReplicaID)
	if err != nil || !present {
		return nil, err
	}
	fd, err := privateStageChild(b.replicas, r.ReplicaID, false)
	if err != nil {
		return nil, err
	}
	defer unix.Close(fd)
	hasOwner, err := stagePresent(fd, "owner.json")
	if err != nil || hasOwner {
		return nil, errStageInvalid
	}
	marker, err := readStageMarker[archiveStageMarker](fd, "staged.json")
	if err != nil {
		return nil, err
	}
	if !reflect.DeepEqual(marker.Request, r) || marker.Receipt.Status != "staged" || marker.Receipt.LocationRef != "docker-overlay:"+b.upper(r) ||
		marker.Receipt.ChargedBytes == nil || *marker.Receipt.ChargedBytes < 0 || *marker.Receipt.ChargedBytes > stageMaxBytes || !stageUUID.MatchString(marker.Receipt.EvidenceID) {
		return nil, errStageInvalid
	}
	upper, err := openWorkspaceChild(fd, "upper", unix.O_DIRECTORY)
	if err != nil {
		return nil, err
	}
	defer unix.Close(upper)
	var st unix.Stat_t
	if unix.Fstat(upper, &st) != nil || marker.Receipt.NativeIdentity != stageUpperIdentity(uint64(st.Dev), st.Ino) {
		return nil, errStageInvalid
	}
	return &marker, nil
}
func (b *stageBacking) removePartial(r archiveStageRequest) error {
	name := stageTempName(r)
	exists, err := stagePresent(b.pending, name)
	if err != nil || !exists {
		return err
	}
	fd, err := privateStageChild(b.pending, name, false)
	if err != nil {
		return err
	}
	prior, err := readStageMarker[archiveStageRequest](fd, "request.json")
	_ = unix.Close(fd)
	if err != nil || !reflect.DeepEqual(prior, r) {
		return errStageInvalid
	}
	if err := assertStageNotMounted(filepath.Join(b.rootPath, ".archive-staging", name)); err != nil {
		return err
	}
	if err := os.RemoveAll(filepath.Join(fdPath(b.pending), name)); err != nil {
		return err
	}
	return unix.Fsync(b.pending)
}

func serveArchiveStage(ctx context.Context, cmd archiveStageCommand, cleanup bool, download func(context.Context, io.Writer) error) (archiveStageReceipt, error) {
	r := cmd.Request
	b, err := openStageBacking(ctx, r)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	defer b.close()
	if cleanup {
		return b.cleanup(r)
	}
	retired, err := stagePresent(b.pending, "cleanup-"+stageTempName(r)+".json")
	if err != nil || retired {
		return archiveStageReceipt{}, errStageInvalid
	}
	existing, err := b.observed(r)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	if existing != nil {
		return existing.Receipt, nil
	}
	if err := b.removePartial(r); err != nil {
		return archiveStageReceipt{}, err
	}
	name := stageTempName(r)
	if err := unix.Mkdirat(b.pending, name, 0o700); err != nil {
		return archiveStageReceipt{}, err
	}
	fd, err := privateStageChild(b.pending, name, false)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	defer unix.Close(fd)
	if err := writeStageMarker(fd, "request.json", r); err != nil {
		// This private directory was just created under the replica lock and
		// contains only a failed initial marker, no received content.
		_ = os.RemoveAll(filepath.Join(fdPath(b.pending), name))
		_ = unix.Fsync(b.pending)
		return archiveStageReceipt{}, err
	}
	owned := true
	defer func() {
		if owned {
			_ = b.removePartial(r)
		}
	}()
	if err := unix.Fsync(fd); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Fsync(b.pending); err != nil {
		return archiveStageReceipt{}, err
	}
	stagePath := fdPath(fd)
	archive, err := os.OpenFile(filepath.Join(stagePath, "upper.tar"), os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	defer archive.Close()
	if err := download(ctx, archive); err != nil {
		return archiveStageReceipt{}, err
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := validateStageTar(ctx, archive); err != nil {
		return archiveStageReceipt{}, err
	}
	if _, err := archive.Seek(0, io.SeekStart); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Mkdirat(fd, "upper", 0o700); err != nil {
		return archiveStageReceipt{}, err
	}
	upperFD, err := openWorkspaceChild(fd, "upper", unix.O_DIRECTORY)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	upper := os.NewFile(uintptr(upperFD), "staged upper")
	defer upper.Close()
	if err := extractStageTar(ctx, archive, upper); err != nil {
		return archiveStageReceipt{}, err
	}
	var info unix.Stat_t
	if unix.Fstat(upperFD, &info) != nil {
		return archiveStageReceipt{}, errStageInvalid
	}
	if err := checkPortableOverlay(ctx, upper, uint64(info.Dev)); err != nil {
		return archiveStageReceipt{}, err
	}
	size, err := syncStageTree(ctx, upper, uint64(info.Dev))
	if err != nil {
		return archiveStageReceipt{}, err
	}
	if err := ctx.Err(); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := archive.Close(); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Unlinkat(fd, "upper.tar", 0); err != nil {
		return archiveStageReceipt{}, err
	}
	evidence, err := newStageEvidenceID()
	if err != nil {
		return archiveStageReceipt{}, err
	}
	receipt := archiveStageReceipt{Status: "staged", LocationRef: "docker-overlay:" + b.upper(r), ChargedBytes: &size, EvidenceID: evidence, NativeIdentity: stageUpperIdentity(uint64(info.Dev), info.Ino)}
	if err := writeStageMarker(fd, "staged.json", archiveStageMarker{Request: r, Receipt: receipt}); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Fsync(fd); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := ctx.Err(); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Renameat2(b.pending, name, b.replicas, r.ReplicaID, unix.RENAME_NOREPLACE); err != nil {
		return archiveStageReceipt{}, err
	}
	owned = false // The complete marker now owns the target; never remove on lost reply.
	if err := unix.Fsync(b.replicas); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := unix.Fsync(b.pending); err != nil {
		return archiveStageReceipt{}, err
	}
	confirmed, err := b.observed(r)
	if err != nil || confirmed == nil {
		return archiveStageReceipt{}, nativearchive.ErrSourcePending
	}
	return confirmed.Receipt, nil
}

func extractStageTar(ctx context.Context, archive, upper *os.File) error {
	if !canReadOverlayMetadata() {
		return nativearchive.ErrSourceUnsupported
	}
	const hostTar = "/usr/bin/tar"
	env := []string{"PATH=/usr/bin:/bin", "LC_ALL=C", "TZ=UTC"}
	probe := exec.CommandContext(ctx, hostTar, "--version")
	probe.Env = env
	version, err := probe.Output()
	if err != nil || !strings.HasPrefix(string(version), "tar (GNU tar)") {
		return nativearchive.ErrSourceUnsupported
	}
	command := exec.CommandContext(ctx, hostTar, "--extract", "--file=-", "--numeric-owner", "--same-owner", "--same-permissions",
		"--xattrs", "--xattrs-include=*", "--acls", "--selinux", "--delay-directory-restore", "--sparse", "--directory=/proc/self/fd/3")
	command.ExtraFiles = []*os.File{upper}
	command.Stdin = archive
	command.Env = env
	var diagnostic overlayTarDiagnostic
	command.Stderr = &diagnostic
	if err := command.Run(); err != nil || diagnostic.present {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return nativearchive.ErrSourcePending
	}
	return nil
}

// Count the same unique regular inode logical bytes as the existing provider,
// and durably flush the restored files/directories before publishing the marker.
func syncStageTree(ctx context.Context, upper *os.File, device uint64) (int64, error) {
	anchor := fdPath(int(upper.Fd()))
	root, err := os.OpenRoot(anchor)
	if err != nil {
		return 0, err
	}
	defer root.Close()
	var size int64
	seen := map[uint64]bool{}
	err = fs.WalkDir(root.FS(), ".", func(name string, _ fs.DirEntry, fault error) error {
		if fault != nil {
			return fault
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		filename := anchor + "/" + filepath.FromSlash(name)
		var st unix.Stat_t
		if unix.Lstat(filename, &st) != nil || uint64(st.Dev) != device {
			return errStageInvalid
		}
		kind := st.Mode & unix.S_IFMT
		if kind == unix.S_IFREG {
			if seen[st.Ino] {
				return nil
			}
			seen[st.Ino] = true
			if st.Size < 0 || st.Size > stageMaxBytes-size {
				return errStageInvalid
			}
			size += st.Size
		} else if kind != unix.S_IFDIR {
			return nil
		}
		fd, err := unix.Open(filename, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC|unix.O_NONBLOCK, 0)
		if err != nil {
			return err
		}
		defer unix.Close(fd)
		return unix.Fsync(fd)
	})
	return size, err
}

// Cleanup is issued only for the same staged operation by the Controller.
// A missing target is confirmed only after reading the exact approved backing;
// a captured replica, changed marker, unknown branch or mounted lower stays.
func (b *stageBacking) cleanup(r archiveStageRequest) (archiveStageReceipt, error) {
	if err := b.removePartial(r); err != nil {
		return archiveStageReceipt{}, err
	}
	existing, err := b.observed(r)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	intent := "cleanup-" + stageTempName(r) + ".json"
	retiring := "retiring-" + stageTempName(r)
	known, err := stagePresent(b.pending, intent)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	if known {
		saved, err := readStageMarker[archiveStageRequest](b.pending, intent)
		if err != nil || !reflect.DeepEqual(saved, r) {
			return archiveStageReceipt{}, errStageInvalid
		}
	}
	remaining, err := stagePresent(b.pending, retiring)
	if err != nil {
		return archiveStageReceipt{}, err
	}
	if remaining && (!known || existing != nil) {
		return archiveStageReceipt{}, errStageInvalid
	}
	// A missing pathname is not physical absence while a current overlay
	// still retains the native lower or while a live branch refers to it.
	if err := assertStageNotMounted(filepath.Dir(b.upper(r))); err != nil {
		return archiveStageReceipt{}, err
	}
	if err := b.assertStageUnreferenced(r); err != nil {
		return archiveStageReceipt{}, err
	}
	if !known {
		// Persist the cleanup fence even when absent. A late replay of this
		// exact staging operation cannot recreate a removed replica.
		if err := writeStageMarker(b.pending, intent, r); err != nil {
			return archiveStageReceipt{}, err
		}
		if err := unix.Fsync(b.pending); err != nil {
			return archiveStageReceipt{}, err
		}
	}
	if existing != nil {
		if err := unix.Renameat2(b.replicas, r.ReplicaID, b.pending, retiring, unix.RENAME_NOREPLACE); err != nil {
			return archiveStageReceipt{}, err
		}
		if err := unix.Fsync(b.replicas); err != nil {
			return archiveStageReceipt{}, err
		}
		if err := unix.Fsync(b.pending); err != nil {
			return archiveStageReceipt{}, err
		}
		remaining = true
	}
	if remaining {
		if err := assertStageNotMounted(filepath.Join(b.rootPath, ".archive-staging", retiring)); err != nil {
			return archiveStageReceipt{}, err
		}
		if err := os.RemoveAll(filepath.Join(fdPath(b.pending), retiring)); err != nil {
			return archiveStageReceipt{}, err
		}
		if err := unix.Fsync(b.pending); err != nil {
			return archiveStageReceipt{}, err
		}
	}
	present, err := stagePresent(b.replicas, r.ReplicaID)
	leftover, leftErr := stagePresent(b.pending, retiring)
	if err != nil || present || leftErr != nil || leftover {
		return archiveStageReceipt{}, nativearchive.ErrSourcePending
	}
	return archiveStageReceipt{Status: "absent"}, nil
}
func (b *stageBacking) assertStageUnreferenced(r archiveStageRequest) error {
	present, err := stagePresent(b.namespace, "branches")
	if err != nil || !present {
		return err
	}
	branchesFD, err := privateStageChild(b.namespace, "branches", false)
	if err != nil {
		return err
	}
	branches := os.NewFile(uintptr(branchesFD), "runtime branches")
	defer branches.Close()
	entries, err := branches.ReadDir(-1)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			return nativearchive.ErrSourcePending
		}
		fd, err := privateStageChild(branchesFD, entry.Name(), false)
		if err != nil {
			return err
		}
		// Branch ownership contains additional fields outside this read. Read only
		// the native lower list, with exact old-mode file protections.
		markerFD, err := openWorkspaceChild(fd, "owner.json", 0)
		if err != nil {
			_ = unix.Close(fd)
			return nativearchive.ErrSourcePending
		}
		marker := os.NewFile(uintptr(markerFD), "branch owner")
		var st unix.Stat_t
		if unix.Fstat(int(marker.Fd()), &st) != nil || st.Uid != 0 || st.Nlink != 1 || st.Mode&0o077 != 0 || st.Mode&unix.S_IFMT != unix.S_IFREG || st.Size > stageRequestLimit {
			marker.Close()
			_ = unix.Close(fd)
			return nativearchive.ErrSourcePending
		}
		var branch struct {
			Input struct {
				LowerDirs []string `json:"lowerDirs"`
			} `json:"input"`
		}
		decoder := json.NewDecoder(io.LimitReader(marker, stageRequestLimit+1))
		bad := decoder.Decode(&branch) != nil || decoder.Decode(new(any)) != io.EOF || len(branch.Input.LowerDirs) == 0
		marker.Close()
		_ = unix.Close(fd)
		if bad {
			return nativearchive.ErrSourcePending
		}
		for _, lower := range branch.Input.LowerDirs {
			if lower == b.upper(r) {
				return nativearchive.ErrSourcePending
			}
		}
	}
	return nil
}
func assertStageNotMounted(target string) error {
	raw, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return err
	}
	escapes := strings.NewReplacer(`\040`, " ", `\011`, "\t", `\012`, "\n", `\134`, `\`)
	below := func(p string) bool { return p == target || strings.HasPrefix(p, target+"/") }
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		left, right, ok := strings.Cut(line, " - ")
		fields, details := strings.Fields(left), strings.Fields(right)
		if !ok || len(fields) < 5 || len(details) < 3 {
			return nativearchive.ErrSourcePending
		}
		if below(escapes.Replace(fields[4])) {
			return nativearchive.ErrSourcePending
		}
		if details[0] != "overlay" {
			continue
		}
		for _, option := range strings.Split(details[2], ",") {
			k, value, ok := strings.Cut(option, "=")
			if !ok {
				continue
			}
			if k == "lowerdir" || k == "upperdir" || k == "workdir" {
				for _, p := range strings.Split(value, ":") {
					if below(escapes.Replace(p)) {
						return nativearchive.ErrSourcePending
					}
				}
			}
		}
	}
	return nil
}
