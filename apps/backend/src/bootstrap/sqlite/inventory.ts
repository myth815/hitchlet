import type { Storage } from "@hitchlet/sqlite";
import type { DeviceVmRuntime } from "../providers/runtime/device-vm-runtime.js";
import {
  SQLiteHyperVAdminStore,
  SQLiteMachineNodeStore,
} from "@hitchlet/sqlite/inventory";
import {
  SQLiteProfileStore,
  SQLiteProfileRevocationStore,
} from "@hitchlet/sqlite/administration";
import { SQLiteProviderConnectionStore } from "@hitchlet/sqlite/execution";
import {
  SQLiteAdminReadStore,
  SQLiteImageCacheStore,
  SQLiteImagePublicationStore,
  SQLiteImageValidationStore,
  SQLiteValidationStore,
} from "@hitchlet/sqlite/images";
import { ImageValidationService } from "@hitchlet/images";
import { InventoryHyperVQualification } from "@hitchlet/inventory";
import { hyperVTemplateProofMatches } from "@hitchlet/provider-hyperv";
import { tartTemplateProofMatches } from "@hitchlet/provider-tart";
import type { ExecutionSelection } from "@hitchlet/execution-engine";
import {
  AdminService,
  type AdminServiceDependencies,
} from "../../workflows/manage-platform/inventory-admin.js";
import { ImagePublishingService } from "../../workflows/manage-platform/image-publishing.js";

/** Native probes and execution policy supplied by the Controller for this installation. */
type InventoryOptions = Pick<
  AdminServiceDependencies,
  | "now"
  | "readSecret"
  | "tartFactsForRevision"
  | "hyperVFactsForRevision"
  | "dockerFactsForRevision"
  | "dockerStorageAt"
> & {
  readonly enabledExecutionMode?: ExecutionSelection | undefined;
  readonly deviceVmRuntime?: DeviceVmRuntime;
};

/**
 * Connects administration to the current machine, image and placement facts.
 * @param storage - Selected application ledger.
 * @param options - Installed runtime probes and the Controller clock.
 * @returns Admin actions on the verified inventory.
 */
export function createInventoryAdmin(
  storage: Storage,
  options: InventoryOptions = {},
): AdminService {
  const now = options.now ?? Date.now;
  const nodes = new SQLiteMachineNodeStore(
    storage,
    now,
    options.deviceVmRuntime,
  );
  return new AdminService({
    machines: nodes,
    nodes,
    hyperV: new SQLiteHyperVAdminStore(
      storage,
      now,
      new InventoryHyperVQualification(hyperVTemplateProofMatches),
    ),
    profiles: new SQLiteProfileStore(storage, now),
    profileRevocations: new SQLiteProfileRevocationStore(storage, now),
    connections: new SQLiteProviderConnectionStore(storage, now),
    images: new SQLiteImageValidationStore(storage, now),
    imageReads: new SQLiteAdminReadStore(storage),
    imageCacheReads: new SQLiteImageCacheStore(storage, now),
    validations: new ImageValidationService(
      new SQLiteValidationStore(storage, now),
      now,
      options.tartFactsForRevision,
      options.enabledExecutionMode,
      options.hyperVFactsForRevision,
      { tart: tartTemplateProofMatches, hyperV: hyperVTemplateProofMatches },
    ),
    publishing: new ImagePublishingService(
      new SQLiteImagePublicationStore(storage, now),
      now,
      options.tartFactsForRevision,
      options.hyperVFactsForRevision,
      options.dockerFactsForRevision,
    ),
    now,
    readSecret: options.readSecret,
    tartFactsForRevision: options.tartFactsForRevision,
    hyperVFactsForRevision: options.hyperVFactsForRevision,
    dockerFactsForRevision: options.dockerFactsForRevision,
    ...(options.dockerStorageAt
      ? { dockerStorageAt: options.dockerStorageAt }
      : {}),
  });
}
