package nativearchive

import "regexp"

// SaveFence is the original Storage save. Its operation is independent of the
// provision identity, the subsequent cleanup, and the archive upload task.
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

var dockerReplicaID = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,95}$`)

func (selection DockerImageSelection) valid(replica Replica) bool {
	authority := selection.ReleaseAuthority
	identity, fence := authority.Identity, authority.SaveFence
	if replica.Source != Snapshot || !dockerReplicaID.MatchString(replica.ReplicaID) ||
		!sha256Digest.MatchString(selection.ImageID) || selection.ImageBytes < 0 || selection.ImageBytes > maxExactBytes ||
		authority.BackendKind != "docker" || identity.Purpose != "tenant" ||
		identity.AllocationID != fence.AllocationID || identity.Generation != fence.Generation ||
		identity.Generation <= 0 || identity.Generation > maxExactBytes || identity.ControlVersion <= 0 ||
		fence.ControlVersion < identity.ControlVersion || fence.ControlVersion > maxExactBytes || selection.ParentVersionIDs == nil {
		return false
	}
	for _, id := range []string{selection.EngineID, authority.NodeID, authority.NativeRuntimeNamespaceID,
		identity.InstallationID, identity.RuntimeID, identity.ConnectionRevision, identity.OperationID,
		fence.OperationID, fence.TicketID, fence.LeaseID, fence.AllocationID} {
		if !opaqueID.MatchString(id) {
			return false
		}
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
