package docker

import (
	"archive/tar"
	"bytes"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

const (
	dockerArchiveTar    = "image.tar"
	dockerDocumentLimit = 4 * 1024 * 1024
)

type savedDescriptor struct {
	Digest string `json:"digest"`
	Size   *int64 `json:"size"`
}

// Docker's Engine export is a tar containing an OCI layout. Use ranges of the
// private spool file directly, and never extract entries to the filesystem.
func dockerArchiveMembers(file *os.File, length int64, imageID string) ([]nativearchive.Member, string, error) {
	var terminator [1024]byte
	if length < int64(len(terminator)) || length%512 != 0 {
		return nil, "", nativearchive.ErrUnverifiedReplica
	}
	if _, err := file.ReadAt(terminator[:], length-int64(len(terminator))); err != nil ||
		!bytes.Equal(terminator[:], make([]byte, len(terminator))) {
		return nil, "", nativearchive.ErrUnverifiedReplica
	}
	if _, err := file.Seek(0, io.SeekStart); err != nil {
		return nil, "", nativearchive.ErrSourcePending
	}
	stream := tar.NewReader(file)
	blobs := make(map[string]nativearchive.Member)
	var index *nativearchive.Member
	for {
		header, err := stream.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, "", nativearchive.ErrUnverifiedReplica
		}
		if header.Name != "index.json" && (header.Name == "blobs/sha256/" || !strings.HasPrefix(header.Name, "blobs/sha256/")) {
			continue
		}
		offset, err := file.Seek(0, io.SeekCurrent)
		if err != nil || header.Typeflag != tar.TypeReg || header.Size < 0 || header.Size > length-offset {
			return nil, "", nativearchive.ErrUnverifiedReplica
		}
		member := nativearchive.Member{RelativePath: dockerArchiveTar, FileSizeBytes: length, Offset: offset, SizeBytes: header.Size}
		if header.Name == "index.json" {
			if index != nil {
				return nil, "", nativearchive.ErrUnverifiedReplica
			}
			index = &member
			continue
		}
		digest := strings.TrimPrefix(header.Name, "blobs/sha256/")
		_, invalid := hex.DecodeString(digest)
		if invalid != nil || len(digest) != 64 || strings.ToLower(digest) != digest {
			return nil, "", nativearchive.ErrUnverifiedReplica
		}
		member.Name, member.Digest = digest, "sha256:"+digest
		if _, exists := blobs[member.Digest]; exists {
			return nil, "", nativearchive.ErrUnverifiedReplica
		}
		blobs[member.Digest] = member
	}
	if index == nil {
		return nil, "", nativearchive.ErrSourceUnsupported
	}
	var layout struct {
		SchemaVersion int               `json:"schemaVersion"`
		Manifests     []savedDescriptor `json:"manifests"`
	}
	if err := decodeDockerDocument(file, *index, &layout); err != nil || layout.SchemaVersion != 2 || len(layout.Manifests) != 1 {
		return nil, "", nativearchive.ErrUnverifiedReplica
	}
	root := layout.Manifests[0]
	manifestBlob, err := dockerBlob(blobs, root)
	if err != nil {
		return nil, "", err
	}
	var manifest struct {
		SchemaVersion int               `json:"schemaVersion"`
		Config        savedDescriptor   `json:"config"`
		Layers        []savedDescriptor `json:"layers"`
	}
	// Classic stores identify the image by its config; containerd stores may
	// identify the exact selected platform manifest. The single selected member
	// was validated above; neither an index nor an unrelated digest is accepted.
	if err := decodeDockerDocument(file, manifestBlob, &manifest); err != nil ||
		manifest.SchemaVersion != 2 || (manifest.Config.Digest != imageID && root.Digest != imageID) || manifest.Layers == nil {
		return nil, "", nativearchive.ErrUnverifiedReplica
	}
	members := []nativearchive.Member{manifestBlob}
	seen := map[string]bool{root.Digest: true}
	for _, ref := range append([]savedDescriptor{manifest.Config}, manifest.Layers...) {
		blob, err := dockerBlob(blobs, ref)
		if err != nil {
			return nil, "", err
		}
		if !seen[ref.Digest] {
			members = append(members, blob)
			seen[ref.Digest] = true
		}
	}
	return members, root.Digest, nil
}

func dockerBlob(blobs map[string]nativearchive.Member, ref savedDescriptor) (nativearchive.Member, error) {
	member, found := blobs[ref.Digest]
	if !found || ref.Size == nil || *ref.Size != member.SizeBytes {
		return nativearchive.Member{}, nativearchive.ErrUnverifiedReplica
	}
	return member, nil
}

func decodeDockerDocument(file *os.File, member nativearchive.Member, document any) error {
	if member.SizeBytes < 1 || member.SizeBytes > dockerDocumentLimit {
		return nativearchive.ErrUnverifiedReplica
	}
	decoder := json.NewDecoder(io.NewSectionReader(file, member.Offset, member.SizeBytes))
	if err := decoder.Decode(document); err != nil {
		return err
	}
	if !errors.Is(decoder.Decode(new(any)), io.EOF) {
		return nativearchive.ErrUnverifiedReplica
	}
	return nil
}
