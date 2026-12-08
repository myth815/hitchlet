import { z } from "zod";
import type { HostEnrollmentAttachment } from "./host-enrollment.js";

/** Observable phases of a host engine deployment. */
export const EngineDeploymentPhaseSchema = z.enum([
  "running",
  "awaiting_connection",
  "registered",
  "failed",
]);

/** Durable administrator-visible receipt for one engine on a managed OS. */
export const EngineDeploymentReceiptSchema = z
  .object({
    id: z.uuid(),
    machineId: z.uuid(),
    engine: z.literal("docker-engine"),
    provider: z.enum(["docker"]),
    phase: EngineDeploymentPhaseSchema,
    nodeId: z.uuid().nullable(),
    engineVersion: z.string().min(1).max(100).nullable(),
    issue: z
      .enum([
        "unsupported_platform",
        "deployment_failed",
        "engine_owned_elsewhere",
        "registration_failed",
      ])
      .nullable(),
  })
  .strict();

/** Deployment status and supported action for a selected OS. */
export const EngineDeploymentViewSchema = z
  .object({
    available: z.boolean(),
    operation: EngineDeploymentReceiptSchema.nullable(),
  })
  .strict();

/** Receipt returned for the same durable deployment after reconnecting. */
export type EngineDeploymentReceipt = z.infer<
  typeof EngineDeploymentReceiptSchema
>;
/** Capabilities and last known operation for the target OS. */
export type EngineDeploymentView = z.infer<typeof EngineDeploymentViewSchema>;

/** A managed OS with a known administrative connection. */
export interface EngineDeploymentTarget {
  /** Immutable Inventory identity used for all deployment updates. */
  readonly machineId: string;
  /** Enrollment identity that owns the SSH credential. */
  readonly enrollmentId: string;
  /** The enrolled host's supported operating system family. */
  readonly os: string;
  /** OS version reported by the enrollment probe. */
  readonly osVersion: string;
  /** Recorded destination and pinned host key. */
  readonly attachment: HostEnrollmentAttachment;
}

/** Docker Engine identity obtained from the target's local daemon. */
export interface InstalledDockerEngine {
  /** Native Engine identity compared with the management connection. */
  readonly nativeId: string;
  /** Verified Engine version. */
  readonly version: string;
}

/** Backend-specific actions operating on a managed host. */
export interface IDockerEngineDeploymentProvider {
  /**
   * Checks whether this adapter is applicable to the enrolled OS.
   * @param target - Current enrolled host inventory.
   * @returns Whether the Provider can attempt deployment there.
   */
  supports(target: EngineDeploymentTarget): boolean;

  /**
   * Adopts an already working Engine or installs and observes the local Engine.
   * @param target - Enrolled OS and its pinned management identity.
   * @returns The local Docker Engine's native identity and version.
   */
  ensure(target: EngineDeploymentTarget): Promise<InstalledDockerEngine>;
}

/** Signals that the selected OS cannot run this installation path. */
export class UnsupportedEnginePlatform extends Error {}
