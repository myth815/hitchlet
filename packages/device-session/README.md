# Device session

`processDeviceMessage` checks the expected Device ID on a dialed connection, enrolls or synchronizes against the credential bound in the ledger, and applies the active sampling revision. Both socket directions call this function. The backend transport publishes command availability only after an authenticated hello.

`DeviceConnections` owns the configured destinations by Device ID. It serializes private store writes and switches only the changed target after commit. Reapplying the same address preserves its live connection. A command-bearing inbound hello authenticated by the enrollment ledger withdraws the previous destination. A paired credential can reserve a first enrollment, while the existing bound credential controls recovery. Resource parents and host addresses are independent of the enrollment identity.

The Controller injects a target store and a cancellable transport for one endpoint. The [WebSocket adapter](../../apps/backend/src/entrypoints/device-channel) owns upgrade authentication, frame limits, live control deadlines, backoff and data streams. Its file adapter retains private pairing material. [The node CLI](../../apps/device-agent/README.md) exports the direction selected on the device.

Build with `pnpm --filter @hitchlet/device-session... build`. Run `pnpm --filter @hitchlet/device-session test` for session decisions, concurrent target updates, failed writes and shutdown. The backend channel tests and native loopback acceptance exercise the WebSocket and SQLite adapters.
