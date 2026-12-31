export {
  DockerEngineProvider,
  type DockerAccessMaterialStore,
} from "./docker-provider.js";
export {
  DockerImageCacheProvider,
  type DockerCacheRuntime,
} from "./docker-image-cache.js";
export type {
  DockerImageRelay,
  DockerImageTarget,
  DockerRegistryDirectReceipt,
  DockerRegistryOperation,
} from "./docker-image-relay.js";
export { probeDirectDocker } from "./docker-probe.js";
export {
  DockerRequestError,
  DockerStartupToolsPendingError,
  DockerValidationHealthError,
  requestStage,
  failureCategory,
  assertContainerRunning,
} from "./docker-request-error.js";
export type { DockerFailure } from "./docker-request-error.js";

export { dockerExecutionPolicy } from "./execution-policy.js";
export {
  hyperVUbuntuDockerCapacity,
  type HyperVUbuntuDockerCapacity,
} from "./hyperv-ubuntu.js";

export {
  DockerSocketTransport,
  SshDockerTransport,
  type DockerEngineTransport,
} from "./docker-transport.js";

export { DockerLeaseMemoryRuntime } from "./lease-memory.js";

export {
  DockerAllocationRuntime,
  type DockerAllocationTarget,
} from "./docker-allocation-runtime.js";

export {
  DockerCheckoutRuntime,
  type DockerCheckoutAllocation,
  type DockerCheckoutControlPort,
  type DockerCheckoutStoragePort,
  type DockerDiskBinding,
  type DockerWorkspaceBranch,
  type DockerWorkspaceInput,
} from "./docker-checkout.js";
export { DockerCheckoutWorkspaces } from "./docker-checkout-workspaces.js";

export { sameDockerImageReference } from "./docker-images.js";
