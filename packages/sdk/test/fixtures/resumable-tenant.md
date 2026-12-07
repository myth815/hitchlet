# Legacy Simulator recovery fixture

## In-process legacy Simulator regression

The ordinary controller exposes the current consumer API. The old manual
protocol is registered by the backend's private test fixture. The regression
opens that fixture on loopback, invokes the CLI in subprocesses, and removes its
temporary ledger and state.

After building the SDK and backend, the fixture can be run with:

```sh
pnpm --filter @hitchlet/backend exec vitest run test/sdk-example.test.ts
```

The fixture injects its own origin, consumer credential and temporary state
directory. The descriptions below explain the fixture's original protocol; they
require that fixture. Use the [current SDK workflow](../../README.md) for a normally
started controller.

Inspect the authorized catalog and choose the exact existing version and
network profile, and (optionally) guest OS, architecture, node override and storage profile/subpath/mode. Use the IDs returned
by `catalog`; do not guess IDs. A preview stores the request and one generated
idempotency key for platform placement (an explicit `--node` override must be eligible):

```sh
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs preview \
  --version VERSION_ID --network NETWORK_PROFILE_ID
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs acquire-or-resume
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs status
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs wait-ready
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs claim
```

An optional authorized storage request uses the fixed guest mount path
`/workspace/data`:

```sh
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs preview \
  --version VERSION_ID --network NETWORK_PROFILE_ID \
  --storage STORAGE_PROFILE_ID --subpath AUTHORIZED_RELATIVE_SUBPATH --mode RO
```

`--guest-os linux|macos|windows`, `--architecture arm64|amd64` and `--kind container|vm` are independent environment requirements. By default the platform chooses a node/provider. `--node ID` is an optional placement override. Unsupported preview (`availability=unsupported`) must be corrected; a compatible but temporarily unavailable environment can queue. The CLI does not start a VM by itself.

The optional `--cpu-millis`, `--memory-mib`, `--scratch-mib`,
`--lease-seconds` and `--max-lifetime-seconds` flags preserve explicit consumer
requirements. Without them, the existing catalog-minimum and server lease defaults
remain. Values are not silently reduced to quotas or image minimums; preview and
admission explain whether the request can be met. For the verified macOS ARM
candidate use `--kind vm --guest-os macos --architecture arm64 --cpu-millis 4000
--memory-mib 8192 --scratch-mib 0`. Current catalog IDs are required.

`status` and `wait-ready` include actual placement, the accepted resource contract
and network mode. Placement OS/architecture come from the server; the resource
contract is not a fresh physical measurement. An older server may omit the OS.
Do not infer it from its host. In particular, the existing `0039abe` Docker server
does not accept the new `guestOs` request field; use a matching candidate server
and paired SDK/contracts when selecting guest OS explicitly.

`preview` reports feasibility only; it does not guarantee capacity. If an Acquire
response is lost, restart the command. The saved `PreparedTicketCommand` and its
original key are resumed; the example will not make a second logical Acquire.
For a pending or unknown renewal, `status` leaves the original prepared command
and confirmed expiry in the state file. Run `resume` explicitly to query/replay
that same proposal. Only a confirmed SDK receipt advances
`lastConfirmedLeaseExpiresAt`. If the SDK reports a renewal error, the example
checks the owner-visible renewal record before recording a rejected or cancelled
decision. It moves the original command and key to a durable decision record,
clears the now-resolved prepared command, and leaves the confirmed expiry
unchanged. It does not replay a recorded final decision. You can then use the
same CLI's normal output-confirmation and release workflow. `resume` after that
queries the Ticket and reports the final decision without sending another
renewal.

If an access, renewal, release, or cancel command remains prepared after its
Ticket has already reached `released` through the owner workflow, `resume` first
queries that same Ticket. It archives and clears the command only when the
authenticated owner query returns the matching released Ticket. A failed or
unknown read leaves the prepared command untouched; `acquire` is never started
automatically. Once cleared, an explicit `preview` can begin another lifecycle.

To abandon the original task, run `node --import tsx resumable-tenant.mjs cancel --reason
"test no longer needed"`. Cancellation can terminate work without saving its
output; it does not claim output confirmation. The example persists the cancel
command and waits for the released state before reporting cleanup. If access or
renewal is still unknown on the same Ticket, cancellation atomically preserves
that command as superseded/unknown and proceeds; a lost cancellation response is
recovered with `resume`, never another Acquire. A prior release/cancel intent is
resumed unchanged. A missing/uncertain Ticket identity must first be recovered.

Renew well before the saved confirmed expiry, leaving enough time for network
retries and any pending server-side renewal decision. For example, after the
initial claim is confirmed:

```sh
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs renew 1200
```

The requested duration is not an extension until the SDK returns a confirmed
receipt. If the result is pending or unknown, use `resume`; do not wait until the
old confirmed deadline to begin recovery.

`access-with-adapter` in `SIMULATOR_ONLY` mode passes the sentinel grant to an
in-memory callback and reports that no network connection or host-key verification
occurred. The standalone reference SSH adapter can be used by a consumer that already has
an access grant from the current API. The legacy CLI's adapter contract is retained
for understanding the historical receipt and its input verification.

The adapter module must default-export an async function receiving
`{ grant, verifyServerHostKey, confirmedExpiresAt }`. Before access is handed off,
the example requires both the last confirmed lease deadline and the API grant
deadline to be valid, and requires the grant deadline not to exceed the confirmed
lease deadline. The adapter must stop use by `confirmedExpiresAt`; the consumer
owns any explicit renewal or stopping decision. No background renewal is started.
The adapter owns the connection and must call
`verifyServerHostKey(rawPublicKeyBlob)` from its SSH library's server host-key
verification callback before accepting the connection. The helper computes the
OpenSSH `SHA256:` fingerprint from those raw key bytes and compares it exactly to
the API-provided `grant.access.hostKeyFingerprint`; a missing/malformed API
fingerprint or mismatch fails closed. The adapter is trusted consumer code. Access
materials are held in memory for the callback, never printed or written to state.
The reusable reference adapter is a separate file and does not import or add an
SSH dependency to the SDK.

### Optional ssh2 reference adapter

`ssh-access-adapter.mjs` exports `createSshAdapter({ Client, readyTimeoutMs,
commandTimeoutMs })`. The consumer's wrapper supplies its existing `ssh2` client
constructor and default-exports the returned callback:

```js
import { Client } from "ssh2";
import { createSshAdapter } from "./ssh-access-adapter.mjs";

export default createSshAdapter({
  Client,
  readyTimeoutMs: 10_000,
  commandTimeoutMs: 10_000,
});
```

Place that wrapper beside a copy of `ssh-access-adapter.mjs` in the consumer's
adapter directory so the relative import resolves there. The `ssh2` dependency
must be provided by the consumer project containing the wrapper; the SDK and
controller do not supply it. If the reference adapter is kept elsewhere, change
the wrapper import to a path that resolves from the wrapper module. Pass the wrapper the access material obtained through the current SDK capability.

The factory accepts only `ssh` grants with `ephemeral_private_key` authentication.
It passes the grant's host, port, username, and private-key string to `ssh2`,
provides the raw-key verifier callback without `hostHash`, and runs only the fixed
read-only identity probe `id -un && id -u && id -g`. Its result contains only
`probe`, numeric `uid` and `gid`; it does not require Node (or another workload runtime)
in the tenant. A Node consumer process can connect to a Go, Python or other compatible
SSH image. Consumers that used the old example result's `nodeVersion` must check their
selected workload toolchain separately; this is an example summary, not a change to
the public SDK or Ticket DTO. On completion, timeout, or the earlier
confirmed lease/access deadline, it closes the local channel and calls the
client's protocol `end()` followed by socket `destroy()`. That does not kill
remote work or provide strict offline enforcement. In addition to the controlled
fake `Client` tests, the earlier Node-probe version of this factory completed a
real API-fingerprint-verified SSH probe through the public SDK/CLI on the isolated Studio stack on 2026-11-02. The
single Ticket was released with verified cleanup. See the
[exact environment, receipt, and limits](../../../docs/STUDIO-SSH-ADAPTER-REAL-2026-11-02.md).
The language-independent identity probe has controlled regression evidence; it has
not been rerun on a real stack. The repeatable Simulator workflow remains synthetic;
its results do not replace
the separate real-connection evidence or establish other platforms as tested.

Run the focused adapter tests with:

```sh
pnpm --filter @hitchlet/sdk exec vitest run test/ssh-access-adapter.test.ts
```

These tests use a controlled fake `Client`; they do not open a network connection
or authenticate to an SSH server.

## Persisted state and recovery boundary

Set `HITCHLET_DEMO_STATE_DIR` to a dedicated absolute directory. The example
creates it with mode `0700` or requires an existing directory already have that
mode, creates the state file and exclusive process lock with mode `0600`, fsyncs
and atomically renames each update. Only one process may
use a state directory at a time. If a process is killed while holding the lock,
first verify it has exited, then remove `.tenant-state.lock` manually. The state
contains the request, prepared command, the latest owner-verified terminal
decision (and a replaced prior decision), Ticket ID, last confirmed lease expiry,
and an explicit output-saved confirmation.
The bearer token, access grant,
passwords, private keys and other authentication materials are never persisted or
logged. Supply the token through the environment on each invocation.
The mode-bit protection described here targets POSIX-like systems.

State is bound to the normalized API origin and authenticated
`session.me().consumerId`. Resume with the same consumer identity; bearer rotation
for that consumer is allowed. This prevents replaying a prepared command under a
different tenant identity where the server's idempotency scope could differ.

After the tenant has saved its intended output, explicitly confirm that fact and
release:

```sh
node --import tsx packages/sdk/test/fixtures/resumable-tenant.mjs confirm-output-and-release --output-saved
```

Without `--output-saved`, the example refuses to release. The confirmation is a
human assertion; this sample neither checks output content nor guarantees
application-level or atomic output publication. It waits for the SDK's
`waitUntilReleased` confirmation before reporting cleanup complete. If release or
cleanup is still pending, keep the saved prepared command and explicitly run
`resume`; do not make a new release command while the original is unresolved.

## Operational limits

- A previous Studio experiment deployment used an explicitly configured Host
  with partial observations, a finite attended budget, and a visible 90%
  admission threshold. Those are prior Studio experiment observations, not
  properties established by this tutorial's Simulator fixture and not a
  recommendation to change a real machine's defaults. The repeatable fixture
  uses `init-simulator` synthetic observations; it does not prove live Host
  admission or an SSH connection.
- Host memory availability is an available-derived estimate (for example,
  `MemAvailable` on Linux or the OS-provided available-memory value), not a
  comprehensive Activity Monitor or PSI pressure score. The availability
  estimate and partial Host admission evidence refer to the prior Studio
  experiment. Linux/Windows native availability handling has only
  synthetic-input validation; this sample does not claim a real Windows
  integration test.
- The current Portainer Runtime has no strict offline lease guard: a controller
  outage does not guarantee that a running container stops. After connectivity
  returns, the coordinator checks cleanup; a Claim remains held until cleanup is
  confirmed. Consumers must stop use no later than the **last confirmed** lease
  expiry even if a container still appears to be running or the API is
  unreachable. A pending renewal does not extend that deadline.
- The adapter and tenant application own business correctness and output
  durability. The SDK's ready/confirmed/cleanup states describe platform
  lifecycle boundaries, not successful application work.

The regression supplies a loopback Simulator origin and does not provision
Colima, Docker, or services.

## Historical macOS ARM CLI evidence

See [VM CLI test recipe](../../../docs/VM-CLI-TEST-RECIPE.md) for the fixed Vesta
source, consumer-owned SSH/SFTP commands, tool versions, result manifest and
cleanup procedure. The reference SSH adapter remains a read-only identity probe, not a test
runner. The blocking adapter holds this CLI's state lock; do not run another
same-state process expecting it to renew the lease concurrently. The current Hitchlet consumer API handles renewal within the accepted preferences;
applications can read the confirmed expiry from the original Ticket.

The new parameter/cancellation behaviour is tested with an isolated Simulator;
the recorded macOS ARM and Ubuntu Linux ARM real VM results are reused rather
than rerun. See the separate
[Linux ARM acceptance](../../../docs/TART-LINUX-ARM-ACCEPTANCE-2026-11-03.md)
and [consumer readiness](../../../docs/CONSUMER-READINESS.md) for the current
capability and deployment boundaries.
