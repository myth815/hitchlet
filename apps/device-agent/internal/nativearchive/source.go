// Package nativearchive prepares immutable provider replicas for archive transfer.
package nativearchive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
)

type Source string

const (
	Artifact Source = "artifact"
	Delta    Source = "delta"
	Snapshot Source = "snapshot"
)

type Format string

const (
	VHDX          Format = "vhdx"
	OCI           Format = "oci"
	Filesystem    Format = "filesystem"
	RawDisk       Format = "raw-disk"
	Checkpoint    Format = "checkpoint"
	DockerOverlay Format = "docker-overlay-pax"
)

const maxExactBytes = 1<<53 - 1

var (
	ErrUnverifiedReplica = errors.New("native archive replica is unverified")
	ErrUnknownObject     = errors.New("native archive object is outside the replica closure")
	ErrReplicaChanged    = errors.New("native archive replica bytes changed")
	ErrSourcePending     = errors.New("native archive source is pending")
	ErrSourceUnsupported = errors.New("native archive source is unsupported")
	opaqueID             = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$`)
	memberName           = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$`)
	sha256Digest         = regexp.MustCompile(`^sha256:[a-f0-9]{64}$`)
)

// Replica identifies the committed Storage replica and its native readback.
type Replica struct {
	OwnerID     string `json:"ownerId"`
	VersionID   string `json:"versionId"`
	ReplicaID   string `json:"replicaId"`
	StopPointID string `json:"stopPointId"`
	EvidenceID  string `json:"evidenceId"`
	Source      Source `json:"source"`
}

// Request travels over the device management channel as opaque references.
type Request struct {
	OperationID          string                         `json:"operationId"`
	SourceRef            string                         `json:"sourceRef"`
	Replica              Replica                        `json:"replica"`
	DockerImage          *DockerImageSelection          `json:"dockerImage,omitempty"`
	DockerWorkspace      *DockerWorkspaceSelection      `json:"dockerWorkspace,omitempty"`
	DockerBlankWorkspace *DockerBlankWorkspaceSelection `json:"dockerBlankWorkspace,omitempty"`
	VMDisk *VMDiskSelection `json:"vmDisk,omitempty"`
}

// Member locates one portable file or byte range in the provider's protected
// root. RelativePath is local to that root. Name identifies the packaged file.
type Member struct {
	Name          string
	RelativePath  string
	FileSizeBytes int64
	Offset        int64
	SizeBytes     int64
	Digest        string
}

// Readback is supplied by the native provider after verifying the retained
// replica. Root is an open capability for that replica's immutable directory.
type Readback struct {
	Replica  Replica
	Verified bool
	Root     *os.Root
	Format   Format
	Parents  []Replica
	// A self-contained provider export contains its whole disk. The Storage
	// lineage remains recorded independently of the native object dependencies.
	ParentVersionIDs []string
	Members          []Member
	OCIManifest      string
}

// ObjectRef is the device wire representation of contracts/internal.RegistryObjectRef.
type ObjectRef struct {
	Source    Source `json:"source"`
	Digest    string `json:"digest"`
	SizeBytes int64  `json:"sizeBytes"`
}

// Description gives the native recovery manifest and the complete set of blobs
// to the Registry packager. Objects are in dependency order.
type Description struct {
	Manifest       ObjectRef        `json:"manifest"`
	Objects        []ObjectRef      `json:"objects"`
	Manifests      []ManifestObject `json:"manifests"`
	RetainedParent *ObjectRef       `json:"retainedParent,omitempty"`
}

type ManifestObject struct {
	Object    ObjectRef `json:"object"`
	MediaType string    `json:"mediaType"`
}

type nativeManifest struct {
	SchemaVersion    int              `json:"schemaVersion"`
	Format           Format           `json:"format"`
	Parents          []ObjectRef      `json:"parents,omitempty"`
	ParentVersionIDs []string         `json:"parentVersionIds,omitempty"`
	Members          []manifestMember `json:"members"`
	OCIManifest      string           `json:"ociManifest,omitempty"`
}

type manifestMember struct {
	Name          string    `json:"name"`
	Offset        int64     `json:"offset"`
	FileSizeBytes int64     `json:"fileSizeBytes"`
	Object        ObjectRef `json:"object"`
}

type storedBlob struct {
	reader io.ReaderAt
	file   *os.File
	info   os.FileInfo
}

// Package pins open handles through the lifetime of the authorized operation.
type Package struct {
	request     Request
	description Description
	blobs       map[ObjectRef]storedBlob
	ordered     map[ObjectRef]string
	files       []*os.File
	closed      atomic.Bool
}

// Prepare hashes the exact readable byte ranges and builds a closed native
// recovery description from the verified replica and its supplied ancestors.
func Prepare(ctx context.Context, request Request, readbacks []Readback) (*Package, error) {
	if !request.valid() || len(readbacks) == 0 {
		return nil, ErrUnverifiedReplica
	}
	versions := make(map[string]Readback, len(readbacks))
	for _, readback := range readbacks {
		replica := readback.Replica
		if !readback.Verified || !replica.valid() || (replica.OwnerID != request.Replica.OwnerID && replica.Source != Artifact) ||
			readback.Root == nil || !readback.Format.valid() || len(readback.Members) == 0 {
			return nil, ErrUnverifiedReplica
		}
		if _, exists := versions[replica.VersionID]; exists {
			return nil, ErrUnverifiedReplica
		}
		versions[replica.VersionID] = readback
	}
	if request.VMDisk != nil {
        disk, exists := versions[request.Replica.VersionID]
        format := RawDisk
        if request.VMDisk.BackendKind == "hyperv" { format = VHDX }
        if !exists || len(versions) != 1 || disk.Format != format || len(disk.Parents) != 0 ||
            !slices.Equal(disk.ParentVersionIDs, request.VMDisk.ParentVersionIDs) || disk.OCIManifest != "" {
            return nil, ErrUnverifiedReplica
        }
    }
	if versions[request.Replica.VersionID].Replica != request.Replica {
		return nil, ErrUnverifiedReplica
	}
	// A closed traversal validates ancestry before accessing any native files.
	order, err := dependencyOrder(ctx, request.Replica.VersionID, versions)
	if err != nil {
		return nil, err
	}
	pack := &Package{request: request, blobs: make(map[ObjectRef]storedBlob), ordered: make(map[ObjectRef]string)}
	manifests := make(map[string]ObjectRef, len(order))
	for _, version := range order {
		ref, err := pack.addReplica(ctx, versions[version], manifests)
		if err != nil {
			_ = pack.Close()
			return nil, err
		}
		manifests[version] = ref
	}
	pack.description.Manifest = manifests[request.Replica.VersionID]
	return pack, nil
}

func dependencyOrder(ctx context.Context, root string, versions map[string]Readback) ([]string, error) {
	order := make([]string, 0, len(versions))
	seen := make(map[string]bool, len(versions))
	var visit func(string) error
	visit = func(version string) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		if complete, found := seen[version]; found {
			if !complete {
				return ErrUnverifiedReplica
			}
			return nil
		}
		readback, found := versions[version]
		if !found {
			return ErrUnverifiedReplica
		}
		seen[version] = false
		for _, parent := range readback.Parents {
			if versions[parent.VersionID].Replica != parent {
				return ErrUnverifiedReplica
			}
			if err := visit(parent.VersionID); err != nil {
				return err
			}
		}
		seen[version] = true
		order = append(order, version)
		return nil
	}
	if err := visit(root); err != nil {
		return nil, err
	}
	if len(order) != len(versions) {
		return nil, ErrUnverifiedReplica
	}
	return order, nil
}

func (p *Package) addReplica(ctx context.Context, readback Readback, parents map[string]ObjectRef) (ObjectRef, error) {
	manifest := nativeManifest{
		SchemaVersion: 1, Format: readback.Format, OCIManifest: readback.OCIManifest,
		ParentVersionIDs: readback.ParentVersionIDs,
	}
	for _, parent := range readback.Parents {
		manifest.Parents = append(manifest.Parents, parents[parent.VersionID])
	}
	if readback.Format == DockerOverlay {
		workspace := p.request.DockerWorkspace
		if workspace == nil || readback.Replica != p.request.Replica || len(manifest.Parents) != 0 ||
			!slices.Equal(manifest.ParentVersionIDs, []string{workspace.ParentVersionID}) || len(readback.Members) != 1 {
			return ObjectRef{}, ErrUnverifiedReplica
		}
		parent := workspace.ParentRoot
		manifest.Parents = append(manifest.Parents, parent)
		p.description.RetainedParent = &parent
	}
	members := slices.Clone(readback.Members)
	slices.SortFunc(members, func(a, b Member) int { return strings.Compare(a.Name, b.Name) })
	for index, member := range members {
		if !memberName.MatchString(member.Name) || (index > 0 && members[index-1].Name == member.Name) {
			return ObjectRef{}, ErrUnverifiedReplica
		}
		ref, err := p.addMember(ctx, readback.Root, readback.Replica.Source, member)
		if err != nil {
			return ObjectRef{}, err
		}
		manifest.Members = append(manifest.Members, manifestMember{
			Name: member.Name, Offset: member.Offset, FileSizeBytes: member.FileSizeBytes, Object: ref,
		})
	}
	documents, err := p.ociDocuments(ctx, manifest)
	if err != nil {
		return ObjectRef{}, err
	}
	manifestRefs := make(map[ObjectRef]bool, len(documents))
	for _, document := range documents {
		manifestRefs[document.Object] = true
	}
	layers := make([]publishDescriptor, 0, len(manifest.Members))
	for _, member := range manifest.Members {
		if manifestRefs[member.Object] {
			continue
		}
		if err := p.orderObject(member.Object, ""); err != nil {
			return ObjectRef{}, err
		}
		layers = append(layers, descriptionOf(member.Object, "application/octet-stream"))
	}
	for _, document := range documents {
		if err := p.orderObject(document.Object, document.MediaType); err != nil {
			return ObjectRef{}, err
		}
	}
	return p.addManifest(manifest, readback.Replica.Source, layers)
}

func (p *Package) addMember(ctx context.Context, root *os.Root, kind Source, member Member) (ObjectRef, error) {
	if member.Offset < 0 || member.SizeBytes < 0 || member.SizeBytes > maxExactBytes ||
		member.FileSizeBytes > maxExactBytes || member.FileSizeBytes < member.Offset || member.SizeBytes > member.FileSizeBytes-member.Offset ||
		(member.Digest != "" && !sha256Digest.MatchString(member.Digest)) {
		return ObjectRef{}, ErrUnverifiedReplica
	}
	file, stamp, err := openMember(root, member)
	if err != nil {
		return ObjectRef{}, err
	}
	p.files = append(p.files, file)
	reader := io.NewSectionReader(file, member.Offset, member.SizeBytes)
	hash := sha256.New()
	read, err := io.Copy(hash, contextReader{ctx: ctx, reader: reader})
	if canceled := ctx.Err(); canceled != nil {
		return ObjectRef{}, canceled
	}
	digest := digestOf(hash.Sum(nil))
	if err != nil || read != member.SizeBytes || !sameFileVersion(file, stamp) ||
		(member.Digest != "" && digest != member.Digest) {
		return ObjectRef{}, ErrReplicaChanged
	}
	ref := ObjectRef{kind, digest, read}
	p.addBlob(ref, storedBlob{reader: reader, file: file, info: stamp})
	return ref, nil
}

func openMember(root *os.Root, member Member) (*os.File, os.FileInfo, error) {
	name, err := filepath.Localize(member.RelativePath)
	if err != nil || member.RelativePath == "." {
		return nil, nil, ErrUnverifiedReplica
	}
	// The provider owns the protected root. Reject link components as well as
	// relying on Root to confine a racing path lookup.
	for parent := filepath.Dir(name); parent != "."; parent = filepath.Dir(parent) {
		info, err := root.Lstat(parent)
		if err != nil || !info.IsDir() {
			return nil, nil, ErrUnverifiedReplica
		}
	}
	before, err := root.Lstat(name)
	if err != nil || !before.Mode().IsRegular() || before.Size() != member.FileSizeBytes {
		return nil, nil, ErrUnverifiedReplica
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, nil, ErrUnverifiedReplica
	}
	if !sameFileVersion(file, before) {
		_ = file.Close()
		return nil, nil, ErrReplicaChanged
	}
	return file, before, nil
}

func sameFileVersion(file *os.File, before os.FileInfo) bool {
	after, err := file.Stat()
	return err == nil && after.Mode().IsRegular() && os.SameFile(before, after) &&
		after.Size() == before.Size() && after.ModTime().Equal(before.ModTime())
}

func (p *Package) addBlob(ref ObjectRef, blob storedBlob) {
	if _, found := p.blobs[ref]; !found {
		p.blobs[ref] = blob
	}
}

func (p *Package) orderObject(ref ObjectRef, mediaType string) error {
	if known, found := p.ordered[ref]; found {
		if known != mediaType {
			return ErrUnverifiedReplica
		}
		return nil
	}
	p.ordered[ref] = mediaType
	p.description.Objects = append(p.description.Objects, ref)
	if mediaType != "" {
		p.description.Manifests = append(p.description.Manifests, ManifestObject{ref, mediaType})
	}
	return nil
}

func (p *Package) addJSON(source Source, mediaType string, value any) (ObjectRef, error) {
	body, err := json.Marshal(value)
	if err != nil {
		return ObjectRef{}, err
	}
	if mediaType != "" && len(body) > manifestLimit {
		return ObjectRef{}, ErrUnverifiedReplica
	}
	digest := sha256.Sum256(body)
	ref := ObjectRef{source, digestOf(digest[:]), int64(len(body))}
	p.addBlob(ref, storedBlob{reader: bytes.NewReader(body)})
	return ref, p.orderObject(ref, mediaType)
}

func (p *Package) Describe() Description {
	result := p.description
	result.Objects = slices.Clone(p.description.Objects)
	result.Manifests = slices.Clone(p.description.Manifests)
	if result.RetainedParent != nil {
		parent := *result.RetainedParent
		result.RetainedParent = &parent
	}
	return result
}

// WithObject opens only the exact declared content for a bounded read or upload.
func (p *Package) WithObject(ctx context.Context, ref ObjectRef, use func(io.ReaderAt) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	blob, found := p.blobs[ref]
	if !found || p.closed.Load() {
		return ErrUnknownObject
	}
	if blob.file != nil && !sameFileVersion(blob.file, blob.info) {
		return ErrReplicaChanged
	}
	if err := use(&archiveReader{ctx: ctx, pack: p, reader: blob.reader}); err != nil {
		return err
	}
	if p.closed.Load() {
		return ErrUnknownObject
	}
	if blob.file != nil && !sameFileVersion(blob.file, blob.info) {
		return ErrReplicaChanged
	}
	return ctx.Err()
}

type archiveReader struct {
	ctx    context.Context
	pack   *Package
	reader io.ReaderAt
}

func (r *archiveReader) ReadAt(dst []byte, offset int64) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	if r.pack.closed.Load() {
		return 0, ErrUnknownObject
	}
	return r.reader.ReadAt(dst, offset)
}

func (p *Package) Close() error {
	if p.closed.Swap(true) {
		return nil
	}
	var err error
	for _, file := range p.files {
		err = errors.Join(err, file.Close())
	}
	return err
}

func (r Replica) valid() bool {
	return r.Source.valid() && opaqueID.MatchString(r.OwnerID) && opaqueID.MatchString(r.VersionID) &&
		opaqueID.MatchString(r.ReplicaID) && opaqueID.MatchString(r.StopPointID) && opaqueID.MatchString(r.EvidenceID)
}

func (r Request) valid() bool {
	if !opaqueID.MatchString(r.OperationID) || !opaqueID.MatchString(r.SourceRef) || !r.Replica.valid() {
		return false
	}
	switch {
	case r.DockerImage != nil:
		return r.DockerWorkspace == nil && r.DockerBlankWorkspace == nil && r.VMDisk == nil && r.DockerImage.valid(r.Replica)
	case r.DockerWorkspace != nil:
		return r.DockerBlankWorkspace == nil && r.VMDisk == nil && r.DockerWorkspace.valid(r.Replica)
	case r.DockerBlankWorkspace != nil:
		return r.VMDisk == nil && r.DockerBlankWorkspace.valid(r.Replica, r.SourceRef)
	case r.VMDisk != nil:
		return r.VMDisk.valid(r.Replica, r.SourceRef)
	default:
		return true
	}
}

// Matches compares the entire proof as well as the archive task and source.
func (r Request) Matches(other Request) bool { return reflect.DeepEqual(r, other) }

func (s Source) valid() bool { return s == Artifact || s == Delta || s == Snapshot }

func (f Format) valid() bool {
	return f == VHDX || f == OCI || f == Filesystem || f == RawDisk || f == Checkpoint || f == DockerOverlay
}

func digestOf(value []byte) string { return "sha256:" + hex.EncodeToString(value) }

type contextReader struct {
	ctx    context.Context
	reader io.Reader
}

func (r contextReader) Read(dst []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.reader.Read(dst)
}
