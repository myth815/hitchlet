import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  TartConnectionInputSchema,
  HyperVConnectionInputSchema,
  type HyperVConnectionInput,
  type TartConnectionInput,
} from "@hitchlet/contracts/admin";
import type {
  HyperVFactsForRevision,
  ProviderConnectionStore,
  TartFactsForRevision,
} from "@hitchlet/inventory";

const TartDiscoveryIntentSchema = z
  .object({
    type: z.literal("tart.discovery"),
    runtimeIdentityId: z.string().uuid(),
    runtimeProfile: z.record(z.string(), z.unknown()),
    connectionId: z.string().uuid(),
    revisionId: z.string().uuid(),
  })
  .strict();

/** Authenticates native VM runtimes and reads their durable discovery receipts. */
export class NativeConnectionService {
  constructor(
    private readonly store: ProviderConnectionStore,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    private readonly hyperVFactsForRevision?: HyperVFactsForRevision,
  ) {}
  async discoverTart(input: TartConnectionInput & { operationId?: string }) {
    const operationId = input.operationId ?? randomUUID();
    const target = {
      runtimeIdentityId: input.runtimeIdentityId,
      runtimeProfile: input.runtimeProfile as Readonly<Record<string, unknown>>,
    };
    const started = await this.store.beginDiscovery(
      operationId,
      target,
      "tart",
    );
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
      await this.store.completeDiscovery(
        operationId,
        target,
        started.connectionId,
        started.revisionId,
        facts,
        "tart",
      );
      return this.discoveryReceipt(operationId);
    } catch {
      await this.store.markDiscoveryUnknown(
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
      runtimeProfile: input.runtimeProfile as Readonly<Record<string, unknown>>,
    };
    const started = await this.store.beginDiscovery(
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
      await this.store.completeDiscovery(
        operationId,
        target,
        started.connectionId,
        started.revisionId,
        facts,
        "hyperv",
      );
    } catch {
      await this.store.markDiscoveryUnknown(
        operationId,
        "hyperv_facts_unavailable_or_mismatched",
      );
    }
    return this.discoveryReceipt(operationId);
  }
  async retryDiscovery(operationId: string) {
    const operation = await this.store.findDiscovery(operationId);
    if (!operation) return null;
    const rawIntent: unknown = operation.intent;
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
    return null;
  }
  async discoveryReceipt(operationId: string) {
    const operation = await this.store.findDiscovery(operationId);
    if (!operation) return null;
    return {
      operationId: operation.operationId,
      state: operation.state,
      createdAtMs: operation.createdAtMs,
      updatedAtMs: operation.updatedAtMs,
      retryable: operation.state === "unknown",
      result: safeDiscoveryResult(operation.result),
    };
  }
}
function safeDiscoveryResult(value: unknown) {
  let candidate = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate);
    } catch {
      return null;
    }
  }
  if (
    typeof candidate !== "object" ||
    candidate === null ||
    Array.isArray(candidate)
  )
    return null;
  const result = candidate as Record<string, unknown>;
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
}
