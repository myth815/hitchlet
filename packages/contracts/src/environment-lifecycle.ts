import { z } from "zod";

/** Stable allocation phase, independent of Ticket and Lease. */
export enum EnvironmentPhase {
  /** Native delivery has not been verified. */
  Preparing = "preparing",
  /** Native delivery was verified for this allocation. */
  Delivered = "delivered",
  /** The platform environment is waiting for its children to return. */
  Draining = "draining",
  /** Physical return has been requested. */
  Reclaiming = "reclaiming",
  /** Physical absence and capacity release have been committed. */
  Released = "released",
}

/** Current technical availability, independently of the caller's Lease. */
export enum EnvironmentAvailability {
  /** No verified delivery has been committed. */
  NotReady = "not_ready",
  /** The verified environment is observed running. */
  Available = "available",
  /** A previously verified environment lacks a decisive current observation. */
  Unknown = "unknown",
  /** The environment is stopped, being reclaimed, or otherwise unavailable. */
  Unavailable = "unavailable",
}

/** Progress of an actual return request. */
export enum EnvironmentReturnProgress {
  /** No return has been requested. */
  NotRequested = "not_requested",
  /** Return is queued or waiting for child claims. */
  Pending = "pending",
  /** A worker is processing return. */
  Running = "running",
  /** Existing evidence prevents the return from settling. */
  Blocked = "blocked",
  /** The return and release of capacity have been recorded. */
  Complete = "complete",
}

/** Shared public projection of the environment's independent state axes. */
export const EnvironmentLifecycleSchema = z
  .object({
    phase: z.enum(EnvironmentPhase),
    availability: z.enum(EnvironmentAvailability),
    returnProgress: z.enum(EnvironmentReturnProgress),
  })
  .strict();

/** The Environment state visible without granting access or revealing execution internals. */
export type EnvironmentLifecycleView = z.infer<
  typeof EnvironmentLifecycleSchema
>;

/** Business actions executed on the current allocation generation. */
export enum EnvironmentLifecycleAction {
  /** Provision the already reserved environment. */
  BeginProvisioning = "begin_provisioning",
  /** Accept verified readiness against the same reservation. */
  ConfirmDelivery = "confirm_delivery",
  /** Perform the already requested physical return. */
  Reclaim = "reclaim",
  /** Accept verified absence for the requested return. */
  ConfirmReturn = "confirm_return",
}

/** Runtime shape of the committed allocation facts consumed by Environment. */
export const EnvironmentLifecycleFactsSchema = z
  .object({
    allocationId: z.string().min(1),
    generation: z.number().int().positive(),
    controlVersion: z.number().int().positive(),
    desiredState: z.enum(["present", "stopped", "absent"]),
    observedState: z.enum([
      "unknown",
      "absent",
      "creating",
      "running",
      "stopped",
      "error",
    ]),
    cleanupStatus: z.enum(["pending", "running", "blocked", "complete"]),
    drainRequested: z.boolean(),
    deliveryVerified: z.boolean(),
    cleanupRunning: z.boolean(),
  })
  .strict();

/** Stable identity, controller intent and physical observations from the committed allocation. */
export type EnvironmentLifecycleFacts = z.infer<
  typeof EnvironmentLifecycleFactsSchema
>;

/** The original allocation and intent revision targeted by a physical action. */
export type EnvironmentActionTarget = Pick<
  EnvironmentLifecycleFacts,
  "allocationId" | "generation" | "controlVersion"
>;
