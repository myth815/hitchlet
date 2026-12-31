import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  CheckoutDiskSetSchema,
  type CheckoutDiskSet,
} from "@hitchlet/contracts";
import {
  CheckoutOperationFenceSchema,
  ProviderRegistrationSchema,
  RegistryClosureProofSchema,
  hyperVVhdxChainSchema,
} from "@hitchlet/contracts/internal";
import type {
  AcceptedTicketApplication,
  PlacementCandidateFacts,
  PlacementReservation,
} from "@hitchlet/contracts/ticket-admission";
import type {
  EnvironmentDisks,
  EnvironmentPlacementBinding,
  EnvironmentPlacementFacts,
} from "@hitchlet/scheduling";
import type { ResolvedCheckout } from "@hitchlet/execution-contract";
import {
  SQLiteCheckoutStorage,
  type StorageContentSource,
} from "./checkout-storage.js";
import type { Storage } from "./index.js";
import { vmArchiveLineageMatches } from "./checkout-storage-vm-archive-lineage.js";
import type { Statement, SqlValue } from "./protocol.js";

interface Observation {
  readonly consumerId?: string;
  readonly candidate: PlacementCandidateFacts;
  readonly contract: AcceptedTicketApplication;
  readonly disks?: EnvironmentDisks | undefined;
  readonly network: Readonly<Record<string, unknown>>;
}
interface ReadyObservation {
  readonly facts: EnvironmentPlacementFacts;
  readonly replicas: readonly StorageContentSource["replicas"][number][];
  readonly registrySources?: NonNullable<ResolvedCheckout["registrySources"]>;
}
/** Only a serving runtime with an installed, authorized Registry stage path can reserve remote data. */
export type RegistryStagePlacement = (input: {
  consumerId: string;
  candidate: PlacementCandidateFacts;
  source: NonNullable<ResolvedCheckout["registrySources"]>[number];
}) => Promise<"site" | "remote" | undefined>;
const blankWorkspace = "blank:workspace";
type PlacementArtifact = {
  content_digest: string;
  installation_id: string | null;
  image_version_id: string;
  backend_kind: string;
  environment_kind: string;
  guest_os: string;
  architecture: string;
};
/** A locally retained native VHDX system contains its original sealed parent chain.
 * Do not invent a Docker image-cache receipt for that native proof; provisioning
 * still independently verifies the live sealed template and exact parent files. */
async function hyperVNativeBase(
  db: Storage,
  owner: string,
  candidate: PlacementCandidateFacts,
  artifact: PlacementArtifact,
  system: StorageContentSource | undefined,
): Promise<boolean> {
  if (
    candidate.executionMode !== "hyperv" ||
    artifact.backend_kind !== "hyperv" ||
    artifact.environment_kind !== "vm" ||
    system?.version.view.kind !== "system" ||
    system.version.view.imageVersionId !== artifact.image_version_id ||
    system.version.view.parentVersionIds.length === 0 ||
    system.version.platform?.kind !== "vm" ||
    system.version.platform.os !== artifact.guest_os ||
    system.version.platform.architecture !== artifact.architecture
  )
    return false;
  const runtime = await db.get<{ native_id: string }>(
    `SELECT ri.native_id FROM nodes n JOIN runtime_identities ri ON ri.id=n.runtime_identity_id AND ri.backend_kind='hyperv'
    JOIN provider_connections c ON c.id=n.provider_connection_id AND c.enabled=1 AND c.runtime_identity_id=ri.id
    JOIN provider_connection_revisions cr ON cr.id=c.current_revision_id AND cr.connection_id=c.id AND cr.verified_runtime_identity_id=ri.id
    WHERE n.id=? AND n.runtime_identity_id=? AND cr.id=?`,
    [
      candidate.nodeId,
      candidate.runtimeIdentityId,
      candidate.connectionRevisionId,
    ],
  );
  if (!runtime) return false;
  for (const row of system.replicas) {
    if (row.kind !== "local") continue;
    const e = JSON.parse(row.evidence_json),
      authority = e.releaseAuthority,
      native = e.nativeReceipt;
    const chain = hyperVVhdxChainSchema.safeParse(native?.layers);
    if (
      e.replicaId !== row.id ||
      e.locationRef !== row.location_ref ||
      typeof e.evidenceId !== "string" ||
      e.nodeId !== candidate.nodeId ||
      e.runtimeIdentityId !== candidate.runtimeIdentityId ||
      e.nativeRuntimeNamespaceId !== runtime.native_id ||
      authority?.backendKind !== "hyperv" ||
      authority.nodeId !== candidate.nodeId ||
      authority.nativeRuntimeNamespaceId !== runtime.native_id ||
      authority.identity?.installationId !== artifact.installation_id ||
      authority.identity?.runtimeIdentityId !== candidate.runtimeIdentityId ||
      !authority.saveFence?.operationId ||
      authority.identity.allocationId !== authority.saveFence.allocationId ||
      authority.identity.generation !== authority.saveFence.generation ||
      native?.replicaId !== row.id ||
      native.locationRef !== row.location_ref ||
      !chain.success ||
      chain.data.length < 2 ||
      chain.data.at(-1)?.path !== row.location_ref ||
      chain.data.at(-1)?.digest !== native.digest ||
      chain.data.at(-2)?.digest !== native.parentDigest
    )
      continue;
    const save = await db.get<{
      plan_json: string;
      receipt_json: string;
      stop_point_id: string;
    }>(
      `SELECT s.plan_json,s.receipt_json,c.stop_point_id FROM checkout_storage_operations s
      JOIN checkout_storage_return_confirmations c ON c.owner_id=s.owner_id AND c.save_operation_id=s.id AND c.released_at_ms IS NOT NULL
      WHERE s.owner_id=? AND s.id=? AND s.kind='save' AND s.state='completed'`,
      [owner, authority.saveFence?.operationId],
    );
    if (!save) continue;
    const plan = JSON.parse(save.plan_json),
      receipt = JSON.parse(save.receipt_json);
    if (
      !isDeepStrictEqual(plan.fence, authority.saveFence) ||
      receipt.stopPointId !== save.stop_point_id
    )
      continue;
    if (
      plan.targets?.some(
        (t: {
          replicaId: string;
          slot: { kind: string };
          parentVersionId: string;
        }) =>
          t.replicaId === row.id &&
          t.slot.kind === "system" &&
          system.version.view.parentVersionIds.includes(t.parentVersionId),
      ) &&
      receipt.system?.versionId === system.version.view.versionId
    )
      return true;
  }
  return false;
}

const diskSet = (disks: EnvironmentDisks): CheckoutDiskSet =>
  CheckoutDiskSetSchema.parse({
    systemVersionId: disks.system.versionId,
    workspaces: disks.workspaces.map(({ slotId, versionId, name }) => ({
      slotId,
      versionId,
      name,
    })),
  });
function unavailable(reason: string, pending = false): ReadyObservation {
  return {
    facts: {
      disk: { kind: pending ? "waiting" : "unsupported", reason },
      locations: new Map(),
    },
    replicas: [],
  };
}

/** Storage placement consumes only one independently attested provider combination and verified local replicas. */
export class SQLiteCheckoutPlacement {
  constructor(
    private readonly db: Storage,
    private readonly storage: SQLiteCheckoutStorage,
    private readonly stage?: RegistryStagePlacement,
  ) {}

  pin(
    ticketId: string,
    consumerId: string,
    disks: EnvironmentDisks,
  ): readonly Statement[] {
    return this.storage.pinSelectionStatements(
      consumerId,
      ticketId,
      diskSet(disks),
    );
  }

  async observe(input: Observation): Promise<EnvironmentPlacementFacts> {
    return (await this.read(input)).facts;
  }

  private async read({
    consumerId,
    candidate,
    contract,
    disks,
    network,
  }: Observation): Promise<ReadyObservation> {
    if (!consumerId || !candidate.artifact || !candidate.connectionRevisionId)
      return unavailable("environment_placement_unverified");
    const observed = ProviderRegistrationSchema.safeParse(
      candidate.capabilities.checkoutProviderRegistration,
    );
    if (!observed.success)
      return unavailable("environment_placement_unverified");
    const provider = observed.data;
    if (
      provider.engineId !== candidate.nodeId ||
      provider.runtimeIdentityId !== candidate.runtimeIdentityId ||
      provider.connectionRevisionId !== candidate.connectionRevisionId
    )
      return unavailable("environment_placement_unverified");
    const selection = contract.checkout;
    const newWorkspaces =
      selection?.mode === "new" ? (selection.workspaces ?? []) : [];
    // A template must have an installed authorized immutable source. Blank disks are not Registry digests.
    if (newWorkspaces.some((slot) => slot.templateVersionId !== undefined))
      return unavailable("environment_system_unavailable");
    if (contract.resources.accelerators.length)
      return unavailable("accelerator_unsupported"); // Native capacity assignment not yet verified by this Storage port.
    const capacity = disks?.workspaces.length ?? newWorkspaces.length;
    const isolated =
      network.mode !== "trusted_nat" && network.enforcement !== "docker_bridge";
    const capability = provider.capabilities.find(
      (cap) =>
        cap.kind === contract.kind &&
        cap.guestOs === candidate.artifact?.guestOs &&
        cap.architecture === candidate.artifact?.architecture &&
        cap.storage.workspaceSlotCount >= capacity &&
        cap.storage.saveAtStopPoint &&
        (!contract.managedNetwork || cap.network.managedProject) &&
        cap.network.isolation === (isolated ? "isolated" : "trusted") &&
        (network.verificationRequired !== true || cap.network.enforcePolicy),
    );
    if (!capability) return unavailable("environment_placement_unverified");
    if (disks?.restoreExecution === "require")
      return unavailable("execution_restore_unavailable"); // Requires native old-lease and exclusive-claim proof, not a brand flag.
    const sources = disks
      ? await this.storage.placementSources(consumerId, diskSet(disks))
      : [];
    const artifact = await this.db.get<PlacementArtifact>(
      "SELECT content_digest,image_version_id,backend_kind,environment_kind,guest_os,architecture,(SELECT installation_id FROM installations WHERE singleton=1) AS installation_id FROM image_artifacts WHERE id=?",
      [candidate.artifact.id],
    );
    if (
      !artifact ||
      provider.identityAuthorityId !== artifact.installation_id ||
      artifact.environment_kind !== contract.kind ||
      artifact.guest_os !== candidate.artifact.guestOs ||
      artifact.architecture !== candidate.artifact.architecture
    )
      return unavailable("environment_placement_unverified");
    const replicas: StorageContentSource["replicas"][number][] = [];
    const registrySources: NonNullable<
      ResolvedCheckout["registrySources"]
    >[number][] = [];
    let stagingLocation: "site" | "remote" | undefined;
    const direct = new Set(
      disks
        ? [disks.system.versionId, ...disks.workspaces.map((w) => w.versionId)]
        : [],
    );
    const nativeSystemBase =
      !candidate.imageCached && disks
        ? await hyperVNativeBase(
            this.db,
            consumerId,
            candidate,
            artifact,
            sources.find(
              (s) => s.version.view.versionId === disks.system.versionId,
            ),
          )
        : false;
    const covered = new Set<string>(),
      portable = new Set<string>();
    function cover(id: string) {
      if (covered.has(id) || direct.has(id)) return;
      covered.add(id);
      for (const parent of sources.find((s) => s.version.view.versionId === id)
        ?.version.view.parentVersionIds ?? [])
        cover(parent);
    }
    for (const source of [...sources].sort(
      (a, b) =>
        Number(direct.has(b.version.view.versionId)) -
        Number(direct.has(a.version.view.versionId)),
    )) {
      if (covered.has(source.version.view.versionId)) continue;
      const replica = source.replicas.find((row) => {
        if (row.kind !== "local") return false;
        const evidence = JSON.parse(row.evidence_json) as Record<
          string,
          unknown
        >;
        return (
          evidence.replicaId === row.id &&
          evidence.locationRef === row.location_ref &&
          typeof evidence.evidenceId === "string" &&
          evidence.runtimeIdentityId === candidate.runtimeIdentityId &&
          evidence.nodeId === candidate.nodeId
        );
      });
      if (replica) {
        replicas.push(replica);
        continue;
      }
      const v = source.version;
      const immutableBase =
        v.view.parentVersionIds.length === 0 && v.chargedBytes === 0;
      if (
        immutableBase &&
        v.view.kind === "workspace" &&
        v.digests.every((d) => d === blankWorkspace)
      )
        continue;
      if (
        immutableBase &&
        v.view.kind === "system" &&
        (candidate.imageCached || nativeSystemBase) &&
        v.view.imageVersionId === artifact.image_version_id &&
        v.digests.every((d) => d === artifact.content_digest)
      )
        continue;
      // A remote route reserves only exact already-verified Registry closure; real bytes are staged and verified before native READY.
      if (this.stage) {
        for (const row of source.replicas) {
          if (row.kind !== "registry") continue;
          const proof = RegistryClosureProofSchema.safeParse(
            JSON.parse(row.evidence_json),
          );
          if (!proof.success || proof.data.replicaId !== row.id) continue;
          const selected = {
            versionId: row.version_id,
            replicaId: row.id,
            targetRef: row.location_ref,
            proof: proof.data,
          };
          const location = await this.stage({
            consumerId,
            candidate,
            source: selected,
          });
          if (!location) continue;
          replicas.push(row);
          registrySources.push(selected);
          if (
            candidate.executionMode !== "docker" &&
            (await vmArchiveLineageMatches(
              this.db,
              {
                ownerId: consumerId,
                versionId: v.view.versionId,
                operationId: proof.data.operationId,
                targetReplicaId: row.id,
                targetRef: row.location_ref,
              },
              v,
              proof.data.root,
              proof.data.objects,
              true,
            ))
          ) {
            portable.add(v.view.versionId);
            for (const parent of v.view.parentVersionIds) cover(parent);
          }
          if (stagingLocation !== "remote") stagingLocation = location;
          break;
        }
        if (registrySources.some((r) => r.versionId === v.view.versionId))
          continue;
      }
      return unavailable("environment_storage_staging", true);
    }
    // A staged workspace's full verified closure must name the actual logical parent at the
    // same Registry target, including a local/blank parent that does not itself need transport.
    // Never choose a coincidental root from another target or omit an ancestor from the fence.
    const bindParents = (
      selected: NonNullable<ResolvedCheckout["registrySources"]>[number],
      seen: ReadonlySet<string>,
    ): boolean => {
      if (portable.has(selected.versionId)) return true;
      if (seen.has(selected.versionId)) return false;
      const child = sources.find(
        (x) => x.version.view.versionId === selected.versionId,
      );
      if (!child) return false;
      if (child.version.view.kind !== "workspace") return true;
      const next = new Set([...seen, selected.versionId]);
      for (const parentId of child.version.view.parentVersionIds) {
        const parent = sources.find(
          (x) => x.version.view.versionId === parentId,
        );
        const row = parent?.replicas.find(
          (r) => r.kind === "registry" && r.location_ref === selected.targetRef,
        );
        if (!row) return false;
        const proof = RegistryClosureProofSchema.safeParse(
          JSON.parse(row.evidence_json),
        );
        if (
          !proof.success ||
          proof.data.replicaId !== row.id ||
          !proof.data.objects.every((o) =>
            selected.proof.objects.some(
              (x) =>
                x.source === o.source &&
                x.digest === o.digest &&
                x.sizeBytes === o.sizeBytes,
            ),
          )
        )
          return false;
        const prior = registrySources.find((r) => r.versionId === parentId);
        if (
          prior &&
          (prior.replicaId !== row.id || prior.targetRef !== row.location_ref)
        )
          return false;
        const ancestor = {
          versionId: parentId,
          replicaId: row.id,
          targetRef: row.location_ref,
          proof: proof.data,
        };
        if (!prior) {
          registrySources.push(ancestor);
          replicas.push(row);
        }
        if (!bindParents(ancestor, next)) return false;
      }
      return true;
    };
    if (!registrySources.slice().every((r) => bindParents(r, new Set())))
      return unavailable("environment_storage_staging", true);
    const locations = new Map<string, "local" | "site" | "remote">();
    if (disks)
      for (const v of [disks.system, ...disks.workspaces])
        for (const key of v.digests)
          locations.set(key, stagingLocation ?? "local");
    const fence = createHash("sha256")
      .update(
        JSON.stringify({
          consumerId,
          runtime: provider.runtimeIdentityId,
          registration: provider.registrationId,
          capability: capability.capabilityId,
          evidence: capability.evidenceId,
          disks: disks ?? null,
          newWorkspaces,
          network,
          replicas: replicas.map((r) => [r.id, r.evidence_json]).sort(),
          artifact: artifact?.content_digest ?? null,
          registrySources,
          stagingLocation,
        }),
      )
      .digest("hex");
    return {
      facts: {
        disk: { kind: "ready", fence },
        locations,
        ...(stagingLocation && { stageAtProvision: true as const }),
      },
      replicas,
      registrySources,
    };
  }

  async reserve(
    reservation: PlacementReservation,
    disks: EnvironmentDisks | undefined,
    binding: EnvironmentPlacementBinding,
  ): Promise<readonly Statement[]> {
    if (binding.kind !== "disk") return [];
    const { ticket, candidate, allocationId, leaseId, operationId } =
      reservation;
    const owner = ticket.consumerId;
    const observed = await this.read({
      consumerId: owner,
      candidate,
      contract: ticket.contract,
      disks,
      network: ticket.frozenSelection.network as Readonly<
        Record<string, unknown>
      >,
    });
    if (
      observed.facts.disk.kind !== "ready" ||
      observed.facts.disk.fence !== binding.fence
    )
      return [];
    const statements: Statement[] = [];
    let selected: CheckoutDiskSet;
    if (disks) selected = diskSet(disks);
    else {
      const artifact = await this.db.get<{
        content_digest: string;
        image_version_id: string;
        environment_kind: "container" | "vm";
        guest_os: "linux" | "windows" | "macos";
        architecture: "amd64" | "arm64";
      }>(
        "SELECT content_digest,image_version_id,environment_kind,guest_os,architecture FROM image_artifacts WHERE id=?",
        [reservation.check.artifactId],
      );
      if (!artifact || artifact.image_version_id !== ticket.imageVersionId)
        return [];
      const slots =
        ticket.contract.checkout?.mode === "new"
          ? (ticket.contract.checkout.workspaces ?? [])
          : [];
      const seeds = this.storage.prepareNew(owner, ticket.ticketId, {
        imageVersionId: ticket.imageVersionId,
        platform: {
          kind: artifact.environment_kind,
          os: artifact.guest_os,
          architecture: artifact.architecture,
        },
        digests: [artifact.content_digest],
        workspaceSeeds: slots.map(({ name }) => ({
          name,
          digests: [blankWorkspace],
        })),
      });
      selected = seeds.disks;
      statements.push(...seeds.statements);
    }
    const checkout: ResolvedCheckout = {
      fence: CheckoutOperationFenceSchema.parse({
        operationId,
        ticketId: ticket.ticketId,
        leaseId,
        allocationId,
        generation: 1,
        controlVersion: 1,
      }),
      disks: selected,
      restoreExecution: disks?.restoreExecution ?? "off",
      consumerId: owner,
      ...(disks?.checkoutId ? { checkoutId: disks.checkoutId } : {}),
      ...(observed.registrySources?.length
        ? { registrySources: observed.registrySources }
        : {}),
    };
    const guard = [
      selected.systemVersionId,
      ...selected.workspaces.map((w) => w.versionId),
    ].map(
      () =>
        "EXISTS(SELECT 1 FROM checkout_storage_pins WHERE owner_id=? AND pin_id=? AND version_id=?)",
    );
    const params: SqlValue[] = [
      ticket.ticketId,
      owner,
      allocationId,
      leaseId,
      operationId,
      JSON.stringify(checkout),
      binding.fence,
    ];
    for (const version of [
      selected.systemVersionId,
      ...selected.workspaces.map((w) => w.versionId),
    ])
      params.push(owner, ticket.ticketId, version);
    for (const r of observed.replicas) {
      guard.push(
        "EXISTS(SELECT 1 FROM checkout_storage_replicas WHERE owner_id=? AND id=? AND version_id=? AND evidence_json=?) AND NOT EXISTS(SELECT 1 FROM checkout_storage_reclaimed_replicas WHERE owner_id=? AND replica_id=?) AND NOT EXISTS(SELECT 1 FROM checkout_storage_local_evictions WHERE owner_id=? AND replica_id=?)",
      );
      params.push(
        owner,
        r.id,
        r.version_id,
        r.evidence_json,
        owner,
        r.id,
        owner,
        r.id,
      );
      if (r.kind === "registry") {
        guard.push(
          "NOT EXISTS(SELECT 1 FROM checkout_storage_registry_reclaim_grants WHERE owner_id=? AND replica_id=?)",
        );
        params.push(owner, r.id);
      }
    }
    statements.push({
      kind: "run",
      sql:
        "INSERT INTO checkout_storage_ticket_bindings(ticket_id,owner_id,allocation_id,lease_id,provision_operation_id,binding_json,placement_fence) SELECT ?,?,?,?,?,?,? WHERE " +
        guard.join(" AND "),
      params,
      expectChanges: 1,
    });
    return statements;
  }
}
