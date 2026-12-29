import { z } from "zod";
import { DeviceHyperVRoleSchema } from "./host-enrollment.js";
import { EngineStorageRevisionSchema } from "./engine-storage.js";
import { EngineDeploymentReceiptSchema } from "./engine-deployment.js";
import { EngineRetirementSchema } from "./engine-retirement.js";
import { VmEngineSetupReceiptSchema } from "./vm-engine-setup.js";

const provider = z.enum(["docker", "hyperv", "tart"]);

export const EngineInstallRequestSchema = z
  .object({
    optionId: z.string().min(1).max(120),
  })
  .strict();
export const EngineInstallAcceptedSchema = z.object({ operationId: z.uuid() });

export const EngineInstallOptionSchema = z.object({
  id: z.string(),
  family: z.enum(["docker", "vm"]),
  provider,
  name: z.string(),
  status: z.enum(["available", "installed", "installing"]),
  // Explicit role evidence is separate from whether the installer is available.
  hypervRole: DeviceHyperVRoleSchema.optional(),
});

export const MachineEnginesSchema = z.object({
  installOptions: z.array(EngineInstallOptionSchema),
  docker: z.object({
    operation: EngineDeploymentReceiptSchema.nullable(),
  }),
  vm: z.object({
    operation: VmEngineSetupReceiptSchema.nullable(),
  }),
  instances: z.array(
    z.object({
      id: z.string(),
      provider,
      name: z.string(),
      version: z.string().nullable(),
      nativeId: z.string().nullable(),
      state: z.enum(["discovered", "attached", "managed", "detached"]),
      scope: z.enum(["instance", "runtime"]),
      canAdopt: z.boolean(),
      canUninstall: z.boolean(),
      nodes: z.array(
        z.object({
          id: z.uuid(),
          name: z.string(),
          active: z.boolean(),
          runtimeId: z.uuid().optional(),
          storage: EngineStorageRevisionSchema.nullable().optional(),
        }),
      ),
      retirement: EngineRetirementSchema.nullable(),
    }),
  ),
});

export type MachineEngines = z.infer<typeof MachineEnginesSchema>;
export type EngineInstallOption = z.infer<typeof EngineInstallOptionSchema>;
export type MachineEngineInstance = MachineEngines["instances"][number];
