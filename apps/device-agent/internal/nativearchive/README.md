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
Engine. It packages the Engine's OCI export as exact ranges of a private file.
This export contains the complete image layer chain and records the Storage
parent version IDs. A command stream closing cancels its read or upload.

Docker overlay workspaces and providers without a native archive resolver
report unavailable. Provider runtime implementations can supply their own
`ArchiveSource` on the existing management session.
