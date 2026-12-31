import { z } from "zod";
import {
  CheckoutOperationFenceSchema,
  CapturePlanSchema,
} from "./checkout-runtime.js";
import { boundEngineStorageSchema } from "./runtime-engine-workspace.js";
const path = z
  .string()
  .startsWith("/")
  .refine(
    (p) =>
      !/[,:\\\u0000\r\n]/u.test(p) &&
      !p.split("/").some((s) => s === "." || s === ".."),
  );
const volume = z.string().regex(/^hitchlet-[a-z0-9-]+$/u);
export const DockerBlankSeedWitnessSchema = z.strictObject({
  ownerId: z.uuid(),
  versionId: z.uuid(),
  replicaId: z.uuid(),
  slotId: z.uuid(),
  relativeDir: z.string().regex(/^\.hitchlet-checkout-[a-zA-Z0-9-]+\/blank$/u),
});
export type DockerBlankSeedWitness = z.infer<
  typeof DockerBlankSeedWitnessSchema
>;
export const DockerCheckoutWorkspaceInputSchema = z
  .object({
    slotId: z.uuid(),
    versionId: z.uuid(),
    volumeName: volume,
    target: path,
    lowerDirs: z.array(path).min(1),
    blankSeed: DockerBlankSeedWitnessSchema.optional(),
  })
  .strict();
export const DockerCheckoutWorkspaceBranchSchema =
  DockerCheckoutWorkspaceInputSchema.omit({
    lowerDirs: true,
    blankSeed: true,
  }).extend({
    options: z
      .object({
        type: z.literal("overlay"),
        device: z.literal("overlay"),
        o: z.string(),
      })
      .strict(),
  });
const identity = {
  requestId: z.uuid(),
  installationId: z.string(),
  runtimeIdentityId: z.string(),
  nativeEngineId: z.string(),
  storage: boundEngineStorageSchema,
};
const base = z.object({
  ...identity,
  fence: CheckoutOperationFenceSchema,
  input: DockerCheckoutWorkspaceInputSchema,
});
const transfer = z
  .object({ replicaId: z.uuid(), stopPointId: z.uuid(), evidenceId: z.uuid() })
  .strict();
export const RuntimeDockerCheckoutRequestSchema = z.discriminatedUnion(
  "action",
  [
    base.extend({ action: z.literal("checkout.prepare") }).strict(),
    base.extend({ action: z.literal("checkout.inspect") }).strict(),
    base
      .extend({
        action: z.literal("checkout.protect"),
        target: CapturePlanSchema.shape.targets.element,
        stopPointId: z.uuid(),
      })
      .strict(),
    base
      .extend({
        action: z.literal("checkout.settle"),
        transfer: transfer.optional(),
      })
      .strict(),
  ],
);
export const RuntimeDockerCheckoutResultSchema = z.discriminatedUnion(
  "action",
  [
    z
      .object({
        ...identity,
        action: z.literal("checkout.prepare"),
        branch: DockerCheckoutWorkspaceBranchSchema,
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.literal("checkout.inspect"),
        branch: DockerCheckoutWorkspaceBranchSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.literal("checkout.protect"),
        logicalBytes: z.number().int().nonnegative(),
        evidenceId: z.uuid(),
        blankSeed: DockerBlankSeedWitnessSchema.optional(),
      })
      .strict(),
    z
      .object({
        ...identity,
        action: z.literal("checkout.settle"),
        settled: z.literal(true),
      })
      .strict(),
  ],
);
export type RuntimeDockerCheckoutRequest = z.infer<
  typeof RuntimeDockerCheckoutRequestSchema
>;
export type RuntimeDockerCheckoutResult = z.infer<
  typeof RuntimeDockerCheckoutResultSchema
>;
