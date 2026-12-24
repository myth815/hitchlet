import { z } from "zod";

export const VmEngineProviderSchema = z.enum(["hyperv", "tart"]);

const vmEngineAsset = z
  .object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    bytes: z
      .number()
      .int()
      .positive()
      .max(512 * 1024 * 1024),
  })
  .strict();

export const VmEngineAssetsSchema = z
  .object({
    runtime: vmEngineAsset,
    tart: vmEngineAsset
      .extend({ format: z.literal("bundle").optional() })
      .optional(),
  })
  .strict();

export type VmEngineAssets = z.output<typeof VmEngineAssetsSchema>;
export type VmEngineProvider = z.output<typeof VmEngineProviderSchema>;

export const VmEngineSetupDeviceRequestSchema = z
  .object({
    operationId: z.uuid(),
    provider: VmEngineProviderSchema,
    installationId: z.uuid(),
    runtimeIdentityId: z.uuid(),
    assets: VmEngineAssetsSchema.optional(),
  })
  .strict();

export const PreparedVmRuntimeSchema = z
  .object({
    installationId: z.uuid(),
    runtimeIdentityId: z.uuid(),
    nativeRuntimeNamespaceId: z.uuid(),
    managedByDevice: z.boolean().optional(),
  })
  .strict();
export type PreparedVmRuntime = z.output<typeof PreparedVmRuntimeSchema>;

export const VmEngineSetupDeviceReceiptSchema = z.discriminatedUnion("phase", [
  z
    .object({
      phase: z.enum(["restart_required", "ready"]),
      ownership: z.enum(["attached", "managed"]),
      runtime: PreparedVmRuntimeSchema.optional(),
    })
    .strict(),
  z
    .object({
      phase: z.literal("failed"),
      issue: z.enum([
        "unsupported_platform",
        "native_setup_failed",
        "installer_unavailable",
        "runtime_setup_failed",
        "artifact_unavailable",
      ]),
    })
    .strict(),
]);

export const VmEngineSetupReceiptSchema = z
  .object({
    id: z.uuid(),
    provider: VmEngineProviderSchema,
    phase: z.enum([
      "waiting_for_device",
      "restart_required",
      "waiting_for_runtime",
      "ready",
      "retired",
      "failed",
    ]),
    ownership: z.enum(["attached", "managed"]).nullable(),
    nodeId: z.uuid().nullable(),
    issue: z
      .enum([
        "unsupported_platform",
        "native_setup_failed",
        "installer_unavailable",
        "runtime_setup_failed",
        "artifact_unavailable",
      ])
      .nullable(),
  })
  .strict();

export const VmEngineSetupViewSchema = z
  .object({
    provider: VmEngineProviderSchema.nullable(),
    operation: VmEngineSetupReceiptSchema.nullable(),
  })
  .strict();

export type VmEngineSetupReceipt = z.output<typeof VmEngineSetupReceiptSchema>;
export type VmEngineSetupView = z.output<typeof VmEngineSetupViewSchema>;
