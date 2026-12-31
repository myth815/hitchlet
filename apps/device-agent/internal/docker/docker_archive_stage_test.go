package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

func stageTestRequest() archiveStageRequest {
	return archiveStageRequest{
		OwnerID: "10000000-0000-4000-8000-000000000001", VersionID: "10000000-0000-4000-8000-000000000002",
		ReplicaID: "10000000-0000-4000-8000-000000000003", SourceReplicaID: "10000000-0000-4000-8000-000000000004",
		OperationID: "10000000-0000-4000-8000-000000000005", SlotID: "10000000-0000-4000-8000-000000000006",
		InstallationID: "enrolled-device", RuntimeID: "runtime-identity", EngineID: "sha256:engine", BackingPathDigest: stageSHA("/registered/root"),
		Root:             nativearchive.ObjectRef{Source: nativearchive.Delta, Digest: stageSHA("native-manifest"), SizeBytes: 500},
		ParentVersionIDs: []string{"10000000-0000-4000-8000-000000000007"}, Kind: "workspace", Format: nativearchive.DockerOverlay,
		Members: []archiveStageMember{{Name: "upper.tar", Source: nativearchive.Delta, Digest: stageSHA("source"), SizeBytes: 6, Kind: "blob", MediaType: "application/octet-stream"}},
	}
}
func TestArchiveStageRequestExactScope(t *testing.T) {
	request := stageTestRequest()
	for _, cleanup := range []bool{false, true} {
		cmd := archiveStageCommand{Request: request}
		if !cleanup {
			cmd.ServiceID = "bound-service"
		}
		body, err := json.Marshal(cmd)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := parseArchiveStage(body, request.InstallationID, cleanup); err != nil {
			t.Fatal(err)
		}
		if _, err := parseArchiveStage(body, "another-device", cleanup); err == nil {
			t.Fatal("accepted foreign installation")
		}
		changed := cmd
		changed.Request.ReplicaID = request.SourceReplicaID
		bad, _ := json.Marshal(changed)
		if _, err := parseArchiveStage(bad, request.InstallationID, cleanup); err == nil {
			t.Fatal("accepted staging to source replica")
		}
		changed = cmd
		changed.Request.RuntimeID = "../escape"
		bad, _ = json.Marshal(changed)
		if _, err := parseArchiveStage(bad, request.InstallationID, cleanup); err == nil {
			t.Fatal("accepted unsafe runtime path")
		}
		if _, err := parseArchiveStage(append(body, []byte("{}")...), request.InstallationID, cleanup); err == nil {
			t.Fatal("accepted excess request")
		}
	}
}
func stageTarFixture(t *testing.T, headers ...*tar.Header) []byte {
	t.Helper()
	var buffer bytes.Buffer
	writer := tar.NewWriter(&buffer)
	for _, h := range headers {
		if err := writer.WriteHeader(h); err != nil {
			t.Fatal(err)
		}
		if h.Size > 0 {
			if _, err := writer.Write(bytes.Repeat([]byte{'a'}, int(h.Size))); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}
func TestArchiveStagePortableTarRetainsMetadataAndConfinesPaths(t *testing.T) {
	root := func() *tar.Header { return &tar.Header{Name: ".", Typeflag: tar.TypeDir, Mode: 0755} }
	file := func(name string) *tar.Header {
		return &tar.Header{Name: name, Typeflag: tar.TypeReg, Mode: 0640, Size: 3}
	}
	valid := stageTarFixture(t, root(), &tar.Header{Name: "./dir", Typeflag: tar.TypeDir, Mode: 0700, PAXRecords: map[string]string{"SCHILY.xattr.trusted.overlay.opaque": "y"}},
		file("./dir/source"), &tar.Header{Name: "./dir/hardlink", Typeflag: tar.TypeLink, Linkname: "./dir/source"},
		&tar.Header{Name: "./dir/link", Typeflag: tar.TypeSymlink, Linkname: "/absolute/tenant/path"},
		&tar.Header{Name: "./dir/whiteout", Typeflag: tar.TypeChar, Devmajor: 0, Devminor: 0}, &tar.Header{Name: "./fifo", Typeflag: tar.TypeFifo}, file("./back\\slash"))
	if err := validateStageTar(t.Context(), bytes.NewReader(valid)); err != nil {
		t.Fatal(err)
	}
	cases := [][]*tar.Header{
		{root(), file("../escape")},
		{root(), file("/absolute")},
		{root(), &tar.Header{Name: "./dir", Typeflag: tar.TypeSymlink, Linkname: "../elsewhere"}, file("./dir/escape")},
		{root(), file("./dir/escape"), &tar.Header{Name: "./dir", Typeflag: tar.TypeSymlink, Linkname: "../elsewhere"}},
		{root(), file("./original"), &tar.Header{Name: "./hardlink", Typeflag: tar.TypeLink, Linkname: "../outside"}},
		{root(), &tar.Header{Name: "./device", Typeflag: tar.TypeChar, Devmajor: 1, Devminor: 3}},
		{root(), &tar.Header{Name: "./unsupported", Typeflag: tar.TypeDir, PAXRecords: map[string]string{"SCHILY.xattr.trusted.overlay.redirect": "../elsewhere"}}},
		{root(), file("./duplicate"), file("./duplicate")},
	}
	for i, items := range cases {
		t.Run(string(rune('A'+i)), func(t *testing.T) {
			data := stageTarFixture(t, items...)
			if err := validateStageTar(t.Context(), bytes.NewReader(data)); err == nil {
				t.Fatal("accepted invalid tar")
			}
		})
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := validateStageTar(ctx, strings.NewReader(string(valid))); err == nil {
		t.Fatal("ignored cancellation")
	}
}

func TestReceiveStageBytesRequiresExactLengthHashAndCleanClose(t *testing.T) {
	for _, c := range []struct {
		name, content, digest string
		size                  int64
		pass                  bool
	}{
		{"exact", "abc", stageSHA("abc"), 3, true},
		{"truncated", "ab", stageSHA("abc"), 3, false},
		{"excess", "abcd", stageSHA("abc"), 3, false},
		{"corrupt", "abd", stageSHA("abc"), 3, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			var out bytes.Buffer
			member := archiveStageMember{Digest: c.digest, SizeBytes: c.size}
			err := receiveStageBytes(t.Context(), member, &out, func(_ context.Context, rw io.ReadWriteCloser) error {
				defer rw.Close()
				_, err := io.WriteString(rw, c.content)
				return err
			})
			if (err == nil) != c.pass {
				t.Fatalf("pass=%v err=%v", c.pass, err)
			}
			if c.pass && out.String() != c.content {
				t.Fatal("wrong staged bytes")
			}
		})
	}
}
