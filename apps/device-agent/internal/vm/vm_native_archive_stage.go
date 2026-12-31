package vm

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

const vmArchiveStageAction = "archive.stage.vm"
const vmArchiveStageCleanupAction = "archive.stage.vm.cleanup"
const vmStagePartialPrefix = ".hitchlet-receive-"
const vmStageMaxBytes = int64(1<<53 - 1)

var (
	vmStageUUID       = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
	vmStageOpaque     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$`)
	vmStageDigest     = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
	vmStageName       = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)
	errVMStageInvalid = errors.New("invalid VM archive stage identity or bytes")
	errVMStagePending = errors.New("VM archive stage is not yet confirmed")
)

type vmStageSlot struct {
	Kind   string  `json:"kind"`
	SlotID *string `json:"slotId,omitempty"`
}
type vmStageMember struct {
	Name      string `json:"name"`
	Digest    string `json:"digest"`
	SizeBytes int64  `json:"sizeBytes"`
}

func (m *vmStageMember) UnmarshalJSON(raw []byte) error {
	var fields struct {
		Name      string `json:"name"`
		Digest    string `json:"digest"`
		SizeBytes *int64 `json:"sizeBytes"`
	}
	d := json.NewDecoder(bytes.NewReader(raw))
	d.DisallowUnknownFields()
	if d.Decode(&fields) != nil || d.Decode(new(any)) != io.EOF || fields.SizeBytes == nil {
		return errVMStageInvalid
	}
	*m = vmStageMember{Name: fields.Name, Digest: fields.Digest, SizeBytes: *fields.SizeBytes}
	return nil
}

type vmStageSelection struct {
	Identity          nativearchive.NativeIdentity `json:"identity"`
	OwnerID           string                       `json:"ownerId"`
	VersionID         string                       `json:"versionId"`
	ReplicaID         string                       `json:"replicaId"`
	SourceReplicaID   string                       `json:"sourceReplicaId"`
	Root              nativearchive.ObjectRef      `json:"root"`
	Slot              vmStageSlot                  `json:"slot"`
	ParentVersionIDs  []string                     `json:"parentVersionIds"`
	Members           []vmStageMember              `json:"members"`
	BackingPathDigest string                       `json:"backingPathDigest"`
	Format            string                       `json:"format"`
}
type vmStageRequest struct {
	NativeRuntimeNamespaceID string           `json:"nativeRuntimeNamespaceId"`
	Selection                vmStageSelection `json:"selection"`
}
type vmStageCommand struct {
	Request   vmStageRequest `json:"request"`
	ServiceID *string        `json:"serviceId,omitempty"`
}

// Provider paths and provider-specific receipt details are internal: the
// Controller supplies an exact immutable selection, never a filesystem path.
type vmStageProviderReceipt struct {
	TransferID     string `json:"transferId,omitempty"`
	Status         string `json:"status,omitempty"`
	Kind           string `json:"kind,omitempty"`
	Presence       string `json:"presence,omitempty"`
	Root           string `json:"root,omitempty"`
	ReplicaID      string `json:"replicaId,omitempty"`
	LocationRef    string `json:"locationRef,omitempty"`
	ChargedBytes   *int64 `json:"chargedBytes,omitempty"`
	EvidenceID     string `json:"evidenceId,omitempty"`
	NativeIdentity string `json:"nativeIdentity,omitempty"`
}
type vmStageReceipt struct {
	Status         string          `json:"status"`
	Request        *vmStageRequest `json:"request,omitempty"`
	ReplicaID      string          `json:"replicaId,omitempty"`
	LocationRef    string          `json:"locationRef,omitempty"`
	ChargedBytes   *int64          `json:"chargedBytes,omitempty"`
	EvidenceID     string          `json:"evidenceId,omitempty"`
	NativeIdentity string          `json:"nativeIdentity,omitempty"`
	NativeReceipt  json.RawMessage `json:"nativeReceipt,omitempty"`
}

func validVMStageName(name string) bool {
	// The Hyper-V ownership marker is not a file member. Reject it on all
	// platforms, along with case aliases and Windows path/device names.
	return vmStageName.MatchString(name) && filepath.IsLocal(name) &&
		filepath.Base(name) == name && !strings.HasSuffix(name, ".") &&
		!strings.EqualFold(name, "owner.json")
}
func parseVMStageCommand(data []byte, installationID, backend string, cleanup bool) (vmStageCommand, error) {
	var cmd vmStageCommand
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&cmd) != nil || decoder.Decode(new(any)) != io.EOF ||
		!vmStageUUID.MatchString(cmd.Request.NativeRuntimeNamespaceID) ||
		cmd.Request.Selection.Identity.InstallationID != installationID ||
		(cleanup && cmd.ServiceID != nil) || (!cleanup && (cmd.ServiceID == nil || !vmStageOpaque.MatchString(*cmd.ServiceID))) ||
		!validVMStageSelection(cmd.Request.Selection, backend) {
		return vmStageCommand{}, errVMStageInvalid
	}
	return cmd, nil
}
func validVMStageSelection(s vmStageSelection, backend string) bool {
	for _, id := range []string{s.OwnerID, s.VersionID, s.ReplicaID, s.SourceReplicaID} {
		if !vmStageUUID.MatchString(id) {
			return false
		}
	}
	i := s.Identity
	for _, id := range []string{i.InstallationID, i.RuntimeID, i.ConnectionRevision, i.AllocationID, i.OperationID} {
		if !vmStageOpaque.MatchString(id) {
			return false
		}
	}
	if s.ReplicaID == s.SourceReplicaID || i.Purpose != "tenant" ||
		i.Generation < 1 || i.Generation > vmStageMaxBytes || i.ControlVersion < 1 || i.ControlVersion > vmStageMaxBytes ||
		s.Root.Source != nativearchive.Delta || !vmStageDigest.MatchString(s.Root.Digest) || s.Root.SizeBytes < 1 || s.Root.SizeBytes > 4*1024*1024 ||
		!vmStageDigest.MatchString(s.BackingPathDigest) ||
		!((backend == "tart" && s.Format == "raw-disk") || (backend == "hyperv" && s.Format == "vhdx")) ||
		!((s.Slot.Kind == "system" && s.Slot.SlotID == nil) || (s.Slot.Kind == "workspace" && s.Slot.SlotID != nil && vmStageUUID.MatchString(*s.Slot.SlotID))) ||
		s.ParentVersionIDs == nil || len(s.ParentVersionIDs) > 256 || len(s.Members) < 1 || len(s.Members) > 256 {
		return false
	}
	parents := make(map[string]bool)
	for _, id := range s.ParentVersionIDs {
		if !vmStageUUID.MatchString(id) || id == s.VersionID || parents[id] {
			return false
		}
		parents[id] = true
	}
	names := make(map[string]bool)
	var total int64
	for _, m := range s.Members {
		name := strings.ToLower(m.Name)
		if !validVMStageName(m.Name) || names[name] || !vmStageDigest.MatchString(m.Digest) || m.SizeBytes < 0 || m.SizeBytes > vmStageMaxBytes-total {
			return false
		}
		names[name] = true
		total += m.SizeBytes
	}
	return true
}

// Register only on the authenticated management channel and bind the request
// to the actual installation from that channel, not to Controller-provided
// identity alone. Docker has its own command names and receiving semantics.
func (adapter vmAgentRuntime) RegisterArchiveStage(client devicechannel.Client, commands map[string]devicechannel.CommandHandler, installationID string) {
	if adapter.vm == nil || installationID == "" || !client.UsesManagementTLS() {
		return
	}
	vm := adapter.vm
	for _, action := range []string{vmArchiveStageAction, vmArchiveStageCleanupAction} {
		commands[action] = func(session context.Context, raw json.RawMessage) error {
			var envelope struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(raw, &envelope) != nil || !vmStageUUID.MatchString(envelope.ID) {
				return errVMStageInvalid
			}
			go func() {
				_ = client.RespondCancellable(session, envelope.ID, vmRequestBytes, func(ctx context.Context, body []byte) (any, error) {
					cleanup := action == vmArchiveStageCleanupAction
					cmd, err := parseVMStageCommand(body, installationID, vm.backend, cleanup)
					if err != nil {
						return vmStageReceipt{Status: "rejected"}, nil
					}
					scope := cmd.Request.NativeRuntimeNamespaceID + ":" + cmd.Request.Selection.ReplicaID
					if _, active := vm.archiveStages.LoadOrStore(scope, struct{}{}); active {
						return vmStageReceipt{Status: "pending", Request: &cmd.Request}, nil
					}
					defer vm.archiveStages.Delete(scope)
					receipt, err := serveVMArchiveStage(ctx, cmd, cleanup, vm.exchangeArchiveStage, func(c context.Context, stream io.ReadWriteCloser) error {
						return client.RelayService(c, *cmd.ServiceID, stream)
					})
					if err != nil {
						status := "pending"
						if errors.Is(err, errVMStageInvalid) {
							status = "rejected"
						}
						return vmStageReceipt{Status: status, Request: &cmd.Request}, nil
					}
					return receipt, nil
				})
			}()
			return nil
		}
	}
}

type vmStageExchange func(context.Context, vmStageRequest, string) (vmPipeReceipt, error)
type vmStageRelay func(context.Context, io.ReadWriteCloser) error

func (vm *deviceVMRuntime) exchangeArchiveStage(ctx context.Context, request vmStageRequest, kind string) (vmPipeReceipt, error) {
	worker, err := vm.localWorker()
	if err != nil {
		return vmPipeReceipt{}, err
	}
	raw, err := json.Marshal(struct {
		Kind      string           `json:"kind"`
		Selection vmStageSelection `json:"selection"`
	}{kind, request.Selection})
	if err != nil {
		return vmPipeReceipt{}, err
	}
	return worker.exchange(ctx, vmPipeRequest{
		ID: newContentRequestID(), Operation: "archive", NativeRuntimeNamespaceID: request.NativeRuntimeNamespaceID, Request: raw,
	})
}

func stagedVMReceipt(request *vmStageRequest, body json.RawMessage) (vmStageReceipt, error) {
	var r vmStageProviderReceipt
	if json.Unmarshal(body, &r) != nil || (r.Status != "" && r.Status != "staged") ||
		r.ReplicaID != request.Selection.ReplicaID || len(r.LocationRef) < 1 || len(r.LocationRef) > 4096 ||
		r.ChargedBytes == nil || *r.ChargedBytes < 0 || *r.ChargedBytes > vmStageMaxBytes ||
		!vmStageUUID.MatchString(r.EvidenceID) || !vmStageDigest.MatchString(r.NativeIdentity) {
		return vmStageReceipt{}, errVMStageInvalid
	}
	return vmStageReceipt{Status: "staged", Request: request, ReplicaID: r.ReplicaID, LocationRef: r.LocationRef, ChargedBytes: r.ChargedBytes, EvidenceID: r.EvidenceID, NativeIdentity: r.NativeIdentity, NativeReceipt: body}, nil
}
func absentVMReceipt(request *vmStageRequest, body json.RawMessage) (vmStageReceipt, error) {
	var r vmStageProviderReceipt
	if json.Unmarshal(body, &r) != nil || (r.Kind != "absent" && r.Presence != "absent") ||
		r.ReplicaID != request.Selection.ReplicaID || len(r.LocationRef) > 4096 ||
		(r.EvidenceID != "" && !vmStageUUID.MatchString(r.EvidenceID)) {
		return vmStageReceipt{}, errVMStageInvalid
	}
	return vmStageReceipt{Status: "absent", Request: request, ReplicaID: r.ReplicaID, LocationRef: r.LocationRef, EvidenceID: r.EvidenceID}, nil
}

func serveVMArchiveStage(ctx context.Context, cmd vmStageCommand, cleanup bool, exchange vmStageExchange, relay vmStageRelay) (vmStageReceipt, error) {
	if err := ctx.Err(); err != nil {
		return vmStageReceipt{}, err
	}
	if cleanup {
		r, err := exchange(ctx, cmd.Request, "release-stage")
		if err != nil || r.Status != 200 {
			return vmStageReceipt{}, errVMStagePending
		}
		return absentVMReceipt(&cmd.Request, r.Body)
	}
	prepared, err := exchange(ctx, cmd.Request, "prepare-stage")
	if err != nil || prepared.Status != 200 {
		return vmStageReceipt{}, errVMStagePending
	}
	var p vmStageProviderReceipt
	if json.Unmarshal(prepared.Body, &p) != nil {
		return vmStageReceipt{}, errVMStageInvalid
	}
	var root *os.Root
	var identity os.FileInfo
	if p.Status == "staged" {
		// Hyper-V prepare can return a verified post-relink receipt. Its
		// already sealed files no longer necessarily equal source bytes;
		// still verify the exact incoming source stream, never overwrite.
		if _, err = stagedVMReceipt(&cmd.Request, prepared.Body); err != nil {
			return vmStageReceipt{}, err
		}
	} else {
		if (p.Status != "" && p.Status != "prepared") || !vmStageUUID.MatchString(p.TransferID) {
			return vmStageReceipt{}, errVMStageInvalid
		}
		root, identity, err = openVMStageRoot(p.Root, cmd.Request.Selection.ReplicaID)
		if err != nil {
			return vmStageReceipt{}, err
		}
		defer root.Close()
	}
	if err = receiveVMStage(ctx, cmd.Request.Selection.Members, root, p.TransferID, relay); err != nil {
		return vmStageReceipt{}, err
	}
	if root != nil {
		if err = confirmVMStageRoot(p.Root, root, identity); err != nil {
			return vmStageReceipt{}, err
		}
		if err = syncVMStageDirectory(root); err != nil {
			return vmStageReceipt{}, err
		}
	}
	if err = ctx.Err(); err != nil {
		return vmStageReceipt{}, err
	}
	// On a lost accept response the provider's durable intent remains the
	// authority. Retry reads that intent; never delete unknown accepted data.
	accepted, err := exchange(ctx, cmd.Request, "accept-stage")
	if err != nil || accepted.Status != 200 {
		return vmStageReceipt{}, errVMStagePending
	}
	return stagedVMReceipt(&cmd.Request, accepted.Body)
}
func openVMStageRoot(path, replicaID string) (*os.Root, os.FileInfo, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || len(path) > 4096 || filepath.Base(path) != replicaID {
		return nil, nil, errVMStageInvalid
	}
	before, err := os.Lstat(path)
	if err != nil {
		return nil, nil, err
	}
	if !before.IsDir() || before.Mode()&os.ModeSymlink != 0 {
		return nil, nil, errVMStageInvalid
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		return nil, nil, err
	}
	if err = confirmVMStageRoot(path, root, before); err != nil {
		_ = root.Close()
		return nil, nil, err
	}
	return root, before, nil
}
func confirmVMStageRoot(path string, root *os.Root, identity os.FileInfo) error {
	opened, err := root.Stat(".")
	if err != nil {
		return err
	}
	current, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !current.IsDir() || current.Mode()&os.ModeSymlink != 0 || !os.SameFile(identity, opened) || !os.SameFile(identity, current) {
		return errVMStageInvalid
	}
	return nil
}

func receiveVMStage(ctx context.Context, members []vmStageMember, root *os.Root, transferID string, relay vmStageRelay) error {
	ctx, cancel := context.WithCancel(ctx)
	read, remote := net.Pipe()
	defer read.Close()
	defer remote.Close()
	result := make(chan error, 1)
	go func() { defer remote.Close(); result <- relay(ctx, remote) }()
	stop := context.AfterFunc(ctx, func() { _ = read.Close(); _ = remote.Close() })
	defer stop()
	// Closing both endpoints on every unsuccessful receive also wakes a
	// sender blocked by backpressure. Wait for its actual result if possible.
	finished := false
	defer func() {
		cancel()
		_ = read.Close()
		_ = remote.Close()
		if !finished {
			<-result
		}
	}()
	for _, m := range members {
		var err error
		if root == nil {
			err = copyVMStageMember(m, read, io.Discard)
		} else {
			err = writeVMStageMember(ctx, root, transferID, m, read)
		}
		if err != nil {
			return err
		}
	}
	var extra [1]byte
	if n, err := read.Read(extra[:]); n != 0 {
		return errVMStageInvalid
	} else if err != io.EOF {
		return errVMStagePending
	}
	select {
	case err := <-result:
		finished = true
		if err != nil {
			return err
		}
	case <-ctx.Done():
		return ctx.Err()
	}
	return ctx.Err()
}
func copyVMStageMember(m vmStageMember, from io.Reader, to io.Writer) error {
	hash := sha256.New()
	n, err := io.CopyN(io.MultiWriter(to, hash), from, m.SizeBytes)
	if err != nil || n != m.SizeBytes {
		return errVMStagePending
	}
	if fmt.Sprintf("sha256:%x", hash.Sum(nil)) != m.Digest {
		return errVMStageInvalid
	}
	return nil
}

func vmStagePartialName(transferID, name string) string {
	return vmStagePartialPrefix + transferID + "-" + name
}

func writeVMStageMember(ctx context.Context, root *os.Root, transferID string, m vmStageMember, from io.Reader) error {
	if !vmStageUUID.MatchString(transferID) || !validVMStageName(m.Name) {
		return errVMStageInvalid
	}
	pending := vmStagePartialName(transferID, m.Name)
	if _, err := root.Lstat(m.Name); err == nil {
		if _, err = root.Lstat(pending); !errors.Is(err, os.ErrNotExist) {
			return errVMStageInvalid
		}
		if err = verifyVMStageMember(ctx, root, m); err != nil {
			return err
		}
		return copyVMStageMember(m, from, io.Discard)
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}

	f, err := root.OpenFile(pending, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	fresh := err == nil
	var before os.FileInfo
	if errors.Is(err, os.ErrExist) {
		before, err = root.Lstat(pending)
		if err != nil {
			return err
		}
		if !before.Mode().IsRegular() {
			return errVMStageInvalid
		}
		flag := os.O_RDWR
		if before.Mode().Perm()&0o200 == 0 {
			flag = os.O_RDONLY
		}
		// Inspect the open inode before truncating or changing any metadata.
		f, err = root.OpenFile(pending, flag, 0)
	}
	if err != nil {
		return err
	}
	defer f.Close()
	owned, err := f.Stat()
	if err != nil {
		return err
	}
	if !owned.Mode().IsRegular() || !privateVMStageFile(f) ||
		(before != nil && !os.SameFile(before, owned)) {
		return errVMStageInvalid
	}
	if err = lockVMStageFile(f); err != nil {
		return errVMStagePending
	}
	published := false
	defer func() {
		if fresh && !published {
			if current, e := root.Lstat(pending); e == nil && current.Mode().IsRegular() && os.SameFile(owned, current) {
				_ = root.Remove(pending)
			}
		}
	}()
	// The lock also covers replay across overlapping agent processes. Check
	// the name again in case another holder published it before this lock.
	if err = checkVMStagePath(root, pending, owned, owned.Size()); err != nil {
		return err
	}
	if owned.Mode().Perm()&0o200 == 0 {
		// A crash after sealing left a complete temp. Its data was flushed
		// before sealing, but both copies must still match the source.
		if err = verifyVMStageContents(ctx, f, m); err != nil {
			return err
		}
		if err = copyVMStageMember(m, from, io.Discard); err != nil {
			return err
		}
	} else {
		if !fresh {
			if err = f.Truncate(0); err != nil {
				return err
			}
		}
		if err = copyVMStageMember(m, from, f); err != nil {
			return err
		}
		if err = f.Sync(); err != nil {
			return err
		}
		if err = f.Chmod(0o400); err != nil {
			return err
		}
		if err = f.Sync(); err != nil {
			return err
		}
	}
	if err = ctx.Err(); err != nil {
		return err
	}
	if err = checkVMStagePath(root, pending, owned, m.SizeBytes); err != nil {
		return err
	}
	if !privateVMStageFile(f) {
		return errVMStageInvalid
	}
	if err = publishVMStageFile(root, pending, m.Name, owned); err != nil {
		if errors.Is(err, os.ErrExist) {
			return errVMStageInvalid
		}
		return err
	}
	published = true
	return checkVMStagePath(root, m.Name, owned, m.SizeBytes)
}

func checkVMStagePath(root *os.Root, name string, expected os.FileInfo, size int64) error {
	actual, err := root.Lstat(name)
	if err != nil {
		return err
	}
	if !actual.Mode().IsRegular() || actual.Size() != size || !os.SameFile(expected, actual) {
		return errVMStageInvalid
	}
	return nil
}

type vmStageContextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r vmStageContextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(p)
}
func verifyVMStageMember(ctx context.Context, root *os.Root, m vmStageMember) error {
	before, err := root.Lstat(m.Name)
	if err != nil {
		return err
	}
	if !before.Mode().IsRegular() || before.Mode().Perm()&0o222 != 0 || before.Size() != m.SizeBytes {
		return errVMStageInvalid
	}
	f, err := root.Open(m.Name)
	if err != nil {
		return err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil {
		return err
	}
	if !opened.Mode().IsRegular() || !os.SameFile(before, opened) || !privateVMStageFile(f) {
		return errVMStageInvalid
	}
	if err = verifyVMStageContents(ctx, f, m); err != nil {
		return err
	}
	after, e := root.Lstat(m.Name)
	if e != nil {
		return e
	}
	if !after.Mode().IsRegular() || after.Size() != m.SizeBytes || !os.SameFile(before, after) || !before.ModTime().Equal(after.ModTime()) {
		return errVMStageInvalid
	}
	return nil
}
func verifyVMStageContents(ctx context.Context, f *os.File, m vmStageMember) error {
	if err := copyVMStageMember(m, vmStageContextReader{ctx: ctx, reader: f}, io.Discard); err != nil {
		return err
	}
	var extra [1]byte
	if n, e := f.Read(extra[:]); n != 0 || e != io.EOF {
		return errVMStageInvalid
	}
	return nil
}

func syncVMStageDirectory(root *os.Root) error {
	dir, err := root.Open(".")
	if err != nil {
		return err
	}
	defer dir.Close()
	err = dir.Sync()
	// Windows does not generally support FlushFileBuffers on directory
	// handles. Every member was flushed separately; native Hyper-V acceptance
	// also verifies/seals every exact layer and persists its ownership marker.
	if runtime.GOOS == "windows" && (errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.Errno(1))) {
		return nil
	}
	return err
}
