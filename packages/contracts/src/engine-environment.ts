import { z } from "zod";
import { ExactAcquireRequestSchema } from "./schemas.js";
import { VmEngineSetupReceiptSchema } from "./vm-engine-setup.js";
import { EngineDeploymentReceiptSchema } from "./engine-deployment.js";

/** An environment request whose machine and engine will be fixed by the workflow. */
export const EngineEnvironmentRequestSchema = ExactAcquireRequestSchema.refine(
  (request) =>
    "versionId" in request.image &&
    (request.kind === "vm" ||
      ((!request.guestOs || request.guestOs === "linux") &&
        request.resources.isolation !== "virtual_machine")) &&
    request.allowedMachineIds === undefined &&
    request.allowedNodeIds === undefined &&
    request.allowedProviders === undefined &&
    request.siteIds === undefined,
  {
    message: "Choose an immutable image version for the selected host",
  },
);

/** Stable request state until the normal Ticket lifecycle takes over. */
export const EngineEnvironmentReceiptSchema = z
  .object({
    id: z.uuid(),
    machineId: z.uuid(),
    clientRef: z.string().nullable(),
    phase: z.enum([
      "waiting_for_engine",
      "waiting_for_qualification",
      "submitting_ticket",
      "ticket_submitted",
      "failed",
    ]),
    nodeId: z.uuid().nullable(),
    ticketId: z.uuid().nullable(),
    issue: z
      .union([
        EngineDeploymentReceiptSchema.shape.issue.unwrap(),
        VmEngineSetupReceiptSchema.shape.issue.unwrap(),
        z.enum([
          "target_unavailable",
          "invalid_request",
          "environment_unsupported",
          "not_found",
          "queue_limit_exceeded",
        ]),
      ])
      .nullable(),
  })
  .strict();

export const EngineEnvironmentReceiptsSchema =
  EngineEnvironmentReceiptSchema.array();

export type EngineEnvironmentRequest = z.output<
  typeof EngineEnvironmentRequestSchema
>;
export type EngineEnvironmentReceipt = z.output<
  typeof EngineEnvironmentReceiptSchema
>;
