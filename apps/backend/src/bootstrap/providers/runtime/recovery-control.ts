import { SQLiteRuntimeBindings } from "@hitchlet/sqlite/execution";
import { randomUUID } from "node:crypto";
import type { z } from "zod";
import type { NodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type { Storage } from "@hitchlet/sqlite";
import { probePortainer } from "@hitchlet/provider-portainer/probe";
import { runtimeClient } from "./runtime-credentials.js";

/** Read-only proof of credential revocation and immutable runtime ownership. */
export function recoveryControlVerifier(
  db: Storage,
  secrets: { get(ref: string): Promise<string> },
  client: (
    profile: z.infer<typeof NodeRuntimeConfigSchema>,
    secrets: { get(ref: string): Promise<string> },
  ) => Pick<ReturnType<typeof runtimeClient>, "storageFacts"> = runtimeClient,
) {
  const bindings = new SQLiteRuntimeBindings(db);
  const revision = async (id: string) => {
    const r = await bindings.recoveryRevision(id);
    if (!r) throw new Error("Recovery connection missing");
    return r;
  };
  return {
    async provider(oldId: string, newId: string) {
      const old = await revision(oldId),
        next = await revision(newId);
      const response = await fetch(new URL("/api/endpoints", old.endpointRef), {
        headers: { "X-API-Key": await secrets.get(old.secretVersionRef) },
        signal: AbortSignal.timeout(10000),
        redirect: "error",
      });
      if (![401, 403].includes(response.status))
        throw new Error("Old Portainer credential is not proven revoked");
      const evidence = await probePortainer({
        endpointUrl: next.endpointRef,
        environmentId: next.providerEndpointId,
        apiKey: await secrets.get(next.secretVersionRef),
      });
      if (
        evidence.engineId !== old.nativeEngineId ||
        evidence.engineId !== next.nativeEngineId
      )
        throw new Error("Recovery Engine identity changed");
    },
    async runtime(
      old: z.infer<typeof NodeRuntimeConfigSchema>,
      next: z.infer<typeof NodeRuntimeConfigSchema>,
      nodeId: string,
    ) {
      const row = await bindings.recoveryNode(nodeId);
      if (!row) throw new Error("Recovery Node missing");
      const request = {
        requestId: randomUUID(),
        installationId: row.installationId,
        runtimeIdentityId: row.runtimeIdentityId,
        nativeEngineId: row.nativeEngineId,
        mounts: [],
        inventory: true,
      };
      let rejected = false;
      try {
        await client(old, secrets).storageFacts(request);
      } catch (error) {
        rejected =
          error instanceof Error &&
          /^Runtime Agent returned HTTP (401|403)$/.test(error.message);
      }
      if (!rejected)
        throw new Error("Old Runtime bearer is not proven revoked");
      const facts = await client(next, secrets).storageFacts({
        ...request,
        requestId: randomUUID(),
      });
      // Runtime facts are authenticated independently from its numeric epoch. The
      // epoch is used only after old bearer rejection to pass the existing fence.
      if (!facts.inventory)
        throw new Error("Recovery requires complete owned inventory");
      const known = await bindings.recoveryAllocations(nodeId);
      const unknownResources = facts.inventory.filter(
        (item) =>
          !known.some(
            (a) =>
              a.allocationId === item.allocationId &&
              a.generation === item.generation &&
              a.contractHash === item.contractHash &&
              a.operationId === item.operationId,
          ),
      ).length;
      return { controllerEpoch: facts.controllerEpoch, unknownResources };
    },
  };
}
