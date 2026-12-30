# Local operation and Docker integration runbook

Environment selection now supports independent guest OS and platform-selected placement; see [the environment contract](ENVIRONMENT-SELECTION.md). Existing execution modes remain unchanged. `EXECUTION_MODE=registered` composes native Docker SSH, Tart and Hyper-V with the existing encrypted secret store and per-node runtime configuration. Use the paired current contracts and SDK.

## Fresh standalone M0 installation (no OpenClaw required)

Start from a clean Hitchlet checkout with Node24 and pnpm10 on PATH. The
controller and its local SQLite ledger cover the M0 simulator. Docker, NAS and
enrolled devices are optional for this setup.

```sh
node --version
pnpm --version
pnpm install --frozen-lockfile
pnpm build
export HITCHLET_LAB_ROOT="$(mktemp -d)"
export DATA_DIR="$HITCHLET_LAB_ROOT/controller"
export SIMULATOR_DATA_DIR="$HITCHLET_LAB_ROOT/simulator"
mkdir -m 700 "$DATA_DIR" "$SIMULATOR_DATA_DIR"
pnpm --filter @hitchlet/backend init:simulator
HOST=127.0.0.1 EXECUTION_MODE=simulator \
HITCHLET_LOGTO_FILE=/absolute/path/to/private/logto.json \
GUI_DIR="$PWD/apps/gui/dist" pnpm --filter @hitchlet/backend start
```

The initializer prints the sample service Consumer ID and the administrator
Consumer ID. Map the developer and service identities as described in
[Logto development and browser sessions](#logto-development-and-browser-sessions)
before starting the controller. `mktemp` creates a disposable local lab.
Keep the Simulator directory outside DATA_DIR. Visit the configured HTTPS origin
and sign in with the development account. Select the published Simulator
version and authorized network by name, run the eligibility preview, then submit. Open the Ticket,
explicitly claim, renew and release after both deletion confirmations. Wait for
`released`; Simulator provides no real SSH endpoint. Refresh during a prepared
write to exercise the original-key recovery panel. Logout does not release a
Ticket. Login as administrator to inspect the management overview and timelines.

The browser stores no long-lived token; only safe prepared request records are
kept per Consumer in this tab. Short-lived resource access output stays in memory.
The [API/SDK guide](api-sdk.md) gives the equivalent bounded SDK sequence and
recovery semantics. The remaining sections cover real Docker and maintenance.
Keep this Simulator lab separate from a real installation; `init:admin` and
`init:simulator` deliberately reject non-empty ledgers.

Studio ARM 的 Controller/GUI、Runtime Agent 与 SDK/contracts 的历史发布配对要求，以及未来有界实机验收步骤，见[Studio ARM 发布候选说明](STUDIO-ARM-RELEASE-CANDIDATE.md)。

## Container installation and device service enrollment

Build the root Dockerfile and use a dedicated controller data directory. Run
`pnpm --filter @hitchlet/backend init:admin` to initialize a fresh installation.
Map the returned administrator Consumer ID in the private Logto settings and
serve the GUI over HTTPS with secure cookies. For native providers set `EXECUTION_MODE=registered` and inject
`HITCHLET_SECRET_KEY_FILE` as a separate read-only 32-byte key. Keep the key
backup separate from the SQLite backup.

`ENGINE_IO_CONCURRENCY` sets the number of simultaneous provider calls per
Engine in each provision, cleanup and integrity audit queue. Each queue defaults
to four. Additional operations stay queued until a slot opens. If a shared audit
executor is supplied, its own capacity governs audit calls.

Set a Controller address reachable by the target device. Run the platform
command from the private cloud registration page on the target to install the
Go device service. The service reports hardware and operating system facts over
its WebSocket connection. For a physical Ubuntu node, use the enrolled device
to deploy or attach its Docker Engine and verify the native daemon identity.
For a managed Hyper-V Ubuntu guest, attach its Docker Engine from the guest
environment. Hitchlet probes
Docker over the guest's verified SSH identity and commits the connection,
child node and capacity reservation together. The provider selection is
`docker`. For Docker image SSH access, use `docker-published-port` with the
fixed SSH recipe. See the Docker trial checklist below for qualification and
delivery.

## Experimental Docker validation and renting

Use an isolated Linux Engine. Follow the [Runtime Agent deployment instructions](../apps/runtime-agent/README.md) and the [Node SSH image recipe](../docker/node-ssh-v1/Dockerfile). The controller and Agent must agree on installation, runtime identity, native Engine and Agent identities; keep Agent credentials in the versioned secret store and journal data on persistent storage.

Before admission, and after every Engine-host or Docker-base VM reboot, verify
`br_netfilter` is loaded on that Linux host and approved NAS mounts are present.
The Runtime deployment guide includes the explicit Ubuntu boot configuration;
daemon/Agent readiness alone is insufficient. Missing prerequisites must block
new work while Claims remain held for verified cleanup.

If an older allocation already contains malformed SSH access material, do not
replace its key silently or edit its secret reference. Revoke/reclaim that
allocation through the normal cleanup path, verify capacity release, and use a
new Ticket with newly generated material; authorized persistent outputs remain
outside the destruction set.

While the Node is disabled, configure `/v1/nodes/{nodeId}/runtime-config` with its current `If-Match` version. Supply the access host, allocation CIDR base, actual userland-proxy mode, Agent endpoint and secret version references, and explicit management-deny rules/baseline. The current schema is available in OpenAPI; the runtime profile is not a consumer-supplied shell or mount template.

Before admitting the Node, collect actual evidence for the selected delivery. All Docker paths need CPU/memory enforcement; ordinary `dockerMode:"bridge"` entrypoint delivery does not require unused host INPUT/FORWARD, filtering/IPv6 or SSH probes. Explicit filtered profiles retain their six scopes; SSH needs its bootstrap proof, and selected storage revisions need their four actual storage checks. Submit at `/v1/nodes/{nodeId}/capability-attestations` with `If-Match`. Qualification does not expire merely because time passes: `expiresAt/validForSeconds` remain audit metadata, not an admission deadline. Current Engine, connection revision, versions and architecture must match the report. The attested capacity bounds new allocations as claims are released. A changed Runtime profile invalidates its report. Acquire matching evidence through the same endpoint. Unchanged nodes refresh normally without disabled/retest cycles. Qualification does not establish human absence, safe power control or offline lease enforcement. See [scope and current semantics](DOCKER-CAPABILITY-EVIDENCE.md).

For a registered device, check that its Go service is online and the selected
engine has current, verified observations. Review the rental budget and system
reserve under **设备配置**. For shared machines, the optional attended ceiling and
the explicit stop-new-work setting use the Go service's login evidence. Profile
sampling and pressure readings are independent of admission. An external Runtime
uses its verified engine and explicit budget.

When replacing a retired Host Agent on an existing machine, enroll the Go
service and use **接回原账本** on the original machine. Choose the same physical or
virtual machine. Hitchlet keeps the original machine, pools, leases, and
reclamation references. Confirm its engine connections in the device view.

Restart with `EXECUTION_MODE=registered` and the same control directory/master key. Schedule the draft validation from the minimal administrator GUI or the validation API. Inspect both test outcome and cleanup status. Only a successful run with completed cleanup and its immutable report can support publication; a passing test whose resources are still being reclaimed is insufficient. Cancel through `/v1/image-validations/{validationId}/cancel` and allow the same worker to finish reclamation. An unknown result retains its capacity Claim until the owned native resources and remote effects are resolved.

Publish with `POST /v1/image-versions/{versionId}/publish` using `expectedEntityVersion`, then move the desired image alias using its own expected version. The server rechecks every required artifact, report, cleanup result, frozen contract and live runtime fingerprint. Consumers can then use the normal Ticket API/SDK: acquire, wait ready, claim, request access, renew and release. SSH material is per allocation and returned only through the authorized access endpoint. Release acceptance is not proof of cleanup: wait until released before considering capacity reusable.

The management workbench now covers actor-scoped overview/Tickets/operations, backend revisions, Machine/Node registration, fixed Runtime secret refs, network/storage revision forms, Consumer grants/quotas, draft versions/artifacts, cache intents, validation mounts/reports, publication/aliases/retirement and device configuration, power actions, and system maintenance. Capability certification remains the trusted external evidence/API workflow: GUI fields cannot manufacture verified isolation or identity. Historical per-node acceptance is recorded in [Docker acceptance](DOCKER-ACCEPTANCE.md).

This runbook starts the controller against an explicitly initialized local
Simulator. It does not configure Docker, VM isolation, host power,
or real SSH access. The GUI acceptance status is recorded in
[the Docker acceptance record](DOCKER-ACCEPTANCE.md); running this fixture does not establish real-node readiness.

## Requirements and directories

Use Node.js 24 and pnpm 10. Install the workspace dependencies with
`pnpm install --frozen-lockfile`. Choose two separate absolute, writable
directories: one for the SQLite control ledger (`DATA_DIR`) and another for
Simulator resource state (`SIMULATOR_DATA_DIR`). Do not put the Simulator
directory inside `DATA_DIR`; both are durable state and should be backed up
together when preserving a test environment.

The examples below use `/absolute/path/hitchlet-data` and
`/absolute/path/hitchlet-simulator`. Replace both with paths on your machine.

## Initialize an empty M0 installation

Stop the controller before initializing. The initializer refuses a directory
that already contains an installation; it does not reset or migrate user data.
Run this from the repository root:

```sh
DATA_DIR=/absolute/path/hitchlet-data pnpm --filter @hitchlet/backend init:simulator
```

The command builds the shared contracts and controller, initializes an empty SQLite database, and seeds an
explicit Simulator fixture. It prints the sample service Consumer ID and initial
administrator Consumer ID for the Logto identity mappings.

The output also contains the sample image ID, its published version UUID, the
network profile ID, and the image alias. The alias is `latest` for that seeded
image; consumer requests can select it with
`image: { "imageId": "<image-id>", "alias": "latest" }`. The printed version
UUID remains available for exact-version selection.

## Start the controller and GUI

Build the workspace from the repository root before serving the production GUI:

```sh
pnpm build
```

Bind the backend to loopback, set the independent Simulator directory, and
serve the browser through the HTTPS origin registered for Hitchlet in Logto.
Use a local reverse proxy with a certificate trusted by the browser and client.

```sh
HOST=127.0.0.1 \
HITCHLET_LOGTO_FILE=/absolute/path/to/private/logto.json \
DATA_DIR=/absolute/path/hitchlet-data \
EXECUTION_MODE=simulator \
SIMULATOR_DATA_DIR=/absolute/path/hitchlet-simulator \
GUI_DIR="$PWD/apps/gui/dist" \
pnpm --filter @hitchlet/backend start
```

The initializer builds `dist`, so the `start` command uses the compiled
controller. Open the registered HTTPS origin for the built GUI. For Vite development, use
`pnpm dev` behind the same HTTPS origin and let Vite proxy `/v1` and
`/healthz` to the local controller.

The controller recovers persisted operations and pending renewals before it
accepts new work, then periodically reserves queued Tickets, reconciles
operations, decides pending Simulator renewals, and processes expiration and
cleanup. `GET http://127.0.0.1:3000/healthz` returns the controller’s `status`,
`executionMode`, and `recoveryState`. Check node observations separately for
compute-node health.

## Exercise the GUI

1. Sign in through Logto with the developer account mapped to the seeded human administrator.
   The administrator can operate its own Tickets when it has `tickets:write`; viewers remain read-only.
2. Select the published seeded version and authorized network by name in the
   request wizard, then request resources within quota and preview eligibility.
   Network/storage and per-architecture version choices come from `/v1/catalog`;
   no host source or secret reference is returned to consumers. Persistent
   mounts are optional and restricted to authorized prefixes/modes/targets.
3. Select the Ticket and wait for `ready`. Opening a detail page only reads state;
   use **首次接用 / Claim** explicitly, then request access material or renew manually.
   Simulator material is for contract testing and cannot establish a real connection.
4. To return the environment, check both saved-data and deletion confirmations.
   Wait for **已释放**; an accepted release or **回收中** does not prove cleanup finished.
5. On an uncertain write, use **待恢复操作 → 恢复原操作**. The GUI saves the prepared
   command before sending and replays its original key and body. Up to eight
   unresolved commands are kept per consumer in this tab's `sessionStorage`;
   a full store blocks new commands instead of discarding old ones. Refreshing
   retains these records, but closing the tab can discard them. Automated clients
   that need cross-process recovery should persist SDK `onPrepared` records durably.

Logout ends the browser session and stops local waiting; it does not cancel or
release existing Tickets. Reopening a Ticket does not extend its lease. Access
material stays only in page memory, is hidden after 60 seconds, and is cleared
on detail changes or session exit. The console labels Simulator and unsupported
offline lease enforcement explicitly.

## Exercise the API

Use a Logto access token mapped to the sample Consumer for tenant API calls:

```sh
curl -H 'Authorization: Bearer <consumer-token>' \
  https://hitchlet.example/v1/images
```

`GET /v1/events` returns a paginated JSON `ResourceEventPage`. The resumable
server-sent event stream is `GET /v1/events/stream`; pass `Last-Event-ID` as a
decimal string to resume. Ticket-scoped JSON history is
`GET /v1/tickets/{ticketId}/events`.

### Logto development and browser sessions

Configure a private JSON file and set `HITCHLET_LOGTO_FILE` to its path. Use one
Logto issuer for both products and register Hitchlet's own traditional Web app.
The callback URL is the configured HTTPS `origin` plus `/v1/auth/callback`.

```json
{
  "issuer": "https://identity.example/oidc",
  "origin": "https://hitchlet.example",
  "clientId": "<Hitchlet Web client ID>",
  "clientSecret": "<Hitchlet Web client secret>",
  "audience": "https://api.hitchlet.example",
  "humans": { "<verified Logto subject>": "<administrator Consumer UUID>" },
  "machines": {
    "<Logto M2M client ID>": {
      "consumerId": "<original service Consumer UUID>",
      "scopes": ["tickets:read", "tickets:write", "images:read", "events:read"]
    }
  }
}
```

Bind the Admin Consumer from the initializer to the developer's verified subject.
Map the native client to the existing service Consumer that owns its work. Configure
the Logto resource and grant for this API. Keep the JSON private and use a distinct
candidate HTTPS hostname and data directory for development.

Click **使用 Logto 登录** to establish a local session. The HttpOnly session cookie and
readable CSRF cookie stay on the Hitchlet origin. `GET /v1/auth/me` gives the safe
principal. `DELETE /v1/auth/session` revokes the current app session and requires
the normal CSRF header. Closing or signing out of the GUI leaves running Tickets
with their original owner. Machine credentials and roles remain available for
legitimate operations subject to the existing Consumer status and guards.

## Database initialization, shutdown, and limitations

The SQLite worker initializes an empty database in a single transaction from
[the current schema](../packages/sqlite/src/schema.sql). The build copies it to
the SQLite package’s `dist/schema.sql`. On restart the worker checks the schema
version and maintenance record before opening the ledger. Keep an unrecognized
database intact for diagnosis. For recovery, use a verified backup and the
matching encrypted secrets as described below.

Stop with Ctrl-C or SIGTERM. The controller closes active SSE streams and the
SQLite worker, releasing its single-controller lock. Do not reset persistent
state unless both directories contain only disposable test data; stop the
controller first and then remove them before running the initializer again.

Simulator access responses explicitly use simulated material and do not
provide a real SSH endpoint. Simulator reports
`offlineLeaseEnforcement=unsupported`; strict offline lease guards remain
future work. This runbook does not establish real-provider, Docker/network,
storage-mount, VM, or machine-power acceptance.

## D23 operational maintenance and isolated restore

D23 has passed independent Docker/local/NFS4.2 and isolated restore acceptance
in the recorded Linux arm64 review environment. A small fixture took 44 seconds
from backup through restored cleanup; this is not a general production RTO.
Daily-backup RPO ≤24 hours remains an operational objective; validate your data
volume, NAS and recovery procedure before relying on that objective. Automatic
daily snapshots continue while admission is administratively paused. Low/full/
unknown local disk and recovery isolation skip deferrable backups. Cleanup,
accepted lease continuation and history/log reclamation stay available. A disk
failure can still prevent durable writes; no software promises cleanup commits
on a physically unwritable filesystem. `/v1/system/health` exposes the gate and
per-Node Runtime capacity facts. Freshness uses the controller receipt time after
an authenticated nonce-bound complete HTTP exchange (default10-second total
deadline, configurable up to30 seconds). Agent sample time is retained separately
as diagnostic sampledAtMs; cross-host clock skew does not gate admission. Missing/
stale (>30 seconds since receipt) real Node facts block
reservation and creation even with no persistent mounts.

Full administrators may call (all responses `Cache-Control: no-store`):

- `GET /v1/system/health`, `/diagnostics`, `/backups`.
- `POST /v1/system/admission/pause` or `/resume`, body `{ "reason": "..." }`.
- `POST /v1/system/backups`, with JSON body `{}` and `Idempotency-Key`. Reusing the key returns the
  original receipt, including after a lost response; failed backups need a new key.
- `POST /v1/system/recovery/approve`, body `{ "reason": "...", "oldControllerStopped": true,
"oldProviderCredentialsRevoked": true, "oldRuntimeCredentialsRevoked": true }`.
  Approval checks evidence and leaves admission paused; resume is separate.

Use `client.admin.systemHealth/diagnostics/backups/backup`,
`pauseAdmission/resumeAdmission` and `approveRecovery` in the TypeScript SDK.

The worker uses better-sqlite3's online backup API, serializes it with SQL/close,
checks integrity and foreign keys, fsyncs and publishes a self-contained snapshot
under `DATA_DIR/backups/<id>.sqlite` plus safe metadata. Do not copy the active
SQLite file or ignore WAL. A filesystem snapshot alone is not a verified backup.
Copy completed snapshots to independently protected external storage using your
normal backup facility. Independently protect the encrypted `DATA_DIR/secrets`
directory and inject its original read-only master key file separately; the
controller never bundles that key into a backup or diagnostics response.

Offline restore sequence (run from `apps/backend`, Node24, compiled dist):

1. Stop and disable restart of the old controller. Preserve its whole fault data
   directory. Restore is allowed only into an empty, separate destination.
2. `BACKUP_FILE=/safe/snapshot.sqlite RESTORE_DATA_DIR=/new/isolated-data OLD_CONTROLLER_STOPPED=true RESTORE_SECRETS_DIR=/safe/encrypted-secrets HITCHLET_SECRET_KEY_FILE=/separate/master-key node dist/cli/recovery-cli.js restore`.
   Secret directory may be omitted only when no encrypted backend secrets are
   needed. The command returns the recovered administrator Consumer ID and kind for Logto mapping.
   Backups made before the old HTTP provider credentials were retired are rejected.
   Migration/integrity/FK failure leaves the isolated destination closed and the
   original fault directory untouched. Do not remove failure markers to force start.
3. Start the restored controller against this isolated DATA_DIR and separate key.
   The `controls_required` gate permits administration but no backend loops.
   Browser sessions and Host credentials are revoked. Configure the restored
   endpoint with its own Logto Web client and M2M audience, and bind the recovered
   administrator Consumer. Pair Hosts through the normal enrollment API.
   Restored Nodes remain disabled.
4. Using independent provider administration, revoke **all** keys and control
   sessions held by the old controller account, including keys created after the
   backup (the restored ledger cannot enumerate facts it never recorded). Stop/
   disable old deployments and remove their access to replacement secrets. The
   takeover verifier requires revocation of the recorded SSH credentials and
   verifies their replacements against the same Docker Engine. For a managed
   guest, the original VM and SSH host identity must also match. Recreate or
   rotate the Runtime Agent bearer, retaining trusted TLS material
   long enough to prove old bearer HTTP401/403 (network/TLS timeout is not proof).
   Preserve the Agent journal; its authenticated epoch is a fence, not identity.
   New secrets are added with `secret-cli.js` and their refs used in APIs/plan.
5. Stop the restored controller. Write a protected CONTROL_TAKEOVER_FILE JSON:
   `{ "oldControllerStopped": true, "connections": [{ "connectionId": "...", "revisionId": "new-current-revision" }], "runtimes": [{ "nodeId": "...", "runtimeProfile": { "...": "complete NodeRuntimeConfig including new bearer ref" } }] }`.
   Supply one new revision per logical connection and one Runtime profile per
   Node. `DATA_DIR=/new/isolated-data HITCHLET_SECRET_KEY_FILE=/separate/master-key CONTROL_TAKEOVER_FILE=/safe/plan.json node dist/cli/recovery-cli.js takeover`.
   This performs read-only authenticated old-key rejection, same-Engine and owned
   inventory checks. Extra native objects, including reappearing completed
   allocations, quarantine their Node; none is destroyed automatically.
6. Restart in `reconciling`. Ordinary integrity audits inspect each restored ready
   tenant manifest with new authenticated transport, retaining the same container,
   lease deadline, Claim and entry when healthy. Expired/revoked leases follow
   normal cleanup; unknowns stay occupied and disabled. Internal validation has no
   tenant Lease: its authenticated inventory may remain isolated, never published
   or released merely to finish recovery. Resolve failures or explicitly terminate
   resources through normal APIs; do not edit SQLite.
7. Review fresh integrity and isolated Nodes, approve recovery, then explicitly
   resume admission. Enable/re-attest only Nodes whose identity, storage/network
   capability and Host inputs have been checked. Unknown Nodes remain disabled.

An activated connection/Agent credential is a replaceable authenticated transport
for the same runtime. Existing operation identity, labels and frozen network/
storage contract do not change; actual transport revision is recorded in result
metadata. The resolver changes only Agent transport credentials, preserving frozen
network semantics. A different Engine cannot take over the old runtime identity.

Retention defaults: resource events/success details30 days, released Ticket
summaries/acquire keys/audit180 days, terminal released-ticket renewal history7
days only without unresolved command/receipt/reference dependencies. Published
validation reports, unknown effects, current power restore obligations, active
Claims and referenced JSON/FK graphs survive. Agent completed receipts survive
command deadline+7 days; unresolved effects and active/revoked fences are retained.
A removed fence can expire after8 days only without unresolved commands. Very old
keys may become new requests; persist Ticket IDs. A pruned renewal404 never proves
success. Regular backups retain seven daily and four weekly buckets by default.
Logs rotate to a bounded count; low storage discards archived logs before probing.

Controller disk policy defaults to DISK_LOW_WATER_MIB=0 and DISK_RESERVE_MIB=0.
An explicit reserve must not exceed the low-water mark. Runtime image-store
observations inform health and cache eviction. Docker reports actual creation or
pull failures for the selected Engine. LOG_MAX_BYTES=10485760, LOG_FILES=5,
BACKUP_DAILY_COPIES=7, BACKUP_WEEKLY_COPIES=4.
Offline lease enforcement remains unsupported.

## Docker onboarding and trial checklist

Use a dedicated Linux Docker Engine and a real test installation. Register
machines and resources through the normal GUI or API.

1. Initialize `init:admin`, configure TLS and the encrypted secret key, then
   enroll the host and deploy Docker through the machine panel. Check the
   Engine identity, OS and architecture. For Hyper-V Ubuntu, attach Docker
   directly below the managed guest using its verified SSH identity.
2. Register the actual physical Machine OS/architecture and a conservative total
   budget within observed Engine CPU/memory. Register a disabled Node against
   that Machine and verified logical connection. The external always-on Docker
   base has an infrastructure Hold; foreign containers remain reported/unmanaged.
   In device configuration, set the system reserve and any rental limit,
   then save. Shared machines can also set a separate attended limit.
3. In **网络与存储** inventory and configure the platform management deny baseline,
   network egress/ingress and IPv6-disabled profile. Grant only intended Consumers.
   For optional local/NFS/SMB data, the trusted Agent config must already map the
   approved source root; declare only the allowed relative prefixes and modes.
   There is no requirement to mount a NAS for a no-data trial. A profile revision
   does not attest that a host root is mounted or isolated.
4. Deploy Runtime Agent using its [deployment instructions](../apps/runtime-agent/README.md).
   The protected config binds installation, Agent, runtime identity and immutable
   Engine ID. Persist the Agent journal and mTLS/bearer files. In **后端与节点**
   configure the disabled Node's actual access host/CIDR/proxy mode and fixed
   secret refs; read the fresh Node version for CAS. Do not put plaintext secrets
   in a form. Enroll the Go device service on the OS through **私有云 → 登记**.
   The registered OS supplies its own inventory and operating state.
5. Execute the independent tests relevant to the selected recipe/profile: exact
   Engine/version/architecture and CPU/memory enforcement for Docker; the six
   existing scopes for filtered delivery; SSH/bootstrap only when using SSH;
   storage read-only, independent-write, source-boundary and persistent-survival
   for selected storage revisions. Submit the actual report with
   `attestCapabilities`. IDs/hash/checkboxes alone are not evidence. Unchanged
   Docker qualifications do not need time-driven retesting. The selected
   engine and its disk observation must be current.
   A changed configuration or missing required evidence stays unqualified.
   Do not mark other OS/architectures verified because fixture tests exist.
6. Build and push the repository [Node SSH recipe](../docker/node-ssh-v1/Dockerfile)
   to your controlled registry, inspect its real Linux platform manifest and
   record `name@sha256:<immutable-manifest-digest>` for each actual architecture.
   In **镜像登记** create the draft, declare the supported fixed SSH recipe,
   resource minimums and consumer grants. Add versions/artifacts using the
   directory selectors. A tag, multi-architecture declaration or digest string
   is not a successful pull or platform test.
7. Start execution in registered mode. In **验证、机器与系统维护** select the
   existing draft/artifact/Node/network and optional authorized validation mounts,
   then schedule once. Follow that original run through tests and cleanup; inspect
   the report, deadline and configuration match (Docker reports have no time-only expiry). Only passed tests plus complete
   verified cleanup can publish; old/mismatched report fingerprints remain invalid.
   Cancel uses the same cleanup path. Cache prewarm is an original intent with a
   receipt, and GC only deletes exact unreferenced cache objects.
8. Publish at current entityVersion, then explicitly move an alias using its own
   CAS. Configure a Consumer's image/Node/network/storage grants, concurrency,
   cumulative resources, TTL and maximum lifetime in **消费者与配额**. destroy
   policy edits only name/association; they do not introduce alternate expiry
   behavior. Map Logto service clients to their Consumer and grant the scopes
   needed by each caller.
9. Sign in as that Consumer. Choose an immutable published version and authorized
   network/storage, preview, acquire and wait ready. Claim, obtain the per-instance
   short-lived connection material, actually connect and check the intended mount
   modes and isolation. Renew using the manual original proposal; release after
   saving work. Verify `released`, owned resources absent and capacity returned;
   NAS output must survive. Repeat with a second independent Ticket and denied
   viewer/out-of-scope operator actions. Persist the evidence for this exact
   Node; current release evidence does not certify untested hardware.
10. Exercise D23 pause/backup, isolated offline restore and control credential
    takeover using the previous section. After restore keep admission paused
    until identity, inventory, frozen ready allocations, cleanup and fresh Host/
    Runtime facts have been checked; approve, then resume separately. Do not run
    the old and restored controllers simultaneously against the same runtime.

This is a Docker delivery checklist. Containers are `shared_kernel`; scratch is
`best_effort` unless a real hard-limit capability is verified (current Docker
does not claim it); strict offline enforcement is unsupported. The external
Linux base is manually maintained/always on; actual power execution is disabled.
Hyper-V, Tart, cloud expansion and physical WOL/smart-plug commissioning remain
later capabilities and are not prerequisites to completing Docker delivery.
The recorded real integration evidence is the specific Linux arm64 review
environment in IMPLEMENTATION; do not advertise all Linux/Windows/macOS or CPU
architectures as deployed and supported based on TypeScript or Simulator tests.

### Designated workspace exits

A consumer chooses an authorized network Profile when requesting a workspace. To use a different exit in the same project, choose its Profile on a new ticket and join the project. An existing ticket keeps its original selection through recovery. Ending one ticket leaves other members and the shared exit infrastructure intact.

For a single Linux Docker workload without published ports, startup tools or an access session, set the Profile's **指定公网出口** to an operator-defined name such as `east`. The corresponding policy is `{"dockerMode":"filtered","exit":"east","ipv6":"disabled","allowedEgress":[],"allowedIngressSourceCidrs":[]}`. This selects public IPv4 through that exit only, subject to the platform deny rules. Separate native ingress and egress rules and Tart mode do not apply. Omit `exit` to keep the existing Profile behavior. Use a separate ordinary Profile for image qualification.

Configure the following on the controller, outside the consumer request.

- In `HITCHLET_NETBIRD_CONFIG_FILE`, map each `projectExits` name to `{ "routeId": "...", "peerId": "...", "groupId": "...", "ip": "..." }`. Use the route ID, routing peer ID, client distribution group ID and routing peer's overlay IPv4 address. Use an authorized node with an isolated `dockerEndpoints` configuration and a project with lifetime `while_in_use`. Existing `automaticProjects` behavior is unchanged.
- On the isolated NetBird instance, distribute one enabled, masqueraded, automatically applied `0.0.0.0/0` route from that peer to just the exit's client group. Grant that group bidirectional access only to a separate group containing the one routing peer. Set the group's sole primary DNS server to the peer on UDP 53. Keep project membership separate. Avoid overlapping policies, routes, resolvers and grants to `All`.
- Check the observed public IPv4 and external DNS from a workspace before rollout. If the exit disappears, public traffic must stop without using the host default. DNS may still answer from cache or through a reachable designated resolver. Project communication and the management channel remain independent. Restore the same mapping and route to recover service. A changed destination requires a new ticket.

### Private service alongside a designated exit

To add a private service, give the combined configuration a separate exit name and reference it from an authorized Profile. Add the following optional field to that entry in `projectExits`. Existing public-only entries stay unchanged.

```json
{
  "privateNetwork": {
    "routeId": "private-route",
    "peerId": "site-router",
    "groupId": "site-clients",
    "ip": "100.77.1.9",
    "domain": "corp.test",
    "destination": {
      "cidr": "10.20.30.40/32",
      "protocol": "tcp",
      "ports": [443]
    }
  }
}
```

Use distinct peer, route and distribution group IDs. On the private peer distribute the exact masqueraded RFC 1918 host route automatically to this client group. Grant the group access only to a group containing that peer. Configure a matching non-primary DNS group for the same clients, with only this suffix, no search domains and the private peer as sole UDP 53 resolver. Use a lowercase DNS suffix without a trailing dot. Keep project zones separate. Only the declared TCP or UDP ports are reachable on that host, subject to management deny rules.

The isolated Linux Docker endpoint requires the iptables string match and IPv4 policy routing. If the private route disappears the service is unreachable through the default exit. The DNS fallback guard covers the NetBird resolver’s standard UDP queries to the configured primary server. It does not inspect arbitrary application DNS, encrypted queries or reassemble TCP streams. Check service access, public egress and DNS from both Profiles before rollout. Changes to the binding require a new ticket.

## Common incidents through normal APIs

| Symptom                                                   | Check and action                                                                                                                                                                                                                                                                       | What must remain true                                                                                                                                        |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GUI/session fails over HTTP                               | Use the HTTPS application origin configured for Logto. Check the callback, CSRF cookie/header and hostname.                                                                                                                                                                            | Do not persist a bearer in browser storage or disable TLS validation.                                                                                        |
| Lost create/validation/cache reply                        | Keep the original key/body/CAS. Check **待调查**, `/v1/admin/commands`, original operation and resource directory. Use **按保存的原请求恢复**; it preserves the exact request across refresh.                                                                                          | No new create key while the original effect is unknown.                                                                                                      |
| Controller crashed after journalling a management command | `management_result_unknown` deliberately blocks replay of that effect. Inspect its original Operation/objects and the relevant directory. Record explicit human investigation with reason and the actual evidence target only after the outcome is known.                              | Review is audit only; it cannot manufacture success or release Claims. Unrelated cleanup/maintenance stays usable.                                           |
| Lost Logto application secret                             | Create a replacement in the issuing Logto application and update the private credential file. Revoke the lost secret in Logto.                                                                                                                                                         | Keep the origin, audience, identity mapping and original Consumer ID.                                                                                        |
| 409/412 when saving                                       | Refresh current scope/configuration, discard or compare the stale form, then explicitly save a new intention with its current version/new key. Same key with changed body/If-Match is rejected.                                                                                        | Accepted Tickets retain their original image/profile/resource/lease contract.                                                                                |
| Ticket queued                                             | Read scheduling reasons, quota/limits, immutable image architecture, exact verified network/storage revisions, admission and Node/Host facts. Fix/authorize/attest the intended profile/Node through normal management, then allow the scheduler to retry.                             | A preview or displayed free budget does not reserve capacity. Unknown capacity/observations are not zero or healthy.                                         |
| Node/Engine identity changed or Docker SSH key expired    | Disable/drain new admission. Rotate credentials through native recovery, verifying the original SSH host and Docker Engine. A different Engine is another Node/runtime.                                                                                                                | 404 on a wrong Engine never proves old resources absent; original Claim remains occupied.                                                                    |
| Device or engine observation is stale                     | Check the Go device connection for registered machines and the selected engine’s verified Runtime connection. Review the exact scheduling reason in the device view.                                                                                                                   |
| Cleanup blocked/failed                                    | Open Ticket timeline/original operation, fix the actual reachability/identity/storage failure. An authorized operator supplies reason/current operation version and retries the **failed original** cleanup; unknown/running operations are inspected.                                 | No manual resource/Claim row deletion and no capacity release until owned objects/remote effects are actually absent.                                        |
| Validation passed but publish rejected                    | Check cleanup complete, original test result and current configuration match (Docker report dates do not expire), all architecture reports, current Node/connection/profile/deny revisions and image entityVersion. Revalidate the intended immutable artifact if fingerprint changed. | Do not reuse an old report or publish solely because testOutcome is passed.                                                                                  |
| Disk low/full, cache pull blocked                         | Inspect system health/runtime facts. Pause new work, use bounded exact-cache GC for unreferenced objects and normal log/history retention. Move completed backups to independent protected storage. Fix actual filesystem capacity before explicit resume.                             | Cleanup/renewal/reconciliation retain priority; filesystem failure can still prevent a durable write. Never delete active SQLite/WAL or live Agent journals. |
| Bad platform deny rule                                    | With live Claims, only tighten/retain rules. Pause/drain and actually complete cleanup first before reducing a rule; update by baseline CAS and reconfigure disabled Nodes/real evidence.                                                                                              | Existing frozen Tickets retain earlier restrictions. A policy edit cannot bypass old protection.                                                             |

Management Ticket export contains only the current authorized page's explicit
IDs, owner, phase/version, resource amounts, placement/lease/cleanup summary and
snapshot time; no access credential, secret ref, source, arbitrary labels or raw
provider intent/result. Timeline/operation projection likewise exposes only safe
fields. Historical or pruned records do not certify success. Event reconnects
resume decimal cursors and bounded snapshot polling compensates when disconnected.

Before accepting D24 independently, exercise the current GUI with real browser
sessions at narrow width and keyboard focus, long IDs/errors, local Chinese
time display, disconnect/reconnect, CAS conflict and prepared-command refresh.
Use real viewer/consumer/operator/full and restricted-admin credentials to test
server denials as well as disabled buttons. Run the clean M0 installation and
the dedicated real Docker checklist above, including D23 restore/rotation. Unit
fixtures are valuable regression evidence, not replacement hardware/browser
acceptance.
