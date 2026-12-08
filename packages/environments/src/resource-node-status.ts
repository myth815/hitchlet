import {
  resourceNodeStatus,
  type IResourceNode,
  type ResourceNodeStatus,
} from "@hitchlet/contracts";
import {
  EnvironmentAvailability,
  EnvironmentPhase,
  EnvironmentReturnProgress,
  type EnvironmentLifecycleFacts,
} from "@hitchlet/contracts/environment-lifecycle";
import { Environment } from "./environment.js";

/** Evidence needed to describe one VM or container allocation to Inventory. */
export interface EnvironmentNodeFacts {
  readonly lifecycle: EnvironmentLifecycleFacts;
  readonly runtimeObserved: boolean;
  readonly runtimeLost: boolean;
  readonly provisioningFailed: boolean;
}

abstract class AllocatedResourceNode implements IResourceNode {
  protected constructor(
    private readonly kind: "virtual_machine" | "container",
    private readonly facts: EnvironmentNodeFacts,
  ) {}

  /** @returns Native state interpreted from the existing Environment lifecycle. */
  public status(): ResourceNodeStatus {
    const { lifecycle, runtimeObserved, runtimeLost, provisioningFailed } =
      this.facts;
    const { phase, availability, returnProgress } = new Environment(
      lifecycle,
    ).status();
    if (phase === EnvironmentPhase.Released)
      return resourceNodeStatus(this.kind, "released");
    if (returnProgress === EnvironmentReturnProgress.Blocked)
      return resourceNodeStatus(this.kind, "cleanup_blocked");
    if (phase === EnvironmentPhase.Draining)
      return resourceNodeStatus(this.kind, "draining");
    if (phase === EnvironmentPhase.Reclaiming) {
      return resourceNodeStatus(
        this.kind,
        returnProgress === EnvironmentReturnProgress.Running
          ? "reclaiming"
          : "return_pending",
      );
    }
    if (
      lifecycle.observedState === "error" ||
      (phase === EnvironmentPhase.Preparing && provisioningFailed)
    )
      return resourceNodeStatus(this.kind, "failed");
    if (runtimeLost)
      return resourceNodeStatus(this.kind, "awaiting_confirmation");
    if (phase === EnvironmentPhase.Preparing) {
      if (lifecycle.observedState === "creating")
        return resourceNodeStatus(this.kind, "creating");
      if (lifecycle.observedState === "running" && runtimeObserved)
        return resourceNodeStatus(this.kind, "verifying_readiness");
      return resourceNodeStatus(this.kind, "preparing");
    }
    if (!runtimeObserved)
      return resourceNodeStatus(this.kind, "awaiting_confirmation");
    if (lifecycle.observedState === "stopped")
      return resourceNodeStatus(this.kind, "stopped");
    if (availability === EnvironmentAvailability.Available)
      return resourceNodeStatus(this.kind, "running");
    return resourceNodeStatus(this.kind, "awaiting_confirmation");
  }
}

/** Node representing an allocated native virtual machine. */
export class VirtualMachineResourceNode extends AllocatedResourceNode {
  public constructor(facts: EnvironmentNodeFacts) {
    super("virtual_machine", facts);
  }
}

/** Node representing an allocated native container. */
export class ContainerResourceNode extends AllocatedResourceNode {
  public constructor(facts: EnvironmentNodeFacts) {
    super("container", facts);
  }
}
