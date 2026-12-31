package docker

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"path"
	"regexp"
	"strings"

	"github.com/hitchlet/hitchlet/device-agent/internal/nativearchive"
)

const (
	stageRequestLimit = 64 * 1024
	stageMaxBytes     = int64(1<<53 - 1)
)

var (
	stageUUID       = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
	stageOpaqueID   = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$")
	stagePathID     = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$")
	stageDigest     = regexp.MustCompile("^sha256:[a-f0-9]{64}$")
	errStageInvalid = errors.New("invalid archive staging identity or content")
)

type archiveStageMember struct {
	Name      string               `json:"name"`
	Source    nativearchive.Source `json:"source"`
	Digest    string               `json:"digest"`
	SizeBytes int64                `json:"sizeBytes"`
	Kind      string               `json:"kind"`
	MediaType string               `json:"mediaType"`
}

type archiveStageRequest struct {
	OwnerID           string                  `json:"ownerId"`
	VersionID         string                  `json:"versionId"`
	ReplicaID         string                  `json:"replicaId"`
	SourceReplicaID   string                  `json:"sourceReplicaId"`
	OperationID       string                  `json:"operationId"`
	InstallationID    string                  `json:"installationId"`
	RuntimeID         string                  `json:"runtimeIdentityId"`
	EngineID          string                  `json:"nativeEngineId"`
	BackingPathDigest string                  `json:"backingPathDigest"`
	Root              nativearchive.ObjectRef `json:"root"`
	ParentVersionIDs  []string                `json:"parentVersionIds"`
	Kind              string                  `json:"kind"`
	SlotID            string                  `json:"slotId"`
	Format            nativearchive.Format    `json:"format"`
	Members           []archiveStageMember    `json:"members"`
}

type archiveStageCommand struct {
	Request   archiveStageRequest `json:"request"`
	ServiceID string              `json:"serviceId,omitempty"`
}

type archiveStageReceipt struct {
	Status         string `json:"status"`
	LocationRef    string `json:"locationRef,omitempty"`
	ChargedBytes   *int64 `json:"chargedBytes,omitempty"`
	EvidenceID     string `json:"evidenceId,omitempty"`
	NativeIdentity string `json:"nativeIdentity,omitempty"`
}

type archiveStageResult struct {
	archiveStageReceipt
	Request *archiveStageRequest `json:"request,omitempty"`
}

type archiveStageMarker struct {
	Request archiveStageRequest `json:"request"`
	Receipt archiveStageReceipt `json:"receipt"`
}

func parseArchiveStage(body []byte, installationID string, cleanup bool) (archiveStageCommand, error) {
	var cmd archiveStageCommand
	d := json.NewDecoder(bytes.NewReader(body))
	d.DisallowUnknownFields()
	if d.Decode(&cmd) != nil || d.Decode(new(any)) != io.EOF || !cmd.Request.valid() || cmd.Request.InstallationID != installationID ||
		(!cleanup && !stageOpaqueID.MatchString(cmd.ServiceID)) || (cleanup && cmd.ServiceID != "") {
		return archiveStageCommand{}, errStageInvalid
	}
	return cmd, nil
}
func (r archiveStageRequest) valid() bool {
	for _, id := range []string{r.OwnerID, r.VersionID, r.ReplicaID, r.SourceReplicaID, r.OperationID, r.SlotID} {
		if !stageUUID.MatchString(id) {
			return false
		}
	}
	if r.ReplicaID == r.SourceReplicaID || !stageOpaqueID.MatchString(r.InstallationID) || !stagePathID.MatchString(r.RuntimeID) || !stageOpaqueID.MatchString(r.EngineID) ||
		!stageDigest.MatchString(r.BackingPathDigest) || r.Kind != "workspace" || r.Format != nativearchive.DockerOverlay ||
		r.Root.Source != nativearchive.Delta || !stageDigest.MatchString(r.Root.Digest) || r.Root.SizeBytes <= 0 || r.Root.SizeBytes > 4*1024*1024 ||
		len(r.ParentVersionIDs) != 1 || !stageUUID.MatchString(r.ParentVersionIDs[0]) || r.ParentVersionIDs[0] == r.VersionID || len(r.Members) != 1 {
		return false
	}
	m := r.Members[0]
	return m.Name == "upper.tar" && m.Source == nativearchive.Delta && m.Kind == "blob" && m.MediaType == "application/octet-stream" &&
		stageDigest.MatchString(m.Digest) && m.SizeBytes > 0 && m.SizeBytes <= stageMaxBytes
}

func stageSHA(text string) string { return fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(text))) }

func stageUpperIdentity(dev, inode uint64) string {
	return stageSHA(fmt.Sprintf("overlay:%d:%d", dev, inode))
}

// Validate the original GNU/PAX archive's effective paths before handing it to
// the existing native GNU tar extractor. The destination is an empty private
// directory; link targets cannot serve as intermediate extraction components.
func validateStageTar(ctx context.Context, input io.Reader) error {
	type member struct {
		kind   byte
		target string
	}
	members := map[string]member{}
	reader := tar.NewReader(input)
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		h, err := reader.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return errStageInvalid
		}
		name, ok := stageTarPath(h.Name)
		if !ok {
			return errStageInvalid
		}
		if _, exists := members[name]; exists {
			return errStageInvalid
		}
		item := member{kind: h.Typeflag}
		switch h.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeRegA, tar.TypeSymlink, tar.TypeFifo:
		case tar.TypeChar:
			if h.Devmajor != 0 || h.Devminor != 0 {
				return errStageInvalid
			}
		case tar.TypeLink:
			target, ok := stageTarPath(h.Linkname)
			if !ok || target == "." || target == name {
				return errStageInvalid
			}
			item.target = target
		default:
			return errStageInvalid
		}
		if name == "." && h.Typeflag != tar.TypeDir {
			return errStageInvalid
		}
		// GNU tar's PAX long/sparse paths must agree with Go's effective header.
		for key, value := range h.PAXRecords {
			switch key {
			case "path", "GNU.sparse.name":
				n, ok := stageTarPath(value)
				if !ok || n != name {
					return errStageInvalid
				}
			case "linkpath":
				if value != h.Linkname {
					return errStageInvalid
				}
			}
			if strings.HasPrefix(key, "SCHILY.xattr.user.overlay.") {
				return errStageInvalid
			}
			if suffix, ok := strings.CutPrefix(key, "SCHILY.xattr.trusted.overlay."); ok && suffix != "opaque" && suffix != "whiteout" {
				return errStageInvalid
			}
		}
		for each := path.Dir(name); each != "." && each != "/"; each = path.Dir(each) {
			if parent, found := members[each]; found && parent.kind != tar.TypeDir {
				return errStageInvalid
			}
		}
		if item.kind == tar.TypeLink {
			target, found := members[item.target]
			if !found || target.kind != tar.TypeReg && target.kind != tar.TypeRegA && target.kind != tar.TypeLink {
				return errStageInvalid
			}
		}
		members[name] = item
	}
	if root, ok := members["."]; !ok || root.kind != tar.TypeDir {
		return errStageInvalid
	}
	// An adversarial archive might list a child before declaring a symlink
	// ancestor. Check the complete set, not only the order of arrival.
	for name := range members {
		for each := path.Dir(name); each != "." && each != "/"; each = path.Dir(each) {
			if parent, found := members[each]; !found || parent.kind != tar.TypeDir {
				return errStageInvalid
			}
		}
	}
	return nil
}
func stageTarPath(value string) (string, bool) {
	if value == "" || strings.HasPrefix(value, "/") || strings.ContainsRune(value, '\x00') {
		return "", false
	}
	value = strings.TrimSuffix(value, "/")
	value = strings.TrimPrefix(value, "./")
	if value == "." {
		return ".", true
	}
	if value == "" {
		return "", false
	}
	for _, v := range strings.Split(value, "/") {
		if v == "" || v == "." || v == ".." {
			return "", false
		}
	}
	return value, true
}

// Receive one finite member over the existing Controller-authorized service;
// the local pipe has no listening socket, and memory is bounded by io.CopyN.
func receiveStageBytes(ctx context.Context, member archiveStageMember, dst io.Writer, relay func(context.Context, io.ReadWriteCloser) error) error {
	read, remote := net.Pipe()
	defer read.Close()
	defer remote.Close()
	result := make(chan error, 1)
	go func() { defer remote.Close(); result <- relay(ctx, remote) }()
	stop := context.AfterFunc(ctx, func() { _ = read.Close(); _ = remote.Close() })
	defer stop()
	hash := sha256.New()
	n, err := io.CopyN(io.MultiWriter(dst, hash), read, member.SizeBytes)
	if err != nil || n != member.SizeBytes {
		_ = read.Close()
		_ = remote.Close()
		<-result
		return nativearchive.ErrSourcePending
	}
	if fmt.Sprintf("sha256:%x", hash.Sum(nil)) != member.Digest {
		_ = read.Close()
		_ = remote.Close()
		<-result
		return errStageInvalid
	}
	var extra [1]byte
	nExtra, tail := read.Read(extra[:])
	if nExtra != 0 {
		_ = read.Close()
		_ = remote.Close()
		<-result
		return errStageInvalid
	}
	if tail != io.EOF {
		_ = read.Close()
		_ = remote.Close()
		<-result
		return nativearchive.ErrSourcePending
	}
	if err := <-result; err != nil {
		return err
	}
	return ctx.Err()
}
