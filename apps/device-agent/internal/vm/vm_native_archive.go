package vm

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

type vmArchiveMember struct {
	Name          string `json:"name"`
	RelativePath  string `json:"relativePath"`
	FileSizeBytes int64  `json:"fileSizeBytes"`
	Offset        int64  `json:"offset"`
	SizeBytes     int64  `json:"sizeBytes"`
	Digest        string `json:"digest"`
}
type vmArchiveDescription struct {
	ReadID  string               `json:"readId"`
	Root    string               `json:"root"`
	Format  nativearchive.Format `json:"format"`
	Members []vmArchiveMember    `json:"members"`
}
type vmArchiveExport struct {
	request nativearchive.Request
	pack    *nativearchive.Package
	release func()
	users   int
	timer   *time.Timer
}
type vmArchiveSource struct {
	vm     *deviceVMRuntime
	mu     sync.Mutex
	active *vmArchiveExport
}

// ArchiveSource stays provider-specific even when this host also runs Docker.
func (adapter vmAgentRuntime) ArchiveSource(ctx context.Context) nativearchive.Resolve {
	if adapter.vm == nil {
		return nil
	}
	source := &vmArchiveSource{vm: adapter.vm}
	context.AfterFunc(ctx, func() { source.mu.Lock(); defer source.mu.Unlock(); source.clear() })
	return source.resolve
}
func (source *vmArchiveSource) clear() {
	current := source.active
	if current == nil {
		return
	}
	source.active = nil
	if current.timer != nil {
		current.timer.Stop()
	}
	_ = current.pack.Close()
	current.release()
}
func (source *vmArchiveSource) resolve(ctx context.Context, request nativearchive.Request) (*nativearchive.Package, func(), error) {
	selected := request.VMDisk
	if selected == nil || selected.BackendKind != source.vm.backend {
		return nil, nil, nativearchive.ErrSourceUnsupported
	}
	if !source.mu.TryLock() {
		return nil, nil, nativearchive.ErrSourcePending
	}
	defer source.mu.Unlock()
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	current := source.active
	if current != nil && !current.request.Matches(request) {
		if current.request.OperationID == request.OperationID && current.request.SourceRef == request.SourceRef {
			return nil, nil, nativearchive.ErrUnverifiedReplica
		}
		if current.users != 0 {
			return nil, nil, nativearchive.ErrSourcePending
		}
		source.clear()
		current = nil
	}
	if current == nil {
		opened, err := source.open(ctx, request)
		if err != nil {
			return nil, nil, err
		}
		current = opened
		source.active = current
	}
	if current.timer != nil {
		current.timer.Stop()
		current.timer = nil
	}
	current.users++
	var once sync.Once
	return current.pack, func() {
		once.Do(func() {
			source.mu.Lock()
			defer source.mu.Unlock()
			if source.active != current {
				return
			}
			current.users--
			if current.users == 0 {
				current.timer = time.AfterFunc(2*time.Minute, func() {
					source.mu.Lock()
					defer source.mu.Unlock()
					if source.active == current && current.users == 0 {
						source.clear()
					}
				})
			}
		})
	}, nil
}
func (source *vmArchiveSource) open(ctx context.Context, request nativearchive.Request) (*vmArchiveExport, error) {
	disk := request.VMDisk
	worker, err := source.vm.localWorker()
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	readID := newContentRequestID()
	selection := map[string]any{"readId": readID, "identity": disk.ReleaseAuthority.Identity, "saveFence": disk.ReleaseAuthority.SaveFence,
		"replicaId": request.Replica.ReplicaID, "locationRef": disk.LocationRef, "stopPointId": request.Replica.StopPointID, "evidenceId": request.Replica.EvidenceID, "slot": disk.Slot}
	exchange := func(c context.Context, payload any) (vmPipeReceipt, error) {
		raw, e := json.Marshal(payload)
		if e != nil {
			return vmPipeReceipt{}, e
		}
		return worker.exchange(c, vmPipeRequest{ID: newContentRequestID(), Operation: "archive", NativeRuntimeNamespaceID: disk.ReleaseAuthority.NativeRuntimeNamespaceID, Request: raw})
	}
	closeRead := func() {
		closeCtx, cancel := context.WithTimeout(source.vm.serviceContext, 45*time.Second)
		defer cancel()
		_, _ = exchange(closeCtx, map[string]any{"kind": "close", "readId": readID})
	}
	// Once an open is submitted its read pin may exist despite a lost response.
	// Await the private worker under its service lifetime, then close on all failure paths.
	// A large verified VM disk may take much longer than a small metadata query.
	reply, err := exchange(source.vm.serviceContext, map[string]any{"kind": "open", "selection": selection, "parentVersionIds": disk.ParentVersionIDs})
	if err != nil {
		closeRead()
		return nil, nativearchive.ErrSourcePending
	}
	if ctx.Err() != nil {
		closeRead()
		return nil, ctx.Err()
	}
	if reply.Status == 422 {
		closeRead()
		return nil, nativearchive.ErrSourceUnsupported
	}
	if reply.Status != 200 {
		closeRead()
		return nil, nativearchive.ErrSourcePending
	}
	var description vmArchiveDescription
	if json.Unmarshal(reply.Body, &description) != nil || description.ReadID != readID || !filepath.IsAbs(description.Root) || len(description.Members) == 0 || len(description.Members) > 256 {
		closeRead()
		return nil, nativearchive.ErrUnverifiedReplica
	}
	root, err := os.OpenRoot(description.Root)
	if err != nil {
		closeRead()
		return nil, nativearchive.ErrSourcePending
	}
	members := make([]nativearchive.Member, 0, len(description.Members))
	for _, member := range description.Members {
		if member.Offset != 0 || member.SizeBytes != member.FileSizeBytes {
			_ = root.Close()
			closeRead()
			return nil, nativearchive.ErrUnverifiedReplica
		}
		members = append(members, nativearchive.Member{Name: member.Name, RelativePath: member.RelativePath, FileSizeBytes: member.FileSizeBytes, Offset: member.Offset, SizeBytes: member.SizeBytes, Digest: member.Digest})
	}
	pack, err := nativearchive.Prepare(ctx, request, []nativearchive.Readback{{Replica: request.Replica, Verified: true, Root: root, Format: description.Format, ParentVersionIDs: disk.ParentVersionIDs, Members: members}})
	_ = root.Close()
	if err != nil {
		closeRead()
		if errors.Is(err, nativearchive.ErrReplicaChanged) {
			return nil, nativearchive.ErrUnverifiedReplica
		}
		return nil, err
	}
	return &vmArchiveExport{request: request, pack: pack, release: closeRead}, nil
}
