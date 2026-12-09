import type {
  ExecutionPort,
  ProvisionIdentity,
  ProvisionPlan,
} from "./index.js";

/** One allocated guest and its original native ownership facts. */
export interface IVirtualMachine {
  /** Provider-owned ID of this guest. */
  readonly nativeId: string;
  /** Installation, runtime, allocation and generation that own the guest. */
  readonly identity: ProvisionIdentity;
  /** Guest operating system from the frozen provision plan. */
  readonly guestOs: ProvisionPlan["artifact"]["guestOS"];
  /** Guest architecture from the frozen provision plan. */
  readonly architecture: ProvisionPlan["artifact"]["architecture"];
  /** Last state read from the native provider, unknown if it provides no supported state. */
  readonly state: "running" | "stopped" | "suspended" | "unknown";
  /** Hash of the provisioned contract. */
  readonly contractHash: string;
}

/** Execution boundary implemented by an adapter for one virtual-machine engine. */
export interface IVirtualMachineProvider extends ExecutionPort {
  /** Virtualization implementation for this provider instance. */
  readonly engineKind: string;
}
