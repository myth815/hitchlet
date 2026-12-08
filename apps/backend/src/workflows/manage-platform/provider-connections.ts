import { randomUUID } from "node:crypto";
import { z } from "zod";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import {
  TartConnectionInputSchema,
  HyperVConnectionInputSchema,
  type HyperVConnectionInput,
  type TartConnectionInput,
} from "@hitchlet/contracts/admin";
import type { TartFactsForRevision } from "../../bootstrap/providers/runtime/runtime-credentials.js";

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
    private readonly store: SQLiteProviderConnectionStore,
    private readonly tartFactsForRevision?: TartFactsForRevision,
    private readonly hyperVFactsForRevision?: import("../../bootstrap/providers/runtime/runtime-credentials.js").HyperVFactsForRevision,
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
    return null;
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
