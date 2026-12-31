package docker

import (
	"context"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

const archiveIdleTime = 2 * time.Minute

// ArchiveSource is opened per authenticated device management session.
func ArchiveSource(ctx context.Context, directory, installationID string) nativearchive.Resolve {
	if installationID == "" {
		return nil
	}
	source := &dockerArchiveSource{directory: directory, installationID: installationID}
	context.AfterFunc(ctx, func() {
		source.mu.Lock()
		defer source.mu.Unlock()
		source.clear()
	})
	return source.resolve
}

type dockerArchiveSource struct {
	directory      string
	installationID string
	mu             sync.Mutex
	current        *dockerArchiveExport
}

type dockerArchiveExport struct {
	request   nativearchive.Request
	pack      *nativearchive.Package
	users     int
	timer     *time.Timer
	deadline  time.Time
	workspace *workspaceSeal
}

func (source *dockerArchiveSource) resolve(ctx context.Context, request nativearchive.Request) (*nativearchive.Package, func(), error) {
	var engineID string
	var identity nativearchive.NativeIdentity
	switch {
	case request.DockerBlankWorkspace != nil:
		engineID = request.DockerBlankWorkspace.EngineID
		identity = request.DockerBlankWorkspace.ReleaseAuthority.Identity
	case request.DockerWorkspace != nil:
		engineID = request.DockerWorkspace.EngineID
		identity = request.DockerWorkspace.ReleaseAuthority.Identity
	case request.DockerImage != nil:
		engineID = request.DockerImage.EngineID
		identity = request.DockerImage.ReleaseAuthority.Identity
	default:
		return nil, nil, nativearchive.ErrSourceUnsupported
	}
	if identity.InstallationID != source.installationID {
		return nil, nil, nativearchive.ErrUnverifiedReplica
	}
	if !source.mu.TryLock() {
		return nil, nil, nativearchive.ErrSourcePending
	}
	defer source.mu.Unlock()
	if ctx.Err() != nil {
		return nil, nil, ctx.Err()
	}
	current := source.current
	if current != nil && !current.request.Matches(request) {
		if current.request.OperationID == request.OperationID && current.request.SourceRef == request.SourceRef {
			return nil, nil, nativearchive.ErrUnverifiedReplica
		}
		if current.users != 0 {
			return nil, nil, nativearchive.ErrSourcePending
		}
		current = nil
	}
	runtimes, err := registeredDockerArchive(ctx, engineID, identity)
	if err != nil {
		if current != nil && current.users == 0 {
			source.clear()
		}
		return nil, nil, err
	}
	verified, err := source.prepare(ctx, request, runtimes, current)
	if err != nil {
		if current != nil && current.users == 0 {
			source.clear()
		}
		return nil, nil, err
	}
	current = verified
	current.users++
	if current.timer != nil {
		current.timer.Stop()
		current.timer = nil
	}
	return current.pack, func() {
		source.mu.Lock()
		defer source.mu.Unlock()
		if source.current == current {
			current.users--
			if current.users == 0 {
				current.deadline = time.Now().Add(archiveIdleTime)
				current.timer = time.AfterFunc(archiveIdleTime, func() {
					source.mu.Lock()
					defer source.mu.Unlock()
					if source.current == current && current.users == 0 && !time.Now().Before(current.deadline) {
						source.clear()
					}
				})
			}
		}
	}, nil
}

func (source *dockerArchiveSource) prepare(ctx context.Context, request nativearchive.Request, runtimes []localNetworkRuntime, current *dockerArchiveExport) (*dockerArchiveExport, error) {
	if request.DockerWorkspace != nil || request.DockerBlankWorkspace != nil {
		workspace, err := openDockerArchiveWorkspace(runtimes, request)
		if err != nil {
			return nil, err
		}
		defer workspace.close()
		if current != nil {
			if current.workspace == nil || *current.workspace != workspace.seal {
				return nil, nativearchive.ErrReplicaChanged
			}
			return current, nil
		}
		source.clear()
		var pack *nativearchive.Package
		if request.DockerBlankWorkspace != nil {
			pack, err = exportDockerBlankWorkspace(ctx, source.directory, request, workspace, runtimes)
		} else {
			pack, err = exportDockerWorkspace(ctx, source.directory, request, workspace, runtimes)
		}
		if err != nil {
			return nil, err
		}
		result := &dockerArchiveExport{request: request, pack: pack, workspace: &workspace.seal}
		source.current = result
		return result, nil
	}
	transport := localDockerTransport(systemDockerSocket)
	defer transport.CloseIdleConnections()
	if err := verifyDockerArchivePin(ctx, transport, request); err != nil {
		return nil, err
	}
	if current != nil {
		return current, nil
	}
	source.clear()
	pack, err := exportDockerArchive(ctx, transport, source.directory, request)
	if err != nil {
		return nil, err
	}
	result := &dockerArchiveExport{request: request, pack: pack}
	source.current = result
	return result, nil
}

func (source *dockerArchiveSource) clear() {
	if source.current != nil {
		if source.current.timer != nil {
			source.current.timer.Stop()
		}
		_ = source.current.pack.Close()
		source.current = nil
	}
}

func registeredDockerArchive(ctx context.Context, engineID string, identity nativearchive.NativeIdentity) ([]localNetworkRuntime, error) {
	var registered []localNetworkRuntime
	for _, runtime := range localNetworkRuntimes() {
		if runtime.EngineID == engineID && runtime.RuntimeID == identity.RuntimeID &&
			runtime.InstallationID == identity.InstallationID {
			registered = append(registered, runtime)
		}
	}
	if len(registered) == 0 {
		return nil, nativearchive.ErrSourceUnsupported
	}
	probe, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	info, err := readLocalDockerInfo(probe, systemDockerSocket)
	if err != nil || info.ID != engineID || info.OSType != "linux" {
		return nil, nativearchive.ErrSourcePending
	}
	return registered, nil
}

func verifyDockerArchivePin(ctx context.Context, transport *http.Transport, request nativearchive.Request) error {
	selection := request.DockerImage
	identity := selection.ReleaseAuthority.Identity
	read, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var image struct {
		ID     string `json:"Id"`
		Size   int64
		Config struct{ Labels map[string]string }
	}
	pin := "hitchlet-checkout-" + request.Replica.ReplicaID + ":captured"
	if err := localDockerRead(read, transport, "/images/"+url.PathEscape(pin)+"/json", &image); err != nil {
		return nativearchive.ErrSourcePending
	}
	if image.ID != selection.ImageID || image.Size != selection.ImageBytes {
		return nativearchive.ErrUnverifiedReplica
	}
	for key, value := range map[string]string{
		"purpose": "tenant", "installation": identity.InstallationID, "runtime": identity.RuntimeID,
		"allocation": identity.AllocationID, "generation": strconv.FormatInt(identity.Generation, 10), "operation": identity.OperationID,
	} {
		if image.Config.Labels["io.hitchlet."+key] != value {
			return nativearchive.ErrUnverifiedReplica
		}
	}
	return nil
}

func exportDockerArchive(ctx context.Context, transport *http.Transport, directory string, request nativearchive.Request) (*nativearchive.Package, error) {
	selection := request.DockerImage
	// Docker publishes the bytes from its fixed local Engine API. The remote
	// command identifies an already pinned image, with no route or file input.
	query, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker/images/"+url.PathEscape(selection.ImageID)+"/get", nil)
	if err != nil {
		return nil, nativearchive.ErrUnverifiedReplica
	}
	response, err := transport.RoundTrip(query)
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return nil, nativearchive.ErrSourcePending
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
	file, err := root.OpenFile(dockerArchiveTar, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	defer file.Close()
	// Bound the private staging file even if the Engine returns an invalid
	// response. The spare capacity covers tar, indexes and config metadata.
	limit := 2*selection.ImageBytes + 64*1024*1024
	length, err := io.Copy(file, io.LimitReader(response.Body, limit+1))
	if err != nil {
		return nil, nativearchive.ErrSourcePending
	}
	if length > limit || (response.ContentLength >= 0 && response.ContentLength != length) {
		return nil, nativearchive.ErrUnverifiedReplica
	}
	members, manifest, err := dockerArchiveMembers(file, length, selection.ImageID)
	if err != nil {
		return nil, err
	}
	pack, err := nativearchive.Prepare(ctx, request, []nativearchive.Readback{{
		Replica: request.Replica, Root: root, Verified: true, Format: nativearchive.OCI,
		ParentVersionIDs: selection.ParentVersionIDs, Members: members, OCIManifest: manifest,
	}})
	if err != nil {
		return nil, err
	}
	if err := verifyDockerArchivePin(ctx, transport, request); err != nil {
		_ = pack.Close()
		return nil, err
	}
	// Package holds only the opened read-only handles. Unlink the staging path
	// immediately, leaving no named export after this command.
	return pack, nil
}
