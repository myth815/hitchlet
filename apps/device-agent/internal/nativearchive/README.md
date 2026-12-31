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
