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
  RuntimeAgentTransportError,
  type RuntimeAgentJsonTransport,
} from "@hitchlet/runtime-client";
import { DesktopPackSchema, type DesktopPack } from "@hitchlet/contracts";
import { runtimeAgentTransport } from "./runtime-credentials.js";
import type { ResolveToolPackAtRuntime } from "@hitchlet/tooling";
import {
  leaseProfileRenewalBudgetMs,
  RuntimeLeaseProfileV2ReceiptSchema,
  RuntimeLeaseProfileV3ReceiptSchema,
  RuntimeLeaseProfileV3Schema,
  RuntimeLeaseProfileSchema,
  RuntimeLeaseProfileV1Schema,
  RuntimeLeaseProfileV1ReceiptSchema,
  type RuntimeLeaseProfile,
  type RuntimeLeaseProfileReceipt,
} from "@hitchlet/contracts/lease-monitoring";
import type { LeaseProfileRow } from "@hitchlet/sqlite/lease-monitoring";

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
      ([key, value]): boolean =>
        JSON.stringify(returned[key]) !== JSON.stringify(value),
    )
  )
    throw new Error("Runtime tool response identity mismatch");
  return result;
}

type SecretReader = Readonly<{ get(ref: string): Promise<string> }>;

/** Exchanges one profile batch using the existing Runtime transport and allocation target. */
export async function exchangeLeaseProfile(
  storage: Storage,
  secrets: SecretReader,
  row: LeaseProfileRow,
  enabled: boolean,
  terminalAck?: string,
): Promise<RuntimeLeaseProfileReceipt> {
  const installation = await storage.get<{ id: string }>(
    "SELECT installation_id AS id FROM installations WHERE singleton=1",
  );
  const runtime = await new SQLiteRuntimeBindings(storage).toolRuntime(
    row,
    !enabled,
  );
  if (!installation || !runtime?.managedToolSession) {
    if (!enabled) return { state: "off", samples: [] };
    throw new Error(
      "The current allocation has no managed profile tool session",
    );
  }
  const profile = NodeRuntimeConfigSchema.parse(runtime.runtimeProfile);
  const budget =
    terminalAck !== undefined || (enabled && row.state === "running")
      ? leaseProfileRenewalBudgetMs
      : 30_000;
  const transport = runtimeAgentTransport(profile, secrets, budget);
  const request = RuntimeLeaseProfileV3Schema.parse({
    installationId: installation.id,
    runtimeIdentityId: row.runtimeIdentityId,
    nativeEngineId: runtime.nativeEngineId,
    allocationId: row.allocationId,
    containerId: row.containerId,
    generation: row.generation,
    sessionId: row.sessionId,
    openedAtMs: row.openedAtMs,
    controllerNowMs: Date.now(),
    ...(terminalAck === undefined ? {} : { terminalAck }),
    enabled,
    ...(row.enabled === 1 && row.stopAtMs != null
      ? { stopAtMs: row.stopAtMs }
      : {}),
    intervalSeconds: row.intervalSeconds,
    ...(row.cursorStream !== null && row.cursorSequence !== null
      ? { cursor: { streamId: row.cursorStream, sequence: row.cursorSequence } }
      : {}),
  });
  return exchangeRuntimeLeaseProfile(
    transport,
    request,
    Date.now,
    () => performance.now(),
    budget,
  );
}

/** Measures the clock bounds over the authenticated exchange and negotiates older Runtime routes. */
export async function exchangeRuntimeLeaseProfile(
  transport: RuntimeAgentJsonTransport,
  request: RuntimeLeaseProfile,
  now: () => number = Date.now,
  monotonic: () => number = () => performance.now(),
  budget = 30_000,
): Promise<RuntimeLeaseProfileReceipt> {
  const began = monotonic();
  const remaining = (): number => {
    const left = budget - Math.ceil(monotonic() - began);
    if (left <= 0) throw new RuntimeAgentTransportError(true);
    return left;
  };
  const absent = (error: unknown): boolean =>
    error instanceof RuntimeAgentResponseError && error.statusCode === 404;

  try {
    const sentAt = now();
    const sentTick = monotonic();
    const receipt = RuntimeLeaseProfileV3ReceiptSchema.parse(
      await transport.exchangeJson(
        "/v3/lease-profile",
        { ...request, controllerNowMs: sentAt },
        remaining(),
      ),
    );
    const elapsed = Math.ceil(monotonic() - sentTick);
    const { sampleReceivedClockMs, sampleClockMs } = receipt;
    if (sampleReceivedClockMs === undefined || sampleClockMs === undefined) {
      if (receipt.samples.length > 0)
        throw new Error("Runtime profile samples have no clock bounds");
      return receipt;
    }
    const lower = sentAt - sampleReceivedClockMs - 1;
    const upper = sentAt + elapsed - sampleClockMs + 1;
    if (upper < lower)
      throw new Error("Runtime profile clock bounds are inconsistent");
    return {
      ...receipt,
      sampleCenterOffsetMs: Math.round((lower + upper) / 2),
      sampleClockUpperOffsetMs: upper,
    };
  } catch (error: unknown) {
    if (!absent(error) || request.terminalAck !== undefined) throw error;
  }

  const { terminalAck: _ack, ...v2 } = request;
  try {
    return RuntimeLeaseProfileV2ReceiptSchema.parse(
      await transport.exchangeJson(
        "/v2/lease-profile",
        RuntimeLeaseProfileSchema.parse(v2),
        remaining(),
      ),
    );
  } catch (error: unknown) {
    if (!absent(error)) throw error;
  }
  const { controllerNowMs: _time, stopAtMs: _stop, ...legacyInput } = v2;
  const { oom, ...legacy } = RuntimeLeaseProfileV1ReceiptSchema.parse(
    await transport.exchangeJson(
      "/v1/lease-profile",
      RuntimeLeaseProfileV1Schema.parse(legacyInput),
      remaining(),
    ),
  );
  return { ...legacy, ...(oom ? { ooms: [oom] } : {}) };
}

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
    transport: runtimeAgentTransport(profile, secrets, 30_000, revalidate),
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
    const { transport, request } = runtime;
    const release = await performRuntimeToolPackAction(transport, {
      ...request,
      kind: RuntimeToolPackKind.Resolve,
      toolId: remoteVncToolId,
    });
    if (release.kind !== RuntimeToolPackKind.Resolve) return;
    const desktops: Partial<Record<DesktopPack, string>> =
      release.desktopReleases ??
      (release.release ? { basic: release.release.digest } : {});
    return { transport, request, desktops };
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
    const { transport, request } = catalog;
    const result = await performRuntimeToolPackAction(transport, {
      ...request,
      requestId: randomUUID(),
      kind: RuntimeToolPackKind.Attach,
      toolId: remoteVncToolId,
      digest,
    });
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
    });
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
  const { managedToolSession, transport, request } = await requireToolRuntime(
    storage,
    secrets,
    installationId,
    target,
    revalidate,
  );
  if (!managedToolSession) return { managed: false };
  const result = await performRuntimeToolPackAction(transport, {
    ...request,
    kind: RuntimeToolPackKind.Resolve,
    toolId,
  });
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
  const { transport, request } = await requireToolRuntime(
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
): Promise<
  Extract<RuntimeToolPackResult, { kind: RuntimeToolPackKind.Detach }>
> {
  const { transport, request } = await requireToolRuntime(
    storage,
    secrets,
    installationId,
    target,
  );
  const result: RuntimeToolPackResult = await performRuntimeToolPackAction(
    transport,
    {
      ...request,
      kind: RuntimeToolPackKind.Detach,
      toolId,
    },
  );
  if (result.kind !== RuntimeToolPackKind.Detach)
    throw new Error("Unexpected tool detach response");
  return result;
}
