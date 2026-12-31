import type { CheckoutContentPort } from "@hitchlet/sqlite/checkout-storage";
import type { ProjectWorkspaces } from "../workflows/manage-workspace/project-workspaces.js";
import type { ManagedNetworks } from "../workflows/manage-network/managed-networks.js";
import type {
  AttachToolPackAtRuntime,
  DetachToolPackAtRuntime,
  ResolveToolPackAtRuntime,
} from "@hitchlet/tooling";
import type {
  ConsoleExecutor,
  ConsoleCredentialService,
} from "@hitchlet/access";
import type { MaintenanceService } from "../workflows/maintain-controller/maintenance.js";
import type { LocalSecretStore } from "./local-secret-store.js";
import type { DeviceVmRuntime } from "./providers/runtime/device-vm-runtime.js";
import type {
  DeviceChannelEvent,
  DeviceChannels,
} from "../entrypoints/device-channel/channels.js";
import type { DockerRegistryEvent } from "./providers/runtime/docker-registry-relays.js";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { TartFactsForRevision } from "./providers/runtime/runtime-credentials.js";

export type ReportControllerEvent = (
  event: DeviceChannelEvent | DockerRegistryEvent,
) => void;

export interface ControllerOptions {
  /** Installed authority for reading confirmed immutable Storage content. */
  readonly checkoutContent?: CheckoutContentPort;
  readonly checkoutRegistryStagePlacement?: import("@hitchlet/sqlite/checkout-placement").RegistryStagePlacement;
  readonly onStorageRelease?: () => void;
  readonly onStorageArchive?: () => void;
  readonly storageArchiveAvailable?: boolean;
  readonly checkoutWorkspaceTemplates?: ConstructorParameters<
    typeof import("../workflows/manage-platform/management.js").ManagementService
  >[0]["workspaceTemplates"];
  readonly managedNetworks?: ManagedNetworks;
  readonly workspaces?: ProjectWorkspaces;
  /** Runtime callback for verified in-place tool attachment. */
  readonly mountToolPack?: AttachToolPackAtRuntime;
  readonly unmountToolPack?: DetachToolPackAtRuntime;
  readonly resolveToolPack?: ResolveToolPackAtRuntime;
  readonly console?: ConsoleExecutor;
  readonly consoleCredentials?: ConsoleCredentialService;
  readonly maintenance?: MaintenanceService;
  readonly logStream?: NodeJS.WritableStream;
  readonly reportEvent?: ReportControllerEvent;
  readonly recoveryState?: () => "ready" | "recovering" | "unavailable";
  readonly secrets?: LocalSecretStore;
  /** Native engine deployment supplied at the Controller composition boundary. */
  readonly deviceChannels?: DeviceChannels;
  readonly deviceVmRuntime?: DeviceVmRuntime;
  readonly dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider;
  /** Shares durable lifecycle wake signals with the controller workers. */
  readonly ticketEvents?: TicketLifecycleEvents;
  readonly tartFactsForRevision?: TartFactsForRevision;
  readonly hyperVFactsForRevision?: import("./providers/runtime/runtime-credentials.js").HyperVFactsForRevision;
}
