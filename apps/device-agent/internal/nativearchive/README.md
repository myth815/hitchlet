# Native archive source

The native integrator maps an authorized archive operation and the selected
Storage replica to `Request`. After verifying the stopped replica, the provider
supplies `Readback` through `Prepare`. Each member identifies a logical name and
the exact file length and range inside the provider's protected `os.Root`.
`Parents` identifies each verified native ancestor by its exact replica and
evidence. A shared artifact ancestor must match that same declared identity.

The provider keeps the prepared package for the operation and supplies it
through `Register(client, commands, resolve)`. `Close` revokes its readers.
`archive.describe` returns the ordered closure and exact media type of each OCI
document. `archive.upload` uses the operation-bound Relay grant to send the
selected range or generated document. Both commands carry opaque references.

The Controller uses `DeviceNativeArchiveSource` with `RegistryArchiveTransfer`.
A co-located source can supply `openDirect` and the same verified object plan.
Inject the Registry owner's `registryPinTag` helper. The transfer installs each
OCI manifest through the Distribution manifest endpoint and reads it back by
pin and digest. The `application/vnd.hitchlet.native-replica.v1+json` config
records member extents, the original OCI manifest where applicable, and exact
parent manifest references at their logical Registry sources. Registry and
Storage use the returned closure for their replica verification and retention.

The Linux device service registers both commands when its management channel
uses the installed TLS identity. For a Docker system disk, the Controller's
`dockerImageArchiveSelection` joins the selected local replica, original save,
return confirmation and enrolled Engine. Pass that selection to
`DeviceNativeArchiveSource`. The device derives the capture pin from the replica
ID and reads the provision labels, image ID and size on the registered local
Engine. The saved version's logical size is the expected Engine image size.
It packages the Engine's OCI export as exact ranges of a private file.
This export contains the complete image layer chain and records the Storage
parent version IDs. The kept system layer and the Workspace layer use the
Registry `delta` source. `snapshot` is reserved for retained execution state
and `artifact` for complete source artifacts.

Docker export can re-encode the original OCI manifest and layers. After both
Registry closures have been verified, the archive worker can call
`verifyDockerSystemArchiveLineage` with the admitted image digest, its Storage
version, the authenticated device plan and the verified target replica. If the
source is an index, use the platform manifest selected for the original image.
The verifier reads the original manifest and config by digest, checks the
saved config against the pinned native image, and compares the ordered DiffID
prefix. Storage can retain the original artifact source and the replacement
archive as separate references. The verified replacement contains the complete
saved image, including its writable-layer changes.

Recovery may capture under a higher control version than the original save
fence. The original save and stop evidence stay bound to the durable replica.
The Controller selects the current authenticated enrollment for that same
Runtime revision. A command stream closing cancels its read or upload, and
a new management session obtains its own description.

For Docker Workspaces, pass the selection and retained parent returned by
`dockerWorkspaceArchiveSelection` to `DeviceNativeArchiveSource`. The adapter
uses the original save's slot receipt and the verified Registry closure of the
immediate parent version at the selected target. The device opens the upper
layer on the registered local backing and confirms the original stop marker.
Registry transfer checks that the retained parent and its objects are still
present at that target before it uploads the Workspace delta.

A first save can reference an owner-scoped `blank:workspace` seed in Storage.
The native capturer records `blankSeed` in the child's protected `owner.json`
after checking the original lower. The witness carries `ownerId`, `versionId`,
`replicaId`, `slotId` and the local `relativeDir` below the approved backing.
The device checks the witness against the original stop marker and confirms the
protected lower is empty. A missing seed or native witness leaves the job pending.

Select the seed with `dockerBlankWorkspaceParentSelection`. Its source ref is
the Storage seed replica ID. The device produces a deterministic `filesystem`
archive in the `artifact` source. The archive worker publishes it via the usual
transfer, then uses its Registry verification port for the reserved target
replica. `verifiedDockerBlankWorkspaceParent` binds that exact publication to
the owner, seed version and slot for the child's selection. The blank archive's
bytes can deduplicate and the verified source binding remains owner-scoped.

The `docker-overlay-pax` native format carries a sparse GNU PAX archive of the
upper layer, including native whiteouts, opacity, links, ownership, permissions
and extended attributes. A cold restore places the verified archive into a
fresh private upper directory using GNU tar's numeric-owner, permissions,
xattr and ACL support. OverlayFS uses the verified parent as its lower layer.
The cold mount builds fresh overlay UUID and inode identity. The source
requires access to trusted OverlayFS attributes. User-namespace overlay,
redirect, metadata-only copy-up and unsupported native providers report
unavailable. Provider runtimes can supply their own `ArchiveSource` on the
management session.
