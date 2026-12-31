package nativearchive

import "strings"

// VMDiskSelection references only an immutable retained native replica. The
// provider, not the Controller, resolves its protected local files.
type VMDiskSelection struct {
	BackendKind      string                  `json:"backendKind"`
	LocationRef      string                  `json:"locationRef"`
	ReleaseAuthority StorageReleaseAuthority `json:"releaseAuthority"`
	Slot             VMDiskSlot              `json:"slot"`
	ParentVersionIDs []string                `json:"parentVersionIds"`
}
type VMDiskSlot struct {
	Kind   string `json:"kind"`
	SlotID string `json:"slotId,omitempty"`
}

func (selection VMDiskSelection) valid(replica Replica, sourceRef string) bool {
	if selection.BackendKind != "tart" && selection.BackendKind != "hyperv" ||
		replica.Source != Delta || sourceRef != replica.ReplicaID ||
		len(selection.LocationRef) == 0 || len(selection.LocationRef) > 4096 ||
		strings.ContainsAny(selection.LocationRef, "\x00\r\n") ||
		!selection.ReleaseAuthority.validFor(selection.BackendKind, selection.ReleaseAuthority.NativeRuntimeNamespaceID) ||
		selection.ParentVersionIDs == nil {
		return false
	}
	if !(selection.Slot.Kind == "system" && selection.Slot.SlotID == "" ||
		selection.Slot.Kind == "workspace" && opaqueID.MatchString(selection.Slot.SlotID)) {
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
