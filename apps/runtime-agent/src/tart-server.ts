import {
  tartRuntimeActionRequestSchema,
  tartRuntimeActionResponseSchema,
  tartRuntimeFactsRequestSchema,
  tartRuntimeFactsResponseSchema,
  type TartRuntimeFacts,
} from "@hitchlet/contracts/internal";
import type { FileJournal } from "./journal.js";
import type { TartLocalDriver } from "./drivers/tart.js";
import {
  createVmRuntimeOperations,
  createVmRuntimeServer,
  type VmRuntimeServerConfig,
} from "./vm-server.js";
export type TartRuntimeServerConfig = VmRuntimeServerConfig;
type TartActions = Pick<
  TartLocalDriver,
  | "power"
  | "inspect"
  | "reconcile"
  | "bootstrapApply"
  | "destroy"
  | "revokeNetwork"
> &
  Partial<Pick<TartLocalDriver, "projectNetwork">>;
export function createTartRuntimeOperations(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  return createVmRuntimeOperations(config, journal, {
    actionRequest: tartRuntimeActionRequestSchema,
    actionResponse: tartRuntimeActionResponseSchema,
    factsRequest: tartRuntimeFactsRequestSchema,
    factsResponse: tartRuntimeFactsResponseSchema,
    facts: ({ storagePath }) => facts(storagePath),
    identity: (action) =>
      action.kind === "reconcile" ? action.request.identity : action.identity,
    execute: async (action) => {
      switch (action.kind) {
        case "power":
          return driver.power(action.identity, action.target, action.action);
        case "inspect":
          return driver.inspect(action.identity);
        case "reconcile":
          return driver.reconcile(action.request);
        case "bootstrap.apply":
          return driver.bootstrapApply(action.identity, action.request);
        case "network.project":
          if (!driver.projectNetwork) throw Error("guest_project_unavailable");
          return driver.projectNetwork(action.identity, action.request);
        case "network.revoke":
          return driver.revokeNetwork(
            action.identity,
            action.network,
            action.projectDisposition,
          );
        case "destroy":
          return driver.destroy(action.identity, action.projectDisposition);
      }
    },
  });
}

export function createTartRuntimeServer(
  config: TartRuntimeServerConfig,
  driver: TartActions,
  journal: FileJournal,
  facts: (storagePath?: string) => Promise<TartRuntimeFacts>,
) {
  return createVmRuntimeServer(
    config,
    "tart",
    createTartRuntimeOperations(config, driver, journal, facts),
  );
}
