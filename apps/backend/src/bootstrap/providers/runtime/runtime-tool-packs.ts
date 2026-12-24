import type { ProvisionPlan } from "@hitchlet/execution-contract";
import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import { randomUUID } from "node:crypto";
import { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import {
  RuntimeToolPackKind,
  remoteVncToolId,
  runtimeToolPackActionSchema,
  runtimeToolPackResultSchema,
  type RuntimeToolPackAction,
  type RuntimeToolPackResult,
} from "@hitchlet/contracts/internal";
import type { Storage } from "@hitchlet/sqlite";
import {
  RuntimeAgentResponseError,
  type RuntimeAgentJsonTransport,
} from "@hitchlet/runtime-client";
import { DesktopPackSchema, type DesktopPack } from "@hitchlet/contracts";
import { runtimeAgentTransport } from "./runtime-credentials.js";
import { conflict } from "@hitchlet/contracts/application-errors";
import type { ResolveToolPackAtRuntime } from "@hitchlet/tooling";
/** Immutable Controller binding of a current owned Docker workload. */
export type DockerToolPackTarget = Readonly<{
  allocationId: string;
  generation: number;
  containerId: string;
  connectionRevisionId: string;
  runtimeIdentityId: string;
  nodeId: string;
}>;

/**
 * Calls the authenticated fixed Runtime tool route and binds the response to the command.
 * @param transport - Existing mTLS/Bearer Runtime transport.
 * @param action - Request issued for one allocation and Engine.
 * @param authority - Original authorization expiry or the active cleanup claimant's signal.
 * @returns Verified native mount facts for that action.
 */
export async function performRuntimeToolPackAction(
  transport: RuntimeAgentJsonTransport,
  action: RuntimeToolPackAction,
  authority: number | Readonly<{ signal: AbortSignal }>,
): Promise<RuntimeToolPackResult> {
  const request: RuntimeToolPackAction =
    runtimeToolPackActionSchema.parse(action);
  const result: RuntimeToolPackResult = runtimeToolPackResultSchema.parse(
    await transport.exchangeJson(
      "/v1/tool-pack-actions",
      request,
      typeof authority === "number" ? { deadlineMs: authority } : authority,
    ),
  );
  const returned: Record<string, unknown> = result;
  if (
    Object.entries(request).some(
      ([key, value]): boolean =>
        JSON.stringify(returned[key]) !== JSON.stringify(value),
    )
  )
    throw new Error("Runtime tool response identity mismatch");
  return result;
}

/**
 * Runs a provision or cleanup tool action under its owning operation.
 * @param transport - Selected Runtime transport.
 * @param action - Tool action bound to the original allocation.
 * @param plan - Original plan carrying the current operation authority.
 * @returns Verified Runtime outcome.
 */
export function performProvisionToolPackAction(
  transport: RuntimeAgentJsonTransport,
  action: RuntimeToolPackAction,
  plan: Pick<ProvisionPlan, "cleanupAuthorization" | "provisionClaim" | "deadlineMs">,
): Promise<RuntimeToolPackResult> {
  const claim = plan.cleanupAuthorization?.liveClaim;
  const provision = plan.deadlineMs === null ? plan.provisionClaim : undefined;
  const owner = claim ?? provision;
  const authority = owner ? { signal: owner.signal } : plan.deadlineMs;
  if (authority === null) throw new Error("Runtime tool activation requires current provision ownership");
  return performRuntimeToolPackAction(transport, action, authority);
}

type SecretReader = Readonly<{ get(ref: string): Promise<string> }>;

/**
 * Resolves the frozen tenant workload through the currently approved Runtime credentials.
 * @param storage - Controller SQLite storage.
 * @param secrets - Current versioned Runtime credentials.
 * @param installationId - This Controller's confirmed installation ID.
 * @param target - Original allocation and Docker workload from the lease ledger.
 * @param revalidate - Optional Lease authorization check after loading credentials.
 * @returns Current Runtime transport with a request bound to the exact Engine.
 */
async function resolveToolRuntime(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: DockerToolPackTarget,
  revalidate?: () => Promise<void>,
  includeReturned = false,
) {
  const runtime = await new SQLiteRuntimeBindings(storage).toolRuntime(
    target,
    includeReturned,
  );
  if (!runtime) return;
  const profile = NodeRuntimeConfigSchema.parse(runtime.runtimeProfile);
  return {
    transport: runtimeAgentTransport(profile, secrets, undefined, revalidate),
    deadlineMs: runtime.authorizedUntilMs,
    managedToolSession: runtime.managedToolSession,
    request: {
      requestId: randomUUID(),
      installationId,
      runtimeIdentityId: target.runtimeIdentityId,
      nativeEngineId: runtime.nativeEngineId,
      allocationId: target.allocationId,
      generation: target.generation,
      containerId: target.containerId,
    },
  };
}

async function requireToolRuntime(
  ...args: Parameters<typeof resolveToolRuntime>
) {
  const runtime = await resolveToolRuntime(...args);
  if (!runtime)
    throw new Error(
      "The original workload does not have a managed tool binding",
    );
  return runtime;
}

/** Mounts the selected desktop package using the allocation's existing tool binding. */
export class DockerVncTools {
  constructor(
    private readonly storage: Storage,
    private readonly secrets: SecretReader,
    private readonly installationId: () => Promise<string>,
  ) {}

  private async catalog(
    target: DockerToolPackTarget,
    revalidate?: () => Promise<void>,
  ) {
    const runtime = await resolveToolRuntime(
      this.storage,
      this.secrets,
      await this.installationId(),
      target,
      revalidate,
    );
    if (!runtime) return;
    const { transport, request, deadlineMs } = runtime;
    const release = await performRuntimeToolPackAction(transport, {
      ...request,
      kind: RuntimeToolPackKind.Resolve,
      toolId: remoteVncToolId,
    }, deadlineMs);
    if (release.kind !== RuntimeToolPackKind.Resolve) return;
    const desktops: Partial<Record<DesktopPack, string>> =
      release.desktopReleases ??
      (release.release ? { basic: release.release.digest } : {});
    return { transport, request, desktops, deadlineMs };
  }

  async available(target: DockerToolPackTarget) {
    const release = await this.catalog(target);
    return DesktopPackSchema.options.filter((desktop) =>
      Boolean(release?.desktops[desktop]),
    );
  }

  async attach(
    target: DockerToolPackTarget,
    desktop: DesktopPack,
    revalidate: () => Promise<void>,
  ) {
    const catalog = await this.catalog(target, revalidate);
    const digest = catalog?.desktops[desktop];
    if (!catalog || !digest) return;
    const { transport, request, deadlineMs } = catalog;
    const result = await performRuntimeToolPackAction(transport, {
      ...request,
      requestId: randomUUID(),
      kind: RuntimeToolPackKind.Attach,
      toolId: remoteVncToolId,
      digest,
    }, deadlineMs);
    if (result.kind !== RuntimeToolPackKind.Attach)
      throw new Error("Unexpected desktop mount response");
    return result.mount.target;
  }

  async detach(target: DockerToolPackTarget) {
    const runtime = await resolveToolRuntime(
      this.storage,
      this.secrets,
      await this.installationId(),
      target,
      undefined,
      true,
    );
    if (!runtime) return;
    const result = await performRuntimeToolPackAction(runtime.transport, {
      ...runtime.request,
      kind: RuntimeToolPackKind.Detach,
      toolId: remoteVncToolId,
    }, Date.now() + 30_000);
    if (result.kind !== RuntimeToolPackKind.Detach)
      throw new Error("Unexpected desktop detach response");
  }
}

/** Reads the default release from the original workload before the Controller pins it. */
export async function resolveDockerToolPack(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  ...[target, toolId, revalidate]: Parameters<ResolveToolPackAtRuntime>
): ReturnType<ResolveToolPackAtRuntime> {
  if (toolId === remoteVncToolId) return { managed: true, digest: null };
  const { managedToolSession, transport, request, deadlineMs } =
    await requireToolRuntime(
      storage,
      secrets,
      installationId,
      target,
      revalidate,
    );
  if (!managedToolSession) return { managed: false };
  const result = await performRuntimeToolPackAction(
    transport,
    {
      ...request,
      kind: RuntimeToolPackKind.Resolve,
      toolId,
    },
    deadlineMs,
  );
  if (result.kind !== RuntimeToolPackKind.Resolve || !result.managed)
    throw new Error("The allocation's frozen tool session was not verified");
  return { managed: true, digest: result.release?.digest ?? null };
}

/**
 * Attaches one pinned package inside the exact live workload through its Linux Runtime.
 * @param storage - Controller SQLite storage.
 * @param secrets - Current versioned Runtime credentials.
 * @param installationId - Confirmed Controller installation ID.
 * @param target - Original owned Docker workload from the active lease.
 * @param digest - Pinned content digest registered on the selected Runtime.
 * @param operationId - Durable application operation identity to reuse on retries.
 * @param toolId - Configured package key.
 * @param revalidate - Checks original owner, Lease and workload just before the request.
 * @returns Read-only mount evidence from the original container namespace.
 */
export async function attachDockerToolPack(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: DockerToolPackTarget,
  digest: string,
  operationId: string,
  toolId: string,
  revalidate: () => Promise<void>,
): Promise<
  Extract<RuntimeToolPackResult, { kind: RuntimeToolPackKind.Attach }>
> {
  if (toolId === remoteVncToolId)
    throw new Error(
      "The remote desktop package is managed by the desktop service",
    );
  const { transport, request, deadlineMs } = await requireToolRuntime(
    storage,
    secrets,
    installationId,
    target,
    revalidate,
  );
  const result: RuntimeToolPackResult = await performRuntimeToolPackAction(
    transport,
    {
      ...request,
      requestId: operationId,
      kind: RuntimeToolPackKind.Attach,
      digest,
      toolId,
    },
    deadlineMs,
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
 * @param toolId - Configured package key.
 * @returns Confirmation that the original workload no longer sees the binding.
 */
export async function detachDockerToolPack(
  storage: Storage,
  secrets: SecretReader,
  installationId: string,
  target: DockerToolPackTarget,
  toolId: string,
  operationId: string,
  revalidate: () => Promise<void>,
): Promise<
  Extract<RuntimeToolPackResult, { kind: RuntimeToolPackKind.Detach }>
> {
  const { transport, request, deadlineMs } = await requireToolRuntime(
    storage,
    secrets,
    installationId,
    target,
    revalidate,
  );
  const result = await performRuntimeToolPackAction(
    transport,
    {
      ...request,
      requestId: operationId,
      kind: RuntimeToolPackKind.Detach,
      toolId,
    },
    deadlineMs,
  ).catch((error: unknown) => {
    if (
      error instanceof RuntimeAgentResponseError &&
      error.diagnostic?.category === "tool_busy"
    )
      throw conflict("tool_busy");
    throw error;
  });
  if (result.kind !== RuntimeToolPackKind.Detach)
    throw new Error("Unexpected tool detach response");
  return result;
}
