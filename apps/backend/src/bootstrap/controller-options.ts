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
import type { DeviceChannels } from "./device-channels.js";
import type { TicketLifecycleEvents } from "@hitchlet/tickets";
import type { TartFactsForRevision } from "./providers/runtime/runtime-credentials.js";
import type { TicketProtocolFixture } from "./app.js";

export interface ControllerOptions {
  /** Runtime callback for verified in-place tool attachment. */
  readonly mountToolPack?: AttachToolPackAtRuntime;
  readonly unmountToolPack?: DetachToolPackAtRuntime;
  readonly resolveToolPack?: ResolveToolPackAtRuntime;
  readonly console?: ConsoleExecutor;
  readonly consoleCredentials?: ConsoleCredentialService;
  readonly maintenance?: MaintenanceService;
  readonly logStream?: NodeJS.WritableStream;
  readonly recoveryState?: () => "ready" | "recovering" | "unavailable";
  readonly secrets?: LocalSecretStore;
  /** Native engine deployment supplied at the Controller composition boundary. */
  readonly deviceChannels?: DeviceChannels;
  readonly deviceVmRuntime?: DeviceVmRuntime;
  readonly dockerEngineDeployment?: import("@hitchlet/contracts/admin").IDockerEngineDeploymentProvider;
  /** Shares durable lifecycle wake signals with the controller workers. */
  readonly ticketEvents?: TicketLifecycleEvents;
  /** Explicit transport fixture supplied by an in-process regression test. */
  readonly ticketProtocolFixture?: TicketProtocolFixture;
  readonly tartFactsForRevision?: TartFactsForRevision;
  readonly hyperVFactsForRevision?: import("./providers/runtime/runtime-credentials.js").HyperVFactsForRevision;
}
