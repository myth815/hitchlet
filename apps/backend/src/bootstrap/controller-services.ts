import type {
  CredentialListSchema,
  CredentialReceiptSchema,
  DirectDockerEvidence,
  DeviceInventorySchema,
} from "@hitchlet/contracts/admin";
import type { LeaseAccessReadPort } from "@hitchlet/contracts/lease-access";
import type { DeviceSessionPorts } from "@hitchlet/device-session";
import type {
  EngineDeploymentStore,
  EngineInventoryNode,
  HostEnrollmentRecord,
} from "@hitchlet/inventory";
import type { MaintenanceHoldStore } from "@hitchlet/maintenance";
import type {
  HostPowerStore,
  InstancePowerStore,
} from "@hitchlet/power-control";
import type { EnvironmentQueries } from "@hitchlet/environments";
import type { ResourceEventHistory } from "@hitchlet/audit";
import type { ArtifactSources, ImageQueries } from "@hitchlet/images";
import type { HostEnrollmentSshConnection } from "@hitchlet/provider-ssh";
import type { ConsoleService } from "@hitchlet/access";
import type { ToolPackActivations } from "@hitchlet/tooling";
import type { Authenticator } from "../entrypoints/http/http-authenticator.js";
import type { AdminService } from "../workflows/manage-platform/inventory-admin.js";
import type { ManagementService } from "../workflows/manage-platform/management.js";
import type { HostRetirementService } from "../workflows/manage-platform/host-retirement.js";
import type { EngineRetirementService } from "../workflows/manage-platform/engine-retirement.js";
import type { VmEngineSetup } from "../workflows/manage-platform/vm-engine-setup.js";
import type { EngineEnvironments } from "../workflows/manage-infrastructure/engine-environments.js";
import type { HyperVUbuntuService } from "../workflows/manage-infrastructure/hyperv-ubuntu.js";
import type { SystemProfileMonitor } from "../workflows/manage-environment/system-profile-monitor.js";
import type { LeaseMonitoringService } from "../workflows/manage-environment/lease-monitoring.js";
import type { PublicCloudAccounts } from "@hitchlet/inventory";
import type {
  TicketReadyInventoryReader,
  TicketCleanupProofReader,
} from "@hitchlet/tickets/fulfillment";
import type { ControllerOptions } from "./controller-options.js";
import type { AdminCommandJournal } from "./admin-command-journal.js";
import type { DeviceChannels } from "./device-channels.js";
import type { DeviceVmRuntime } from "./providers/runtime/device-vm-runtime.js";
import type { DeviceDockerChannels } from "./providers/runtime/device-docker-channels.js";
import type { DockerSshConnections } from "./providers/runtime/docker-connections.js";
import type { DockerVncTools } from "./providers/runtime/runtime-tool-packs.js";
import type { AccessService } from "./access/ssh-access.js";
import type {
  LeaseMemoryStore,
  LeaseMemoryBindings,
} from "../workflows/manage-environment/lease-memory.js";
import type { LeaseRemoteStore } from "@hitchlet/lease-remote";
import type { SmartPlugStore } from "./smart-plugs.js";
import type { TicketService } from "./tickets/tickets.js";

/** Identity and management actions shared by the HTTP and operator workflows. */
interface ManagementActions {
  auth: Authenticator;
  identities: {
    credentials(
      consumerId?: string,
    ): Promise<ReturnType<typeof CredentialListSchema.parse>>;
    rotateCredential(
      consumerId: string,
      credentialId: string,
      actor: string,
      requestId: string,
    ): Promise<ReturnType<typeof CredentialReceiptSchema.parse>>;
  };
  maintenance: NonNullable<ControllerOptions["maintenance"]>;
  managementJournal: AdminCommandJournal;
  managementAuthorization: ManagementService;
  holds: MaintenanceHoldStore;
  approveRecovery(
    actor: string,
    requestId: string,
    reason: string,
  ): Promise<unknown>;
}

/** Device and engine operations on this installation, sharing one device channel. */
export interface DeviceActions {
  deviceChannels: DeviceChannels;
  deviceVmRuntime: DeviceVmRuntime;
  deviceDockerChannels: DeviceDockerChannels;
  directDocker: DockerSshConnections | undefined;
  enrollmentSsh: HostEnrollmentSshConnection;
  admin: AdminService;
  session: DeviceSessionPorts;
  installationId(): Promise<string>;
  address: {
    controllerOrigin(): Promise<string | null | undefined>;
    setControllerOrigin(
      origin: string | null,
    ): Promise<string | null | undefined>;
  };
  enrollments: {
    find(
      id: string,
      kind: "machine",
    ): Promise<HostEnrollmentRecord | undefined>;
    deviceInventory(
      id: string,
    ): Promise<ReturnType<typeof DeviceInventorySchema.parse> | undefined>;
    bindExistingDevice(
      machineId: string,
      enrollmentId: string,
      actor: string,
      requestId: string,
      now: number,
    ): Promise<void>;
  };
  retirements: ConstructorParameters<typeof HostRetirementService>[0];
  deployments: EngineDeploymentStore;
  engineDirectory: ConstructorParameters<typeof EngineRetirementService>[0] & {
    engines(machineId: string): Promise<readonly EngineInventoryNode[]>;
  };
  vmSetup: ConstructorParameters<typeof VmEngineSetup>[0];
  engineEnvironments: ConstructorParameters<typeof EngineEnvironments>[0];
  hypervUbuntu: ConstructorParameters<typeof HyperVUbuntuService>[0];
  artifactSources: ConstructorParameters<typeof ArtifactSources>[0];
  publicAccounts: ConstructorParameters<typeof PublicCloudAccounts>[0];
  profiles: ConstructorParameters<typeof SystemProfileMonitor>[0];
  connections: {
    connectDockerOverDevice(
      enrollmentId: string,
      machineId: string,
      evidence: DirectDockerEvidence,
      managed: boolean,
    ): Promise<void>;
  };
}

/** Current tenant authority, query and delivery operations. */
interface TenantActions {
  ticketOperations: TicketService;
  leaseAccess: LeaseAccessReadPort;
  access: AccessService;
  consoleService: ConsoleService | undefined;
  tools: ToolPackActivations | undefined;
  environmentQueries: EnvironmentQueries;
  imageQueries: ImageQueries;
  eventReader: ResourceEventHistory;
  proofs: ConstructorParameters<typeof TicketReadyInventoryReader>[0] &
    ConstructorParameters<typeof TicketCleanupProofReader>[0];
  remote: LeaseRemoteStore;
  desktopTools: DockerVncTools | undefined;
  memory: LeaseMemoryStore;
  bindings: LeaseMemoryBindings;
  monitoring: ConstructorParameters<typeof LeaseMonitoringService>[0];
}

/** Only the service groups required to install the Controller's routes. */
export interface ControllerServices
  extends Pick<
    ControllerOptions,
    | "recoveryState"
    | "secrets"
    | "dockerEngineDeployment"
    | "ticketProtocolFixture"
    | "consoleCredentials"
  > {
  management: ManagementActions;
  tenant: TenantActions;
  devices: DeviceActions;
  energy: {
    store: HostPowerStore;
    plugs: SmartPlugStore;
    allocations: InstancePowerStore;
  };
}
