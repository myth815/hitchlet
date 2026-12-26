import { z } from "zod";
import {
  type HyperVInteractiveReceipt,
  hyperVRuntimeCredentialResponseSchema,
  type HyperVInspection,
  type HyperVConsoleResult,
  hyperVRuntimeActionRequestSchema,
  hyperVRuntimeActionResponseSchema,
  hyperVRuntimeConsoleResponseSchema,
  hyperVRuntimeFactsRequestSchema,
  hyperVRuntimeFactsResponseSchema,
  hyperVActionIdentity,
} from "@hitchlet/contracts/internal";
import type {
  HyperVLocalDriver,
  HyperVProvisionAttempt,
} from "./drivers/hyperv.js";
import type { FileJournal } from "./journal.js";
import {
  createVmRuntimeOperations,
  createVmRuntimeServer,
  type VmRuntimeServerConfig,
} from "./vm-server.js";

/** Internal composition only; it does not register rentable Hyper-V capability. */
export function createHyperVRuntimeOperations(
  config: Pick<
    VmRuntimeServerConfig,
    "installationId" | "runtimeIdentityId" | "nativeRuntimeNamespaceId"
  >,
  driver: Pick<
    HyperVLocalDriver,
    | "inspect"
    | "reconcile"
    | "stop"
    | "power"
    | "destroy"
    | "facts"
    | "bootstrapApply"
    | "consoleCredentials"
    | "console"
  >,
  journal: FileJournal,
  templates: () => Promise<
    import("@hitchlet/contracts/internal").HyperVTemplateProof[]
  > = async () => [],
) {
  return createVmRuntimeOperations(config, journal, {
    actionRequest: hyperVRuntimeActionRequestSchema,
    actionResponse: z.union([
      hyperVRuntimeActionResponseSchema,
      hyperVRuntimeConsoleResponseSchema,
      hyperVRuntimeCredentialResponseSchema,
    ]),
    factsRequest: hyperVRuntimeFactsRequestSchema,
    factsResponse: hyperVRuntimeFactsResponseSchema,
    identity: hyperVActionIdentity,
    facts: async ({ storagePath }) => ({
      ...(await driver.facts(storagePath)),
      nativeRuntimeNamespaceId: config.nativeRuntimeNamespaceId,
      templates: await templates(),
    }),
    execute: async (
      action,
      controllerEpoch,
      signal,
    ): Promise<
      HyperVInspection | HyperVConsoleResult | HyperVInteractiveReceipt
    > => {
      const attempt: HyperVProvisionAttempt | undefined =
        "provisionAttemptId" in action && action.provisionAttemptId
          ? { id: action.provisionAttemptId, controllerEpoch, signal }
          : undefined;
      return action.kind === "power"
        ? driver.power(action.identity, action.target, action.action)
        : action.kind === "console.credentials"
          ? driver.consoleCredentials(action.request)
          : action.kind === "console"
            ? driver.console(action.request)
            : action.kind === "bootstrap.apply"
              ? driver.bootstrapApply(action.request, attempt)
              : action.kind === "reconcile"
                ? driver.reconcile(action.request, attempt)
                : action.kind === "inspect"
                  ? driver.inspect(
                      action.identity,
                      action.expectedVmId,
                      attempt,
                    )
                  : action.kind === "destroy"
                    ? driver.destroy(
                        action.identity,
                        action.orphanedVmId,
                        action.projectDisposition,
                      )
                    : driver.stop(action.identity, action.projectDisposition);
    },
  });
}

export function createHyperVRuntimeServer(
  config: VmRuntimeServerConfig,
  driver: Pick<
    HyperVLocalDriver,
    | "inspect"
    | "reconcile"
    | "stop"
    | "power"
    | "destroy"
    | "facts"
    | "bootstrapApply"
    | "consoleCredentials"
    | "console"
  >,
  journal: FileJournal,
  templates: () => Promise<
    import("@hitchlet/contracts/internal").HyperVTemplateProof[]
  > = async () => [],
) {
  return createVmRuntimeServer(
    config,
    "hyperv",
    createHyperVRuntimeOperations(config, driver, journal, templates),
  );
}
