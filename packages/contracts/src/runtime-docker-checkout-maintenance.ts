import { z } from "zod";
import {
  CheckoutOperationFenceSchema,
  CapturePlanSchema,
  StoppedCheckoutProofSchema,
} from "./checkout-runtime.js";
import { boundEngineStorageSchema } from "./runtime-engine-workspace.js";
const challenge = z
  .object({
    verificationId: z.uuid(),
    registrationId: z.uuid(),
    installationId: z.string(),
    controllerEpoch: z.number().int().positive(),
    nodeId: z.uuid(),
    machineId: z.uuid(),
    runtimeIdentityId: z.string(),
    nativeRuntimeId: z.string(),
    connectionRevisionId: z.string(),
    backendKind: z.literal("docker"),
  })
  .strict();
const imageId = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const identity = {
  requestId: z.uuid(),
  installationId: z.string(),
  runtimeIdentityId: z.string(),
  nativeEngineId: z.string(),
  storage: boundEngineStorageSchema,
};
const target = CapturePlanSchema.shape.targets.element;
export const DockerNativeCheckoutVerificationSchema = z
  .object({
    source: challenge,
    completionEvidenceId: z.uuid(),
    combinations: z
      .array(
        z
          .object({
            capabilityId: z.uuid(),
            evidenceId: z.uuid(),
            kind: z.literal("container"),
            architecture: z.enum(["arm64", "amd64"]),
            guestOs: z.literal("linux"),
            accelerators: z.array(z.never()),
            network: z
              .object({
                isolation: z.literal("trusted"),
                enforcePolicy: z.literal(false),
                managedProject: z.literal(false),
              })
              .strict(),
            networkEvidenceId: z.uuid(),
            capturePlan: CapturePlanSchema,
            stopped: StoppedCheckoutProofSchema,
            restoredDisks: z.array(
              z.object({ replicaId: z.uuid(), evidenceId: z.uuid() }).strict(),
            ),
            cleanupEvidenceId: z.uuid(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();
export const RuntimeDockerCheckoutMaintenanceRequestSchema =
  z.discriminatedUnion("action", [
    z
      .object({
        ...identity,
        action: z.literal("checkout.qualify"),
        challenge,
        imageId,
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.literal("checkout.reclaim"),
        grantId: z.uuid(),
        fence: CheckoutOperationFenceSchema,
        target,
        stopPointId: z.uuid(),
        evidenceId: z.uuid(),
        locationRef: z.string(),
        system: z
          .object({
            imageId,
            parentImageId: imageId,
            workloadId: z.string().regex(/^[a-f0-9]{64}$/u),
          })
          .strict()
          .optional(),
      })
      .strict(),
  ]);
export const RuntimeDockerCheckoutMaintenanceResultSchema =
  z.discriminatedUnion("action", [
    z
      .object({
        ...identity,
        action: z.literal("checkout.qualify"),
        receipt: DockerNativeCheckoutVerificationSchema,
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.literal("checkout.reclaim"),
        grantId: z.uuid(),
        evidenceId: z.uuid(),
        absent: z.literal(true),
      })
      .strict(),
  ]);
export type RuntimeDockerCheckoutMaintenanceRequest = z.infer<
  typeof RuntimeDockerCheckoutMaintenanceRequestSchema
>;
export type RuntimeDockerCheckoutMaintenanceResult = z.infer<
  typeof RuntimeDockerCheckoutMaintenanceResultSchema
>;
export type DockerNativeCheckoutVerification = z.infer<
  typeof DockerNativeCheckoutVerificationSchema
>;
