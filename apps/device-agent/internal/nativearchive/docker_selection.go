package nativearchive

import "regexp"

// SaveFence identifies the original save. Recovery may finish that save with
// a higher capture control version. The original fence remains unchanged.
type SaveFence struct {
	OperationID    string `json:"operationId"`
	TicketID       string `json:"ticketId"`
	LeaseID        string `json:"leaseId"`
	AllocationID   string `json:"allocationId"`
	Generation     int64  `json:"generation"`
	ControlVersion int64  `json:"controlVersion"`
}

type StorageReleaseAuthority struct {
	BackendKind              string         `json:"backendKind"`
	NodeID                   string         `json:"nodeId"`
	NativeRuntimeNamespaceID string         `json:"nativeRuntimeNamespaceId"`
	Identity                 NativeIdentity `json:"identity"`
	SaveFence                SaveFence      `json:"saveFence"`
}

type NativeIdentity struct {
	InstallationID     string `json:"installationId"`
	RuntimeID          string `json:"runtimeIdentityId"`
	ConnectionRevision string `json:"connectionRevisionId"`
	AllocationID       string `json:"allocationId"`
	OperationID        string `json:"operationId"`
	Generation         int64  `json:"generation"`
	ControlVersion     int64  `json:"controlVersion"`
	Purpose            string `json:"purpose"`
}

// DockerImageSelection carries a confirmed save and an expected Engine image.
// All paths and the Engine socket are selected at the device.
type DockerImageSelection struct {
	EngineID         string                  `json:"engineId"`
	ImageID          string                  `json:"imageId"`
	ImageBytes       int64                   `json:"imageBytes"`
	ReleaseAuthority StorageReleaseAuthority `json:"releaseAuthority"`
	ParentVersionIDs []string                `json:"parentVersionIds"`
}

// DockerWorkspaceSelection identifies one sealed OverlayFS upper layer and the
// already retained lower version. LocationDigest is the hash of the Storage
// location. The device derives the actual path from its registered backing.
type DockerWorkspaceSelection struct {
	EngineID         string                  `json:"engineId"`
	SlotID           string                  `json:"slotId"`
	LocationDigest   string                  `json:"locationDigest"`
	ParentVersionID  string                  `json:"parentVersionId"`
	ParentRoot       ObjectRef               `json:"parentRoot"`
	ReleaseAuthority StorageReleaseAuthority `json:"releaseAuthority"`
}

// DockerBlankWorkspaceSelection archives the registered seed of a first save.
// The child capture anchors the seed to the original stopped workspace slot.
type DockerBlankWorkspaceSelection struct {
	EngineID         string                  `json:"engineId"`
	SlotID           string                  `json:"slotId"`
	LocationDigest   string                  `json:"locationDigest"`
	Child            Replica                 `json:"child"`
	ReleaseAuthority StorageReleaseAuthority `json:"releaseAuthority"`
}

var dockerReplicaID = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,95}$`)

func (selection DockerImageSelection) valid(replica Replica) bool {
	if replica.Source != Delta || !dockerReplicaID.MatchString(replica.ReplicaID) ||
		!sha256Digest.MatchString(selection.ImageID) || selection.ImageBytes < 0 || selection.ImageBytes > maxExactBytes ||
		selection.ParentVersionIDs == nil || !selection.ReleaseAuthority.valid(selection.EngineID) {
		return false
	}
	seen := make(map[string]bool, len(selection.ParentVersionIDs))
	for _, parent := range selection.ParentVersionIDs {
		if !opaqueID.MatchString(parent) || parent == replica.VersionID || seen[parent] {
			return false
		}
		seen[parent] = true
	}
	return true
}

func (selection DockerWorkspaceSelection) valid(replica Replica) bool {
	parent := selection.ParentRoot
	return replica.Source == Delta && dockerReplicaID.MatchString(replica.ReplicaID) &&
		opaqueID.MatchString(selection.SlotID) && opaqueID.MatchString(selection.ParentVersionID) &&
		selection.ParentVersionID != replica.VersionID && sha256Digest.MatchString(selection.LocationDigest) &&
		(parent.Source == Artifact || parent.Source == Delta) && sha256Digest.MatchString(parent.Digest) && parent.SizeBytes > 0 &&
		parent.SizeBytes <= manifestLimit && selection.ReleaseAuthority.valid(selection.EngineID)
}

func (selection DockerBlankWorkspaceSelection) valid(replica Replica, sourceRef string) bool {
	child := selection.Child
	return replica.Source == Artifact && replica.ReplicaID == sourceRef && replica.EvidenceID == sourceRef && replica.OwnerID == child.OwnerID &&
		replica.VersionID != child.VersionID && replica.ReplicaID != child.ReplicaID && replica.StopPointID == child.StopPointID &&
		child.valid() && child.Source == Delta && dockerReplicaID.MatchString(child.ReplicaID) &&
		opaqueID.MatchString(selection.SlotID) && sha256Digest.MatchString(selection.LocationDigest) &&
		selection.ReleaseAuthority.valid(selection.EngineID)
}

func (authority StorageReleaseAuthority) valid(engineID string) bool {
	if authority.BackendKind != "docker" {
		return false
	}
	return authority.validFor("docker", engineID)
}

func (authority StorageReleaseAuthority) validFor(backend, engineID string) bool {
	capture, fence := authority.Identity, authority.SaveFence
	if authority.BackendKind != backend || capture.Purpose != "tenant" ||
		capture.AllocationID != fence.AllocationID || capture.Generation != fence.Generation ||
		capture.Generation <= 0 || capture.Generation > maxExactBytes || fence.ControlVersion <= 0 ||
		capture.ControlVersion < fence.ControlVersion || capture.ControlVersion > maxExactBytes {
		return false
	}
	for _, id := range []string{engineID, authority.NodeID, authority.NativeRuntimeNamespaceID,
		capture.InstallationID, capture.RuntimeID, capture.ConnectionRevision, capture.OperationID,
		fence.OperationID, fence.TicketID, fence.LeaseID, fence.AllocationID} {
		if !opaqueID.MatchString(id) {
			return false
		}
	}
	return true
}
