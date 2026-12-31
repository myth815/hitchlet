package vm

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

const stageTransferID = "4d72170e-8bf6-4940-9a6c-29dd0cf24b35"

func stageDigest(b []byte) string { return fmt.Sprintf("sha256:%x", sha256.Sum256(b)) }
func stageMember(name, text string) vmStageMember {
	return vmStageMember{Name: name, Digest: stageDigest([]byte(text)), SizeBytes: int64(len(text))}
}
func stageFixture() vmStageCommand {
	service := "service-qa"
	return vmStageCommand{ServiceID: &service, Request: vmStageRequest{
		NativeRuntimeNamespaceID: "61a12495-9c52-4cd5-9939-3278e2cc6a36",
		Selection: vmStageSelection{
			Identity: nativearchive.NativeIdentity{InstallationID: "installation", RuntimeID: "runtime", ConnectionRevision: "revision", AllocationID: "alloc", OperationID: "operation", Generation: 1, ControlVersion: 2, Purpose: "tenant"},
			OwnerID:  "f2ef1268-7730-4ad2-9dc3-36400200c1b2", VersionID: "6af2a69c-23ff-4ea2-98db-facfcec5e135",
			ReplicaID: "e51feb85-2c89-4383-972a-2e68494f3699", SourceReplicaID: "6116df4a-19b9-423a-a14d-1301def7747e",
			Root: nativearchive.ObjectRef{Source: nativearchive.Delta, Digest: stageDigest([]byte("root")), SizeBytes: 4},
			Slot: vmStageSlot{Kind: "system"}, ParentVersionIDs: []string{},
			Members:           []vmStageMember{stageMember("disk.img", "disk data"), stageMember("config.json", "{}")},
			BackingPathDigest: stageDigest([]byte("backing")), Format: "raw-disk",
		},
	}}
}
func TestVMArchiveStageExactAuthenticatedSelection(t *testing.T) {
	c := stageFixture()
	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := parseVMStageCommand(raw, "installation", "tart", false); err != nil || !reflect.DeepEqual(got, c) {
		t.Fatalf("exact stage rejected: %v", err)
	}
	for _, candidate := range []struct {
		data                  []byte
		installation, backend string
		cleanup               bool
	}{
		{raw, "other", "tart", false}, {raw, "installation", "hyperv", false}, {raw, "installation", "tart", true},
		{append(append([]byte{}, raw...), []byte("{}")...), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), ",\"sizeBytes\":9", "", 1)), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), "\"name\":\"disk.img\"", "\"name\":\"../disk.img\"", 1)), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), "\"name\":\"disk.img\"", "\"name\":\"OWNER.JSON\"", 1)), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), "\"name\":\"config.json\"", "\"name\":\"DISK.IMG\"", 1)), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), "\"sizeBytes\":9", "\"unexpected\":9", 1)), "installation", "tart", false},
		{[]byte(strings.Replace(string(raw), "\"kind\":\"system\"", "\"kind\":\"system\",\"slotId\":\"\"", 1)), "installation", "tart", false},
	} {
		if _, err := parseVMStageCommand(candidate.data, candidate.installation, candidate.backend, candidate.cleanup); err == nil {
			t.Fatalf("accepted invalid request: %s", candidate.data)
		}
	}
	c.ServiceID = nil
	cleanup, err := json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = parseVMStageCommand(cleanup, "installation", "tart", true); err != nil {
		t.Fatal(err)
	}
	if _, err = parseVMStageCommand(cleanup, "installation", "tart", false); err == nil {
		t.Fatal("stage without relay capability")
	}
}
func stageFileRoot(t *testing.T, id string) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), id)
	if err := os.Mkdir(p, 0700); err != nil {
		t.Fatal(err)
	}
	return p
}
func relayBytesForTest(content string) vmStageRelay {
	return func(ctx context.Context, output io.ReadWriteCloser) error {
		_, err := io.Copy(output, strings.NewReader(content))
		return err
	}
}
func actualAcceptBody(replicaID string) json.RawMessage {
	return json.RawMessage(fmt.Sprintf(`{"status":"staged","replicaId":%q,"locationRef":"native:example","chargedBytes":11,"evidenceId":"090a6d73-806f-4f8d-9c33-4746bfe8457f","nativeIdentity":%q,"layers":[{"nativeOnly":true}]}`, replicaID, stageDigest([]byte("actual receipt"))))
}
func TestVMArchiveStageReceivesExactMembersAndReplays(t *testing.T) {
	c := stageFixture()
	path := stageFileRoot(t, c.Request.Selection.ReplicaID)
	if err := os.WriteFile(filepath.Join(path, "owner.json"), []byte("provider custody"), 0600); err != nil {
		t.Fatal(err)
	}
	var actions []string
	exchange := func(_ context.Context, request vmStageRequest, kind string) (vmPipeReceipt, error) {
		if !reflect.DeepEqual(request, c.Request) {
			t.Fatal("scope changed")
		}
		actions = append(actions, kind)
		switch kind {
		case "prepare-stage":
			raw, _ := json.Marshal(map[string]string{"root": path, "transferId": stageTransferID})
			return vmPipeReceipt{Status: 200, Body: raw}, nil
		case "accept-stage":
			for _, m := range c.Request.Selection.Members {
				f, err := os.Stat(filepath.Join(path, m.Name))
				if err != nil || f.Size() != m.SizeBytes || f.Mode().Perm()&0200 != 0 {
					t.Fatalf("member unsealed: %v", err)
				}
			}
			return vmPipeReceipt{Status: 200, Body: actualAcceptBody(request.Selection.ReplicaID)}, nil
		}
		t.Fatalf("unexpected provider action %s", kind)
		return vmPipeReceipt{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	r, err := serveVMArchiveStage(ctx, c, false, exchange, relayBytesForTest("disk data{}"))
	if err != nil || r.Status != "staged" || r.ChargedBytes == nil || *r.ChargedBytes != 11 || !bytes.Contains(r.NativeReceipt, []byte("nativeOnly")) {
		t.Fatalf("stage failed: %+v %v", r, err)
	}
	if got, _ := os.ReadFile(filepath.Join(path, "disk.img")); string(got) != "disk data" {
		t.Fatal("wrong disk bytes")
	}
	if got, _ := os.ReadFile(filepath.Join(path, "owner.json")); string(got) != "provider custody" {
		t.Fatal("provider marker overwritten")
	}
	before, _ := os.Stat(filepath.Join(path, "disk.img"))
	if _, err = serveVMArchiveStage(ctx, c, false, exchange, relayBytesForTest("disk data{}")); err != nil {
		t.Fatal(err)
	}
	after, _ := os.Stat(filepath.Join(path, "disk.img"))
	if !os.SameFile(before, after) {
		t.Fatal("exact immutable file replaced on retry")
	}
	if !reflect.DeepEqual(actions, []string{"prepare-stage", "accept-stage", "prepare-stage", "accept-stage"}) {
		t.Fatal(actions)
	}
}
func TestVMArchiveStageRejectsBadStreamAndExistingFileWithoutDestruction(t *testing.T) {
	c := stageFixture()
	rootPath := stageFileRoot(t, c.Request.Selection.ReplicaID)
	root, _, err := openVMStageRoot(rootPath, c.Request.Selection.ReplicaID)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err = receiveVMStage(ctx, c.Request.Selection.Members, root, stageTransferID, relayBytesForTest("disk fail{}")); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("wrong hash: %v", err)
	}
	if _, err = root.Stat("disk.img"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial exclusive member kept")
	}
	if err = receiveVMStage(ctx, c.Request.Selection.Members, root, stageTransferID, relayBytesForTest("disk dat")); !errors.Is(err, errVMStagePending) {
		t.Fatalf("short stream: %v", err)
	}
	if err = os.WriteFile(filepath.Join(rootPath, "disk.img"), []byte("unrelated"), 0600); err != nil {
		t.Fatal(err)
	}
	if err = receiveVMStage(ctx, c.Request.Selection.Members, root, stageTransferID, relayBytesForTest("disk data{}")); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("wrong existing file: %v", err)
	}
	if got, _ := os.ReadFile(filepath.Join(rootPath, "disk.img")); string(got) != "unrelated" {
		t.Fatal("foreign file changed")
	}
	if err = os.Remove(filepath.Join(rootPath, "disk.img")); err != nil {
		t.Fatal(err)
	}
	if err = receiveVMStage(ctx, c.Request.Selection.Members, root, stageTransferID, relayBytesForTest("disk data{}extra")); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("trailing bytes accepted: %v", err)
	}
}
func TestVMArchiveStageRejectsMemberAndRootSymlinks(t *testing.T) {
	c := stageFixture()
	outside := filepath.Join(t.TempDir(), "disk.img")
	if err := os.WriteFile(outside, []byte("disk data"), 0600); err != nil {
		t.Fatal(err)
	}
	path := stageFileRoot(t, c.Request.Selection.ReplicaID)
	if err := os.Symlink(outside, filepath.Join(path, "disk.img")); err != nil {
		t.Skipf("symlink fixture unsupported: %v", err)
	}
	root, _, err := openVMStageRoot(path, c.Request.Selection.ReplicaID)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err = receiveVMStage(ctx, c.Request.Selection.Members, root, stageTransferID, relayBytesForTest("disk data{}")); !errors.Is(err, errVMStageInvalid) {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(outside); string(got) != "disk data" {
		t.Fatal("external target changed")
	}
	link := filepath.Join(t.TempDir(), c.Request.Selection.ReplicaID)
	if err = os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err = openVMStageRoot(link, c.Request.Selection.ReplicaID); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("symlink root accepted: %v", err)
	}
}
func TestVMArchiveStageAlreadyRelinkedDrainsAndCleanupDoesNotTransfer(t *testing.T) {
	c := stageFixture()
	var calls []string
	exchange := func(_ context.Context, r vmStageRequest, kind string) (vmPipeReceipt, error) {
		calls = append(calls, kind)
		switch kind {
		case "prepare-stage", "accept-stage":
			return vmPipeReceipt{Status: 200, Body: actualAcceptBody(r.Selection.ReplicaID)}, nil
		case "release-stage":
			return vmPipeReceipt{Status: 200, Body: json.RawMessage(fmt.Sprintf(`{"kind":"absent","replicaId":%q,"locationRef":"native:example"}`, r.Selection.ReplicaID))}, nil
		}
		return vmPipeReceipt{}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, err := serveVMArchiveStage(ctx, c, false, exchange, relayBytesForTest("disk fail{}")); !errors.Is(err, errVMStageInvalid) {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(calls, []string{"prepare-stage"}) {
		t.Fatal("bad replay reached accept", calls)
	}
	calls = nil
	r, err := serveVMArchiveStage(ctx, c, false, exchange, relayBytesForTest("disk data{}"))
	if err != nil || r.Status != "staged" || !reflect.DeepEqual(calls, []string{"prepare-stage", "accept-stage"}) {
		t.Fatalf("relocated replay rejected %v %v", calls, err)
	}
	c.ServiceID = nil
	calls = nil
	r, err = serveVMArchiveStage(ctx, c, true, exchange, func(context.Context, io.ReadWriteCloser) error { t.Fatal("cleanup opened Registry stream"); return nil })
	if err != nil || r.Status != "absent" || r.EvidenceID != "" || !reflect.DeepEqual(calls, []string{"release-stage"}) {
		t.Fatalf("cleanup proof incorrect %+v %v", r, err)
	}
}
func TestVMArchiveStageCancellationNeverAccepts(t *testing.T) {
	c := stageFixture()
	path := stageFileRoot(t, c.Request.Selection.ReplicaID)
	var calls []string
	exchange := func(_ context.Context, _ vmStageRequest, kind string) (vmPipeReceipt, error) {
		calls = append(calls, kind)
		raw, _ := json.Marshal(map[string]string{"root": path, "transferId": stageTransferID})
		return vmPipeReceipt{Status: 200, Body: raw}, nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	_, err := serveVMArchiveStage(ctx, c, false, exchange, func(ctx context.Context, output io.ReadWriteCloser) error {
		_, _ = output.Write([]byte("disk"))
		<-ctx.Done()
		return ctx.Err()
	})
	if err == nil || !reflect.DeepEqual(calls, []string{"prepare-stage"}) {
		t.Fatalf("canceled stream accepted %+v %v", calls, err)
	}
	if _, err = os.Stat(filepath.Join(path, "disk.img")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("partial unverified member remained")
	}
}

type stageReadFunc func([]byte) (int, error)

func (f stageReadFunc) Read(p []byte) (int, error) { return f(p) }

func TestVMArchiveStageCrashProcess(t *testing.T) {
	path := os.Getenv("HITCHLET_TEST_STAGE_CRASH_ROOT")
	if path == "" {
		return
	}
	root, err := os.OpenRoot(path)
	if err != nil {
		t.Fatal(err)
	}
	read := false
	err = writeVMStageMember(context.Background(), root, stageTransferID, stageMember("disk.img", "disk data"), stageReadFunc(func(p []byte) (int, error) {
		if read {
			os.Exit(71)
		}
		read = true
		return copy(p, "disk"), nil
	}))
	t.Fatalf("child did not exit during receive: %v", err)
}

func TestVMArchiveStageResumesHardExitAndSealedTemp(t *testing.T) {
	path := stageFileRoot(t, stageFixture().Request.Selection.ReplicaID)
	root, err := os.OpenRoot(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	child := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestVMArchiveStageCrashProcess$")
	child.Env = append(os.Environ(), "HITCHLET_TEST_STAGE_CRASH_ROOT="+path)
	var exited *exec.ExitError
	if output, err := child.CombinedOutput(); !errors.As(err, &exited) || exited.ExitCode() != 71 {
		t.Fatalf("crash fixture: %v %s", err, output)
	}
	m := stageMember("disk.img", "disk data")
	pending := vmStagePartialName(stageTransferID, m.Name)
	if got, err := os.ReadFile(filepath.Join(path, pending)); err != nil || string(got) != "disk" {
		t.Fatalf("interrupted temp: %q %v", got, err)
	}
	if _, err := root.Lstat(m.Name); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("partial published: %v", err)
	}
	sealed := stageMember("config.json", "{}")
	sealedPath := filepath.Join(path, vmStagePartialName(stageTransferID, sealed.Name))
	if err := os.WriteFile(sealedPath, []byte("{}"), 0o400); err != nil {
		t.Fatal(err)
	}
	before, err := os.Stat(sealedPath)
	if err != nil {
		t.Fatal(err)
	}
	if err := receiveVMStage(ctx, []vmStageMember{m, sealed}, root, stageTransferID, relayBytesForTest("disk data{}")); err != nil {
		t.Fatal(err)
	}
	after, err := root.Stat(sealed.Name)
	if err != nil || !os.SameFile(before, after) {
		t.Fatalf("sealed temp was not atomically published: %v", err)
	}
	if err := verifyVMStageMember(ctx, root, m); err != nil {
		t.Fatal(err)
	}
	for _, member := range []vmStageMember{m, sealed} {
		if _, err := root.Lstat(vmStagePartialName(stageTransferID, member.Name)); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("private member name survived publication: %v", err)
		}
	}
}

func TestVMArchiveStagePreservesForeignFinalAndRejectsAliasedPartial(t *testing.T) {
	path := stageFileRoot(t, stageFixture().Request.Selection.ReplicaID)
	root, err := os.OpenRoot(path)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	m := stageMember("disk.img", "disk data")
	final := filepath.Join(path, m.Name)
	pending := vmStagePartialName(stageTransferID, m.Name)
	outside := filepath.Join(t.TempDir(), "unrelated")
	if err := os.WriteFile(outside, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(outside, filepath.Join(path, pending)); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := writeVMStageMember(ctx, root, stageTransferID, m, strings.NewReader("disk data")); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("aliased partial accepted: %v", err)
	}
	if got, err := os.ReadFile(outside); err != nil || string(got) != "keep" {
		t.Fatalf("external file changed: %q %v", got, err)
	}
	if err := root.Remove(pending); err != nil {
		t.Fatal(err)
	}
	read := stageReadFunc(func(p []byte) (int, error) {
		if err := os.WriteFile(final, []byte("other data"), 0o600); err != nil {
			t.Fatal(err)
		}
		return copy(p, "disk data"), io.EOF
	})
	if err := writeVMStageMember(ctx, root, stageTransferID, m, read); !errors.Is(err, errVMStageInvalid) {
		t.Fatalf("racing file was accepted: %v", err)
	}
	if got, err := os.ReadFile(final); err != nil || string(got) != "other data" {
		t.Fatalf("racing file changed: %q %v", got, err)
	}
	if _, err := root.Lstat(pending); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("current attempt did not roll back: %v", err)
	}
}
