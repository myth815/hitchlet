import { z } from "zod";

/** Shared classifications once the resource's state can be established. */
export enum ResourceNodeState {
  Initializing = "initializing",
  Running = "running",
  Error = "error",
  Stopped = "stopped",
}

const enginePhases = [
  "deploying",
  "verifying_connection",
  "running",
  "failed",
  "awaiting_confirmation",
  "owner_stopped",
  "owner_draining",
  "owner_reclaiming",
  "owner_released",
] as const;
const environmentPhases = [
  "preparing",
  "creating",
  "verifying_readiness",
  "running",
  "failed",
  "stopped",
  "draining",
  "return_pending",
  "reclaiming",
  "cleanup_blocked",
  "released",
  "awaiting_confirmation",
] as const;
const hostPhases = [
  "starting",
  "running",
  "draining",
  "shutting_down",
  "shutdown_unconfirmed",
  "powered_off",
  "sleeping",
  "device_unreachable",
  "awaiting_confirmation",
] as const;
const commonStatus = { state: z.enum(ResourceNodeState).nullable() };

/** Resource phases are discriminated by the owning resource kind. */
export const ResourceNodeStatusSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        ...commonStatus,
        kind: z.literal("host"),
        phase: z.enum(hostPhases),
      })
      .strict(),
    z
      .object({
        ...commonStatus,
        kind: z.literal("vm_engine"),
        phase: z.enum(enginePhases),
      })
      .strict(),
    z
      .object({
        ...commonStatus,
        kind: z.literal("docker_engine"),
        phase: z.enum(enginePhases),
      })
      .strict(),
    z
      .object({
        ...commonStatus,
        kind: z.literal("virtual_machine"),
        phase: z.enum(environmentPhases),
      })
      .strict(),
    z
      .object({
        ...commonStatus,
        kind: z.literal("container"),
        phase: z.enum(environmentPhases),
      })
      .strict(),
  ])
  .superRefine((snapshot, context) => {
    if (snapshot.state !== stateByPhase[snapshot.phase]) {
      context.addIssue({
        code: "custom",
        path: ["state"],
        message: "State does not match the resource phase",
      });
    }
  });

/** Public snapshot. A null state preserves transitions and inconclusive observations. */
export type ResourceNodeStatus = z.output<typeof ResourceNodeStatusSchema>;
export type ResourceNodeKind = ResourceNodeStatus["kind"];
export type ResourceNodePhase = ResourceNodeStatus["phase"];

/** Common read contract for resources that interpret their own authoritative evidence. */
export interface IResourceNode {
  status(): ResourceNodeStatus;
}

const stateByPhase: Readonly<
  Record<ResourceNodePhase, ResourceNodeState | null>
> = {
  starting: ResourceNodeState.Initializing,
  deploying: ResourceNodeState.Initializing,
  verifying_connection: ResourceNodeState.Initializing,
  preparing: ResourceNodeState.Initializing,
  creating: ResourceNodeState.Initializing,
  verifying_readiness: ResourceNodeState.Initializing,
  running: ResourceNodeState.Running,
  failed: ResourceNodeState.Error,
  cleanup_blocked: ResourceNodeState.Error,
  stopped: ResourceNodeState.Stopped,
  powered_off: ResourceNodeState.Stopped,
  sleeping: ResourceNodeState.Stopped,
  owner_stopped: ResourceNodeState.Stopped,
  released: ResourceNodeState.Stopped,
  owner_released: ResourceNodeState.Stopped,
  draining: null,
  shutting_down: null,
  shutdown_unconfirmed: null,
  return_pending: null,
  reclaiming: null,
  owner_draining: null,
  owner_reclaiming: null,
  device_unreachable: null,
  awaiting_confirmation: null,
};

/**
 * Projects a phase already decided by the resource's domain.
 * @param kind - Domain that owns the observed resource.
 * @param phase - Its current authoritative phase.
 * @returns The validated node snapshot used by all views.
 */
export function resourceNodeStatus<Kind extends ResourceNodeKind>(
  kind: Kind,
  phase: Extract<ResourceNodeStatus, { kind: Kind }>["phase"],
): ResourceNodeStatus {
  return ResourceNodeStatusSchema.parse({
    kind,
    phase,
    state: stateByPhase[phase],
  });
}
