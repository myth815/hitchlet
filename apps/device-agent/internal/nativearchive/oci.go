package nativearchive

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"io"
)

const (
	ociImageManifest   = "application/vnd.oci.image.manifest.v1+json"
	ociImageIndex      = "application/vnd.oci.image.index.v1+json"
	dockerManifest     = "application/vnd.docker.distribution.manifest.v2+json"
	dockerManifestList = "application/vnd.docker.distribution.manifest.list.v2+json"
	nativeArchiveType  = "application/vnd.hitchlet.native-replica.v1+json"
	manifestLimit      = 4 * 1024 * 1024
)

type ociDescriptor struct {
	Digest    string `json:"digest"`
	Size      *int64 `json:"size"`
	MediaType string `json:"mediaType,omitempty"`
}

type ociManifest struct {
	SchemaVersion int             `json:"schemaVersion"`
	MediaType     string          `json:"mediaType,omitempty"`
	Manifests     []ociDescriptor `json:"manifests,omitempty"`
	Config        *ociDescriptor  `json:"config,omitempty"`
	Layers        []ociDescriptor `json:"layers,omitempty"`
	Subject       *ociDescriptor  `json:"subject,omitempty"`
}

type publishDescriptor struct {
	MediaType string `json:"mediaType"`
	Digest    string `json:"digest"`
	Size      int64  `json:"size"`
}

func descriptionOf(ref ObjectRef, mediaType string) publishDescriptor {
	return publishDescriptor{mediaType, ref.Digest, ref.SizeBytes}
}

func (p *Package) addManifest(layout nativeManifest, source Source, layers []publishDescriptor) (ObjectRef, error) {
	config, err := p.addJSON(source, "", layout)
	if err != nil {
		return ObjectRef{}, err
	}
	return p.addJSON(source, ociImageManifest, struct {
		SchemaVersion int                 `json:"schemaVersion"`
		MediaType     string              `json:"mediaType"`
		ArtifactType  string              `json:"artifactType"`
		Config        publishDescriptor   `json:"config"`
		Layers        []publishDescriptor `json:"layers"`
	}{2, ociImageManifest, nativeArchiveType, descriptionOf(config, nativeArchiveType), layers})
}

func (p *Package) ociDocuments(ctx context.Context, input nativeManifest) ([]ManifestObject, error) {
	if input.Format != OCI {
		if input.OCIManifest != "" {
			return nil, ErrUnverifiedReplica
		}
		return nil, nil
	}
	members := make(map[string]ObjectRef, len(input.Members))
	for _, member := range input.Members {
		members[member.Object.Digest] = member.Object
	}
	root, present := members[input.OCIManifest]
	if !present {
		return nil, ErrUnverifiedReplica
	}
	used := make(map[string]bool, len(members))
	visited := make(map[string]string)
	var documents []ManifestObject
	var visit func(ObjectRef, string) error
	follow := func(descriptor ociDescriptor, manifest bool) error {
		ref, exists := members[descriptor.Digest]
		if !exists || descriptor.Size == nil || ref.SizeBytes != *descriptor.Size {
			return ErrUnverifiedReplica
		}
		used[ref.Digest] = true
		if manifest {
			return visit(ref, descriptor.MediaType)
		}
		return nil
	}
	visit = func(ref ObjectRef, expected string) error {
		if known, found := visited[ref.Digest]; found {
			if known == "" || (expected != "" && known != expected) {
				return ErrUnverifiedReplica
			}
			return nil
		}
		visited[ref.Digest] = ""
		used[ref.Digest] = true
		if ref.SizeBytes < 1 || ref.SizeBytes > manifestLimit {
			return ErrUnverifiedReplica
		}
		var manifest ociManifest
		if err := p.WithObject(ctx, ref, func(reader io.ReaderAt) error {
			data, err := io.ReadAll(contextReader{ctx: ctx, reader: io.NewSectionReader(reader, 0, ref.SizeBytes)})
			if err != nil {
				return err
			}
			digest := sha256.Sum256(data)
			if int64(len(data)) != ref.SizeBytes || digestOf(digest[:]) != ref.Digest ||
				json.Unmarshal(data, &manifest) != nil || manifest.SchemaVersion != 2 {
				return ErrUnverifiedReplica
			}
			return nil
		}); err != nil {
			return err
		}
		mediaType := manifest.MediaType
		if mediaType == "" {
			mediaType = expected
		}
		index := manifest.Manifests != nil
		if mediaType == "" {
			mediaType = ociImageManifest
			if index {
				mediaType = ociImageIndex
			}
		}
		if (expected != "" && expected != mediaType) ||
			(index && mediaType != ociImageIndex && mediaType != dockerManifestList) ||
			(!index && mediaType != ociImageManifest && mediaType != dockerManifest) {
			return ErrUnverifiedReplica
		}
		if manifest.Subject != nil {
			if err := follow(*manifest.Subject, true); err != nil {
				return err
			}
		}
		if index {
			if len(manifest.Manifests) == 0 || manifest.Config != nil || manifest.Layers != nil {
				return ErrUnverifiedReplica
			}
			for _, child := range manifest.Manifests {
				if err := follow(child, true); err != nil {
					return err
				}
			}
		} else {
			if manifest.Config == nil || manifest.Layers == nil {
				return ErrUnverifiedReplica
			}
			if err := follow(*manifest.Config, false); err != nil {
				return err
			}
			for _, layer := range manifest.Layers {
				if err := follow(layer, false); err != nil {
					return err
				}
			}
		}
		visited[ref.Digest] = mediaType
		documents = append(documents, ManifestObject{ref, mediaType})
		return nil
	}
	if err := visit(root, ""); err != nil {
		return nil, err
	}
	if len(used) != len(members) {
		return nil, ErrUnverifiedReplica
	}
	return documents, nil
}
