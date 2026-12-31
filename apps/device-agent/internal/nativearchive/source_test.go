package nativearchive

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/devicechannel"
)

func TestPrepareNativeRangesIncludesVerifiedParents(t *testing.T) {
	parentData := []byte("sealed ancestor bytes")
	parent := nativeReadback(t, "parent", Artifact, VHDX, parentData)
	parent.Replica.OwnerID = "image-catalog"
	data := []byte("private prefix|native extent|private suffix")
	child := nativeReadback(t, "delta", Delta, VHDX, data)
	const extent = "native extent"
	member := &child.Members[0]
	member.Offset = int64(len("private prefix|"))
	member.SizeBytes = int64(len(extent))
	member.Digest = testDigest([]byte(extent))
	child.Parents = []Replica{parent.Replica}
	pack := preparePackage(t, child, parent)
	description := pack.Describe()
	if len(description.Objects) != 6 || description.Manifest != description.Objects[5] || len(description.Manifests) != 2 {
		t.Fatalf("unexpected native closure: %+v", description)
	}
	var envelope ociManifest
	if err := json.Unmarshal(readBlob(t, pack, description.Manifest), &envelope); err != nil ||
		envelope.Config == nil || envelope.Config.Size == nil || envelope.MediaType != ociImageManifest {
		t.Fatalf("invalid OCI root: %+v, %v", envelope, err)
	}
	var layout nativeManifest
	body := readBlob(t, pack, ObjectRef{Delta, envelope.Config.Digest, *envelope.Config.Size})
	if err := json.Unmarshal(body, &layout); err != nil {
		t.Fatal(err)
	}
	if layout.Format != VHDX || len(layout.Parents) != 1 || layout.Parents[0] != description.Objects[2] ||
		len(layout.Members) != 1 || layout.Members[0].Offset != member.Offset || layout.Members[0].FileSizeBytes != int64(len(data)) {
		t.Fatalf("invalid native layout: %+v", layout)
	}
	if strings.Contains(string(body), member.RelativePath) || strings.Contains(string(body), child.Replica.OwnerID) {
		t.Fatal("manifest exposed protected replica details")
	}
	ref := layout.Members[0].Object
	if ref.Source != Delta || ref.Digest != testDigest([]byte(extent)) || string(readBlob(t, pack, ref)) != extent {
		t.Fatalf("unexpected range descriptor: %+v", ref)
	}
	if string(readBlob(t, pack, description.Objects[0])) != string(parentData) {
		t.Fatal("parent was not included in the closure")
	}
	if err := pack.WithObject(t.Context(), ref, func(reader io.ReaderAt) error {
		dst := make([]byte, 10)
		n, err := reader.ReadAt(dst, int64(len(extent)-2))
		if n != 2 || !errors.Is(err, io.EOF) || string(dst[:n]) != "nt" {
			t.Fatalf("range reader supplied %d bytes beyond its boundary: %q, %v", n, dst[:n], err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	ref.Source = Snapshot
	if err := pack.WithObject(t.Context(), ref, func(io.ReaderAt) error { t.Fatal("read of wrong source"); return nil }); !errors.Is(err, ErrUnknownObject) {
		t.Fatalf("wrong source accepted: %v", err)
	}
	// Readback order has no effect on the native manifest digest.
	other := preparePackage(t, child, parent)
	if other.Describe().Manifest != description.Manifest {
		t.Fatal("native layout digest changed")
	}
}

func TestNativeSourceRejectsIncompleteOrMismatchedReadbacks(t *testing.T) {
	for _, test := range []struct {
		name   string
		change func(*Request, *Readback)
	}{
		{"owner", func(request *Request, _ *Readback) { request.Replica.OwnerID = "another-owner" }},
		{"evidence", func(request *Request, _ *Readback) { request.Replica.EvidenceID = "stale-evidence" }},
		{"source", func(request *Request, _ *Readback) { request.Replica.Source = Snapshot }},
		{"incomplete", func(_ *Request, r *Readback) { r.Verified = false }},
		{"missing parent", func(_ *Request, r *Readback) { r.Parents = []Replica{{VersionID: "missing"}} }},
		{"cyclic parent", func(_ *Request, r *Readback) { r.Parents = []Replica{r.Replica} }},
		{"short readback", func(_ *Request, r *Readback) { r.Members[0].FileSizeBytes++ }},
		{"out of range", func(_ *Request, r *Readback) { r.Members[0].Offset = 1 }},
		{"wrong digest", func(_ *Request, r *Readback) { r.Members[0].Digest = testDigest([]byte("other")) }},
		{"absolute member path", func(_ *Request, r *Readback) { r.Members[0].RelativePath = r.Root.Name() }},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := nativeReadback(t, "replica", Delta, RawDisk, []byte("native data"))
			request := archiveRequest(r)
			test.change(&request, &r)
			pack, err := Prepare(t.Context(), request, []Readback{r})
			if pack != nil || (!errors.Is(err, ErrUnverifiedReplica) && !errors.Is(err, ErrReplicaChanged)) {
				t.Fatalf("accepted invalid readback: %v", err)
			}
		})
	}
	child := nativeReadback(t, "child", Delta, VHDX, []byte("child"))
	parent := nativeReadback(t, "parent", Artifact, VHDX, []byte("parent"))
	child.Parents = []Replica{parent.Replica}
	parent.Replica.OwnerID = "another-owner"
	if pack, err := Prepare(t.Context(), archiveRequest(child), []Readback{parent, child}); pack != nil || !errors.Is(err, ErrUnverifiedReplica) {
		t.Fatalf("accepted foreign ancestor: %v", err)
	}
}

func TestClosingPackageRevokesAnOpenedManifestReader(t *testing.T) {
	r := nativeReadback(t, "replica", Delta, Filesystem, []byte("sealed archive"))
	pack := preparePackage(t, r)
	var held io.ReaderAt
	if err := pack.WithObject(t.Context(), pack.Describe().Manifest, func(reader io.ReaderAt) error {
		held = reader
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if err := pack.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := held.ReadAt(make([]byte, 1), 0); !errors.Is(err, ErrUnknownObject) {
		t.Fatalf("closed operation supplied native manifest bytes: %v", err)
	}
}

func TestNativeSourceRejectsLinksAndChangedFileContent(t *testing.T) {
	r := nativeReadback(t, "replica", Snapshot, Checkpoint, []byte("original bytes"))
	path := filepath.Join(r.Root.Name(), r.Members[0].RelativePath)
	pack := preparePackage(t, r)
	ref := pack.Describe().Objects[0]
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("modified bytes"), 0600); err != nil {
		t.Fatal(err)
	}
	changed := time.Now().Add(time.Hour)
	if err := os.Chtimes(path, changed, changed); err != nil {
		t.Fatal(err)
	}
	if err := pack.WithObject(t.Context(), ref, func(io.ReaderAt) error { t.Fatal("reader opened changed bytes"); return nil }); !errors.Is(err, ErrReplicaChanged) {
		t.Fatalf("changed replica produced %v", err)
	}
	link := filepath.Join(r.Root.Name(), "link")
	if err := os.Symlink(path, link); err != nil {
		t.Skipf("fixture symlink unavailable: %v", err)
	}
	r.Members[0].RelativePath = "link"
	if pack, err := Prepare(t.Context(), archiveRequest(r), []Readback{r}); pack != nil || !errors.Is(err, ErrUnverifiedReplica) {
		t.Fatalf("linked replica was accepted: %v", err)
	}
}

func TestSealedOCIRequiresItsActualManifestClosure(t *testing.T) {
	var layer bytes.Buffer
	tarWriter := tar.NewWriter(&layer)
	const contents = "persistent workspace file\n"
	if err := tarWriter.WriteHeader(&tar.Header{Name: "workspace/work.txt", Mode: 0640, Size: int64(len(contents))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tarWriter.Write([]byte(contents)); err != nil {
		t.Fatal(err)
	}
	if err := tarWriter.Close(); err != nil {
		t.Fatal(err)
	}
	config := []byte(`{"architecture":"amd64","os":"linux","rootfs":{"type":"layers","diff_ids":["` + testDigest(layer.Bytes()) + `"]}}`)
	r := nativeReadback(t, "oci", Delta, OCI, config)
	layerMember := writeMember(t, r.Root, "layer", "store-layer", layer.Bytes())
	configSize, layerSize := int64(len(config)), int64(layer.Len())
	body, err := json.Marshal(ociManifest{
		SchemaVersion: 2,
		MediaType:     ociImageManifest,
		Config:        &ociDescriptor{Digest: testDigest(config), Size: &configSize, MediaType: "application/vnd.oci.image.config.v1+json"},
		Layers:        []ociDescriptor{{Digest: layerMember.Digest, Size: &layerSize, MediaType: "application/vnd.oci.image.layer.v1.tar"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	manifest := writeMember(t, r.Root, "manifest", "store-manifest", body)
	r.Members = append(r.Members, manifest, layerMember)
	r.OCIManifest = manifest.Digest
	pack := preparePackage(t, r)
	if len(pack.Describe().Objects) != 5 || len(pack.Describe().Manifests) != 2 ||
		pack.Describe().Manifests[0].Object.Digest != manifest.Digest ||
		!bytes.Equal(readBlob(t, pack, ObjectRef{Delta, layerMember.Digest, layerSize}), layer.Bytes()) {
		t.Fatal("OCI closure did not preserve its actual layer")
	}
	r.Members = r.Members[:2]
	if pack, err := Prepare(t.Context(), archiveRequest(r), []Readback{r}); pack != nil || !errors.Is(err, ErrUnverifiedReplica) {
		t.Fatalf("accepted a manifest with a missing layer: %v", err)
	}
}

func TestDeviceCommandsBindPreparedOperationAndRejectPaths(t *testing.T) {
	r := nativeReadback(t, "replica", Delta, Filesystem, []byte("sealed archive"))
	pack := preparePackage(t, r)
	request := archiveRequest(r)
	resolverCalls := 0
	released := 0
	resolve := func(context.Context, Request) (*Package, func(), error) {
		resolverCalls++
		return pack, func() { released++ }, nil
	}
	input, err := json.Marshal(archiveCommand{Request: request})
	if err != nil {
		t.Fatal(err)
	}
	reply := serveCommand(t.Context(), devicechannel.Client{}, resolve, describeCommand, input)
	if reply.Status != "described" || reply.Description.Manifest != pack.Describe().Manifest || resolverCalls != 1 || released != 1 {
		t.Fatalf("unexpected native description: %+v", reply)
	}
	request.Replica.OwnerID = "other-owner"
	input, _ = json.Marshal(archiveCommand{Request: request})
	if reply := serveCommand(t.Context(), devicechannel.Client{}, resolve, describeCommand, input); reply.Status != "rejected" {
		t.Fatal("accepted an unauthorized owner")
	}
	withPath := append(bytes.TrimSuffix(input, []byte("}")), []byte(`,"path":"/private/host/file"}`)...)
	if reply := serveCommand(t.Context(), devicechannel.Client{}, resolve, describeCommand, withPath); reply.Status != "rejected" || resolverCalls != 2 {
		t.Fatal("unexpected locator reached the provider resolver")
	}
}

func TestArchiveRegistrationRequiresTheInstalledTLSIdentity(t *testing.T) {
	commands := make(map[string]devicechannel.CommandHandler)
	client := devicechannel.New(url.URL{Scheme: "http", Host: "controller.test"}, "plain-channel")
	Register(client, commands, func(context.Context, Request) (*Package, func(), error) {
		t.Fatal("plain management channel attempted to resolve a disk replica")
		return nil, nil, ErrSourceUnsupported
	})
	if len(commands) != 0 {
		t.Fatal("plain management channel advertised an archive command")
	}
}

func TestDockerOverlayReferencesRetainedParentOutsideUploadGrant(t *testing.T) {
	readback := nativeReadback(t, "workspace-version", Delta, DockerOverlay, []byte("immutable upper archive"))
	readback.ParentVersionIDs = []string{"parent-version"}
	parent := ObjectRef{Source: Artifact, Digest: testDigest([]byte("parent")), SizeBytes: 6}
	request := archiveRequest(readback)
	request.DockerWorkspace = &DockerWorkspaceSelection{
		EngineID: "local-docker", SlotID: "slot", LocationDigest: testDigest([]byte("registered-location")),
		ParentVersionID: "parent-version", ParentRoot: parent,
		ReleaseAuthority: StorageReleaseAuthority{
			BackendKind: "docker", NodeID: "node", NativeRuntimeNamespaceID: "namespace",
			Identity: NativeIdentity{InstallationID: "installation", RuntimeID: "runtime", ConnectionRevision: "revision",
				AllocationID: "allocation", OperationID: "provision", Generation: 1, ControlVersion: 6, Purpose: "tenant"},
			SaveFence: SaveFence{OperationID: "original-save", TicketID: "ticket", LeaseID: "lease",
				AllocationID: "allocation", Generation: 1, ControlVersion: 4},
		},
	}
	pack, err := Prepare(t.Context(), request, []Readback{readback})
	if err != nil {
		t.Fatal(err)
	}
	defer pack.Close()
	description := pack.Describe()
	if description.RetainedParent == nil || *description.RetainedParent != parent || len(description.Objects) != 3 {
		t.Fatalf("incorrect overlay description: %+v", description)
	}
	var wrapper struct{ Config publishDescriptor }
	if err := json.Unmarshal(readBlob(t, pack, description.Manifest), &wrapper); err != nil {
		t.Fatal(err)
	}
	var layout nativeManifest
	if err := json.Unmarshal(readBlob(t, pack, ObjectRef{Delta, wrapper.Config.Digest, wrapper.Config.Size}), &layout); err != nil {
		t.Fatal(err)
	}
	if len(layout.Parents) != 1 || layout.Parents[0] != parent || layout.Format != DockerOverlay {
		t.Fatalf("incorrect overlay recovery layout: %+v", layout)
	}
	if err := pack.WithObject(t.Context(), parent, func(io.ReaderAt) error { return nil }); !errors.Is(err, ErrUnknownObject) {
		t.Fatalf("retained parent was accessible through the child upload grant: %v", err)
	}
	checkpoint := *request.DockerWorkspace
	checkpoint.ParentRoot.Source = Snapshot
	checkRequest := request
	checkRequest.DockerWorkspace = &checkpoint
	if _, err := Prepare(t.Context(), checkRequest, []Readback{readback}); !errors.Is(err, ErrUnverifiedReplica) {
		t.Fatalf("an execution snapshot was accepted as the Workspace parent: %v", err)
	}
	stale := *request.DockerWorkspace
	stale.ReleaseAuthority.Identity.ControlVersion = stale.ReleaseAuthority.SaveFence.ControlVersion - 1
	request.DockerWorkspace = &stale
	if _, err := Prepare(t.Context(), request, []Readback{readback}); !errors.Is(err, ErrUnverifiedReplica) {
		t.Fatalf("older capture was accepted for the original save: %v", err)
	}
}

func nativeReadback(t *testing.T, version string, source Source, format Format, data []byte) Readback {
	t.Helper()
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = root.Close() })
	return Readback{
		Replica: Replica{OwnerID: "consumer-one", VersionID: version, ReplicaID: "replica-" + version,
			StopPointID: "stop-" + version, EvidenceID: "evidence-" + version, Source: source},
		Root: root, Verified: true, Format: format,
		Members: []Member{writeMember(t, root, "disk", "protected-native-file", data)},
	}
}

func writeMember(t *testing.T, root *os.Root, label, name string, data []byte) Member {
	t.Helper()
	if err := os.WriteFile(filepath.Join(root.Name(), name), data, 0400); err != nil {
		t.Fatal(err)
	}
	return Member{Name: label, RelativePath: name, FileSizeBytes: int64(len(data)), SizeBytes: int64(len(data)), Digest: testDigest(data)}
}

func archiveRequest(r Readback) Request {
	return Request{OperationID: "archive-operation", SourceRef: "protected-source", Replica: r.Replica}
}

func preparePackage(t *testing.T, root Readback, parents ...Readback) *Package {
	t.Helper()
	pack, err := Prepare(t.Context(), archiveRequest(root), append(parents, root))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = pack.Close() })
	return pack
}

func readBlob(t *testing.T, pack *Package, object ObjectRef) []byte {
	t.Helper()
	var data []byte
	err := pack.WithObject(t.Context(), object, func(reader io.ReaderAt) error {
		var err error
		data, err = io.ReadAll(io.NewSectionReader(reader, 0, object.SizeBytes))
		return err
	})
	if err != nil || int64(len(data)) != object.SizeBytes || testDigest(data) != object.Digest {
		t.Fatalf("invalid object receipt: %+v: %v", object, err)
	}
	return data
}

func testDigest(data []byte) string {
	digest := sha256.Sum256(data)
	return digestOf(digest[:])
}
