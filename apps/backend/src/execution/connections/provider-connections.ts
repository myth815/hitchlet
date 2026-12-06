import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PortainerProbe } from "@hitchlet/provider-portainer";
import { SQLiteProviderConnectionStore } from "../../workflows/manage-platform/storage/admin-stores.js";
import {
  TartConnectionInputSchema,
  HyperVConnectionInputSchema,
  type HyperVConnectionInput,
  type TartConnectionInput,
} from "@hitchlet/contracts/admin";
import type { TartFactsForRevision } from "../adapters/runtime/runtime-credentials.js";

const DiscoveryIntentSchema = z
  .object({
    type: z.literal("portainer.discovery"),
    endpointUrl: z.string().url(),
    environmentId: z.string().regex(/^\d+$/),
    secretVersionRef: z.string().regex(/^secret:[a-f0-9]{32}$/),
  })
  .strict();
const ConnectionRevisionIntentSchema = z
  .object({
    type: z.literal("portainer.connection_revision"),
    connectionId: z.string().uuid(),
    endpointUrl: z.string().url(),
    environmentId: z.string().regex(/^\d+$/),
    secretVersionRef: z.string().regex(/^secret:[a-f0-9]{32}$/),
    expectedRuntimeIdentityId: z.string().uuid(),
  })
  .strict();
const TartDiscoveryIntentSchema = z
  .object({
    type: z.literal("tart.discovery"),
    runtimeIdentityId: z.string().uuid(),
    runtimeProfile: z.record(z.string(), z.unknown()),
    connectionId: z.string().uuid(),
    revisionId: z.string().uuid(),
  })
  .strict();

/** Read-only Portainer discovery and same-Engine revision use cases. Persistence stays behind the adapter. */
export class PortainerConnectionService {
  constructor(
    private readonly store: SQLiteProviderConnectionStore,
    private readonly probe: PortainerProbe,
    private readonly now = Date.now,
    private readonly allowLoopbackHttp = false,
    private readonly readSecret?: (versionRef: string) => Promise<string>,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    private readonly hyperVFactsForRevision?: import("../adapters/runtime/runtime-credentials.js").HyperVFactsForRevision,
  ) {}
  async discoverTart(input: TartConnectionInput & { operationId?: string }) {
    const operationId = input.operationId ?? randomUUID();
    const target = {
      runtimeIdentityId: input.runtimeIdentityId,
      runtimeProfile: input.runtimeProfile,
    };
    const started = await this.store.beginTartDiscovery(operationId, target);
    if (started.complete) return this.discoveryReceipt(operationId);
    try {
      if (!this.tartFactsForRevision)
        throw new Error("Tart Runtime facts probe is unavailable");
      const facts = await this.tartFactsForRevision({
        installationId: started.installationId,
        runtimeIdentityId: input.runtimeIdentityId,
        connectionRevisionId: started.revisionId,
        nodeId: started.connectionId,
        config: input.runtimeProfile,
      });
      if (facts.hostOS !== "macos" || facts.hostArch !== "arm64")
        throw new Error(
          "Tart Runtime facts do not match the requested namespace or host platform",
        );
      await this.store.completeTartDiscovery(
        operationId,
        target,
        started.connectionId,
        started.revisionId,
        facts,
      );
      return this.discoveryReceipt(operationId);
    } catch {
      await this.store.markUnknown(
        operationId,
        "tart_facts_unavailable_or_mismatched",
      );
      return this.discoveryReceipt(operationId);
    }
  }
  async discoverHyperV(
    input: HyperVConnectionInput & { operationId?: string },
  ) {
    const operationId = input.operationId ?? randomUUID();
    const target = {
      runtimeIdentityId: input.runtimeIdentityId,
      runtimeProfile: input.runtimeProfile,
    };
    const started = await this.store.beginTartDiscovery(
      operationId,
      target,
      "hyperv",
    );
    if (started.complete) return this.discoveryReceipt(operationId);
    try {
      if (!this.hyperVFactsForRevision)
        throw Error("Hyper-V facts unavailable");
      const facts = await this.hyperVFactsForRevision({
        installationId: started.installationId,
        runtimeIdentityId: input.runtimeIdentityId,
        connectionRevisionId: started.revisionId,
        nodeId: started.connectionId,
        config: input.runtimeProfile,
      });
      if (
        !facts.available ||
        facts.hostArchitecture !== "AMD64" ||
        facts.hostOS !== "windows" ||
        !facts.hostCpuCount ||
        !facts.hostMemoryBytes ||
        !facts.hyperVVersion
      )
        throw Error("Hyper-V host facts incomplete");
      await this.store.completeTartDiscovery(
        operationId,
        target,
        started.connectionId,
        started.revisionId,
        facts,
        "hyperv",
      );
    } catch {
      await this.store.markUnknown(
        operationId,
        "hyperv_facts_unavailable_or_mismatched",
      );
    }
    return this.discoveryReceipt(operationId);
  }
  async discover(input: {
    endpointUrl: string;
    environmentId: string;
    secretVersionRef: string;
    apiKey?: string;
    operationId?: string;
  }) {
    const target = normalizeTarget(input, this.allowLoopbackHttp),
      operationId = input.operationId ?? randomUUID();
    const started = await this.store.beginDiscovery(operationId, {
      ...target,
      secretVersionRef: input.secretVersionRef,
    });
    if (started.complete) return this.discoveryReceipt(operationId);
    try {
      const apiKey = await this.resolveSecret(
        input.secretVersionRef,
        input.apiKey,
      );
      const evidence = await this.probe({ ...target, apiKey });
      if (
        !evidence.engineId.trim() ||
        !evidence.dockerVersion ||
        !evidence.apiVersion ||
        !evidence.minimumApiVersion ||
        !evidence.portainerVersion
      )
        throw new Error(
          "Incomplete Portainer and Docker Engine identity/version evidence",
        );
      await this.store.completeDiscovery(
        operationId,
        { ...target, secretVersionRef: input.secretVersionRef },
        evidence,
      );
      return this.discoveryReceipt(operationId);
    } catch (error) {
      await this.store.markUnknown(operationId, "probe_failed");
      return this.discoveryReceipt(operationId);
    }
  }
  async proposeConnectionRevision(input: {
    connectionId: string;
    endpointUrl: string;
    environmentId: string;
    secretVersionRef: string;
    apiKey?: string;
    operationId?: string;
  }) {
    const target = normalizeTarget(input, this.allowLoopbackHttp),
      operationId = input.operationId ?? randomUUID();
    if (!/^secret:[a-f0-9]{32}$/.test(input.secretVersionRef))
      throw new RangeError("Invalid secret version reference");
    const started = await this.store.beginRevision(operationId, {
      connectionId: input.connectionId,
      ...target,
      secretVersionRef: input.secretVersionRef,
    });
    if (started.complete) return this.connectionRevisionReceipt(operationId);
    try {
      const apiKey = await this.resolveSecret(
        input.secretVersionRef,
        input.apiKey,
      );
      const evidence = await this.probe({ ...target, apiKey });
      if (
        !evidence.engineId.trim() ||
        !evidence.dockerVersion ||
        !evidence.apiVersion ||
        !evidence.minimumApiVersion ||
        !evidence.portainerVersion
      )
        throw new Error(
          "Incomplete Portainer and Docker Engine identity/version evidence",
        );
      const identity = await this.store.runtimeNativeId(
        started.expectedRuntimeIdentityId,
      );
      if (!identity || evidence.engineId !== String(identity.native_id))
        throw new Error(
          "Proposed endpoint authenticates as a different Engine",
        );
      await this.store.completeRevision(
        operationId,
        {
          connectionId: input.connectionId,
          ...target,
          secretVersionRef: input.secretVersionRef,
        },
        started.expectedRuntimeIdentityId,
        evidence,
      );
      return this.connectionRevisionReceipt(operationId);
    } catch (error) {
      await this.store.markUnknown(
        operationId,
        "probe_failed_or_identity_mismatch",
      );
      return this.connectionRevisionReceipt(operationId);
    }
  }
  activateConnectionRevision(
    ...args: Parameters<
      SQLiteProviderConnectionStore["activateConnectionRevision"]
    >
  ) {
    return this.store.activateConnectionRevision(...args);
  }
  async retryDiscovery(operationId: string) {
    const operation = await this.store.discoveryOperation(operationId);
    if (!operation || typeof operation.intent_json !== "string") return null;
    const rawIntent: unknown = JSON.parse(String(operation.intent_json));
    if (
      rawIntent &&
      typeof rawIntent === "object" &&
      !Array.isArray(rawIntent) &&
      (rawIntent as Record<string, unknown>).type === "tart.discovery"
    ) {
      const intent = TartDiscoveryIntentSchema.parse(rawIntent);
      return this.discoverTart({
        ...TartConnectionInputSchema.parse({
          runtimeIdentityId: intent.runtimeIdentityId,
          runtimeProfile: intent.runtimeProfile,
        }),
        operationId,
      });
    }
    if (
      rawIntent &&
      typeof rawIntent === "object" &&
      !Array.isArray(rawIntent) &&
      (rawIntent as Record<string, unknown>).type === "hyperv.discovery"
    ) {
      const intent = rawIntent as Record<string, unknown>;
      return this.discoverHyperV({
        ...HyperVConnectionInputSchema.parse({
          backendKind: "hyperv",
          runtimeIdentityId: intent.runtimeIdentityId,
          runtimeProfile: intent.runtimeProfile,
        }),
        operationId,
      });
    }
    const intent = DiscoveryIntentSchema.parse(rawIntent);
    return this.discover({
      endpointUrl: intent.endpointUrl,
      environmentId: intent.environmentId,
      secretVersionRef: intent.secretVersionRef,
      operationId,
    });
  }
  async discoveryReceipt(operationId: string) {
    const operation = await this.store.discoveryOperation(operationId);
    if (!operation) return null;
    return {
      operationId: String(operation.id),
      state: String(operation.state),
      createdAtMs: Number(operation.created_at_ms),
      updatedAtMs: Number(operation.updated_at_ms),
      retryable: operation.state === "unknown",
      result: safeDiscoveryResult(operation.result_json),
    };
  }
  async retryConnectionRevision(operationId: string) {
    const operation = await this.store.connectionRevisionOperation(operationId);
    if (!operation || typeof operation.intent_json !== "string") return null;
    const intent = ConnectionRevisionIntentSchema.parse(
      JSON.parse(String(operation.intent_json)),
    );
    return this.proposeConnectionRevision({
      connectionId: intent.connectionId,
      endpointUrl: intent.endpointUrl,
      environmentId: intent.environmentId,
      secretVersionRef: intent.secretVersionRef,
      operationId,
    });
  }
  async connectionRevisionReceipt(operationId: string) {
    const operation = await this.store.connectionRevisionOperation(operationId);
    if (!operation) return null;
    return {
      operationId: String(operation.id),
      state: String(operation.state),
      createdAtMs: Number(operation.created_at_ms),
      updatedAtMs: Number(operation.updated_at_ms),
      retryable: operation.state === "unknown",
      result: safeDiscoveryResult(operation.result_json),
    };
  }
  private async resolveSecret(versionRef: string, apiKey?: string) {
    if (apiKey) return apiKey;
    if (!this.readSecret) throw new Error("Secret store is unavailable");
    return this.readSecret(versionRef);
  }
}
function normalizeTarget(
  input: {
    endpointUrl: string;
    environmentId: string;
    secretVersionRef: string;
  },
  allowLoopbackHttp: boolean,
) {
  const endpoint = new URL(input.endpointUrl);
  if (
    !["https:", "http:"].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.hash ||
    endpoint.search
  )
    throw new RangeError("Invalid Portainer endpoint URL");
  if (endpoint.pathname !== "/")
    throw new RangeError(
      "Portainer endpoint URLs must not include a base path",
    );
  if (
    endpoint.protocol === "http:" &&
    (!allowLoopbackHttp ||
      !["localhost", "127.0.0.1", "::1"].includes(endpoint.hostname))
  )
    throw new RangeError(
      "Portainer HTTP requires explicit loopback development configuration",
    );
  if (
    !/^\d+$/.test(input.environmentId) ||
    input.environmentId === "0" ||
    !/^secret:[a-f0-9]{32}$/.test(input.secretVersionRef)
  )
    throw new RangeError("Invalid environment or secret version reference");
  return {
    endpointUrl: endpoint.toString().replace(/\/$/, ""),
    environmentId: input.environmentId,
  };
}

function safeDiscoveryResult(value: unknown) {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      return null;
    const result = parsed as Record<string, unknown>;
    return {
      ...(typeof result.connectionId === "string"
        ? { connectionId: result.connectionId }
        : {}),
      ...(typeof result.engineId === "string"
        ? { engineId: result.engineId }
        : {}),
      ...(typeof result.connectionRevisionId === "string"
        ? { connectionRevisionId: result.connectionRevisionId }
        : {}),
      ...(typeof result.revision === "number"
        ? { revision: result.revision }
        : {}),
      ...(typeof result.duplicateRuntime === "boolean"
        ? { duplicateRuntime: result.duplicateRuntime }
        : {}),
      ...(typeof result.code === "string" ? { errorCode: result.code } : {}),
    };
  } catch {
    return null;
  }
}
