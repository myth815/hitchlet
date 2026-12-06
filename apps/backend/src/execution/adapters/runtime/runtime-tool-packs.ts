import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import {
  RuntimeToolPackKind,
  runtimeToolPackActionSchema,
  runtimeToolPackResultSchema,
  runtimeToolRoot,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import type { Storage } from "../../../persistence/index.js";
import type { ProvisionPlan } from "../../ports/execution-port.js";
import type { RuntimeAgentJsonTransport } from "./runtime-network-client.js";
import { runtimeAgentTransport } from "./runtime-credentials.js";

/** Immutable Controller binding of a current owned Docker workload. */
export type PortainerToolPackTarget = Readonly<{
  allocationId: string;
  generation: number;
  containerId: string;
  connectionRevisionId: string;
  runtimeIdentityId: string;
  nodeId: string;
}>;

/**
 * Tests the tool capability frozen when the tenant workload was reserved.
 * @param plan - Provider plan built from the original provision transaction.
 * @returns Whether a dedicated ToolPack binding is part of this container.
 */
export function hasPortainerToolRoot(plan: ProvisionPlan): boolean {
  const profile: unknown = plan.runtimeConfig?.runtimeProfile;
  return (
    plan.identity.purpose === "tenant" &&
    plan.containerRole !== "gateway" &&
    typeof profile === "object" &&
    profile !== null &&
    "toolPacksEnabled" in profile &&
    profile.toolPacksEnabled === true
  );
}

/**
 * Verifies that the Runtime source belongs to the exact provision generation.
 * @param source - Host path returned by the Runtime Agent or Docker inspect.
 * @param plan - Workload ownership and allocation generation.
 * @returns Whether the path is canonical and keyed to this allocation.
 */
export function matchesToolRootSource(
  source: string,
  plan: ProvisionPlan,
): boolean {
  return (
    source.startsWith("/") &&
    posix.normalize(source) === source &&
    posix.basename(source) ===
      `${plan.identity.allocationId}-${plan.identity.generation}` &&
    posix.basename(posix.dirname(source)) === "allocations"
  );
}

/**
 * Builds the dedicated extra binding without changing ordinary data mounts.
 * @param source - Protected, shared host directory prepared for this allocation.
 * @returns Docker mount configuration limited to one-way child propagation.
 */
export function containerToolRootMount(source: string) {
  return {
    Type: "bind",
    Source: source,
    Target: runtimeToolRoot,
    ReadOnly: true,
    BindOptions: { Propagation: "rslave" },
  } as const;
}

/**
 * Calls the authenticated fixed Runtime tool route and binds the response to the command.
 * @param transport - Existing mTLS/Bearer Runtime transport.
 * @param action - Request issued for one allocation and Engine.
 * @returns Verified native mount facts for that action.
 */
export async function performRuntimeToolPackAction(
  transport: RuntimeAgentJsonTransport,
  action: RuntimeToolPackAction,
): Promise<RuntimeToolPackResult> {
  const request: RuntimeToolPackAction =
    runtimeToolPackActionSchema.parse(action);
  const result: RuntimeToolPackResult = runtimeToolPackResultSchema.parse(
    await transport.exchangeJson("/v1/tool-pack-actions", request),
  );
  const returned: Record<string, unknown> = result;
  if (
    Object.entries(request).some(
      ([key, value]): boolean => returned[key] !== value,
    )
  )
    throw new Error("Runtime tool response identity mismatch");
  return result;
}

type ToolRuntimeRow = Readonly<{ native_id: string; config_json: string }>;
type SecretReader = Readonly<{ get(ref: string): Promise<string> }>;

/**
 * Resolves the frozen tenant workload through the currently approved Runtime credentials.
 * @param storage - Controller SQLite storage.
 * @param secrets - Current versioned Runtime credentials.
 * @param installationId - This Controller's confirmed installation ID.
 * @param target - Original allocation and Docker workload from the lease ledger.
 * @returns Current Runtime transport with a request bound to the exact Engine.
 */
async function resolveToolRuntime(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: PortainerToolPackTarget,
) {
  const row: ToolRuntimeRow | undefined = await storage.get<ToolRuntimeRow>(
    `SELECT ri.native_id,n.config_json FROM allocations a
       JOIN nodes n ON n.id=a.node_id AND n.runtime_identity_id=a.runtime_identity_id
       JOIN runtime_identities ri ON ri.id=n.runtime_identity_id
       JOIN managed_resources m ON m.allocation_id=a.id AND m.generation=a.generation
       JOIN operations o ON o.allocation_id=a.id AND o.generation=a.generation
       WHERE a.id=? AND a.generation=? AND a.node_id=? AND ri.id=? AND a.purpose='tenant'
         AND a.desired_state='present' AND a.observed_state='running' AND n.backend_kind='portainer'
         AND m.kind='container' AND m.ownership='owned' AND m.observed_state='present' AND m.provider_id=?
         AND COALESCE(json_extract(m.details_json,'$.memberName'),'workload')='workload'
         AND o.kind='allocation.provision' AND o.state='succeeded' AND o.connection_revision_id=?
         AND json_extract(o.intent_json,'$.runtimeConfig.runtimeProfile.toolPacksEnabled')=1`,
    [
      target.allocationId,
      target.generation,
      target.nodeId,
      target.runtimeIdentityId,
      target.containerId,
      target.connectionRevisionId,
    ],
  );
  if (
    !row ||
    typeof row.native_id !== "string" ||
    typeof row.config_json !== "string"
  )
    throw new Error(
      "The original workload does not have a managed tool binding",
    );
  const profile = NodeRuntimeConfigSchema.parse(
    JSON.parse(row.config_json).runtimeProfile,
  );
  return {
    transport: runtimeAgentTransport(profile, secrets, 30_000),
    request: {
      requestId: randomUUID(),
      installationId,
      runtimeIdentityId: target.runtimeIdentityId,
      nativeEngineId: row.native_id,
      allocationId: target.allocationId,
      generation: target.generation,
      containerId: target.containerId,
    },
  };
}

/**
 * Attaches one pinned package inside the exact live workload through its Linux Runtime.
 * @param storage - Controller SQLite storage.
 * @param secrets - Current versioned Runtime credentials.
 * @param installationId - Confirmed Controller installation ID.
 * @param target - Original owned Docker workload from the active lease.
 * @param digest - Pinned content digest registered on the selected Runtime.
 * @param operationId - Durable application operation identity to reuse on retries.
 * @returns Read-only mount evidence from the original container namespace.
 */
export async function attachPortainerToolPack(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: PortainerToolPackTarget,
  digest: string,
  operationId: string,
): Promise<
  Extract<RuntimeToolPackResult, { kind: RuntimeToolPackKind.Attach }>
> {
  const { transport, request } = await resolveToolRuntime(
    storage,
    secrets,
    installationId,
    target,
  );
  const result: RuntimeToolPackResult = await performRuntimeToolPackAction(
    transport,
    {
      ...request,
      requestId: operationId,
      kind: RuntimeToolPackKind.Attach,
      digest,
    },
  );
  if (result.kind !== RuntimeToolPackKind.Attach)
    throw new Error("Unexpected tool mount response");
  return result;
}

/**
 * Removes the tool binding while preserving the original running Docker workload.
 * @param storage - Controller SQLite storage.
 * @param secrets - Current versioned Runtime credentials.
 * @param installationId - Confirmed Controller installation ID.
 * @param target - Original owned Docker workload from the active lease.
 * @returns Confirmation that the original workload no longer sees the binding.
 */
export async function detachPortainerToolPack(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: PortainerToolPackTarget,
): Promise<
  Extract<RuntimeToolPackResult, { kind: RuntimeToolPackKind.Detach }>
> {
  const { transport, request } = await resolveToolRuntime(
    storage,
    secrets,
    installationId,
    target,
  );
  const result: RuntimeToolPackResult = await performRuntimeToolPackAction(
    transport,
    { ...request, kind: RuntimeToolPackKind.Detach },
  );
  if (result.kind !== RuntimeToolPackKind.Detach)
    throw new Error("Unexpected tool detach response");
  return result;
}
