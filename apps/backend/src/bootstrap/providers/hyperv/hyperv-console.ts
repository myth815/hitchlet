import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";
import { HyperVNodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import {
  SQLiteLeaseAccessReadStore,
  type HyperVConsoleTarget,
} from "@hitchlet/sqlite/access";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type { Storage } from "@hitchlet/sqlite";
import type { LocalSecretStore } from "../../local-secret-store.js";
import type {
  ConsoleCredentialExecutor,
  ConsoleExecutor,
} from "@hitchlet/access";
import { createHyperVRuntimeClient } from "../runtime/runtime-credentials.js";
type ConsoleTargetReader = Pick<
  SQLiteLeaseAccessReadStore,
  "readHyperVConsoleTarget"
>;

/**
 * Rechecks authorization after credentials are loaded and before native dispatch.
 * @param targets - Console authorization and transport facts.
 * @param identity - Original native allocation identity.
 * @param original - Target used to prepare the authenticated client.
 * @param expires - Authorization deadline sent with the action.
 */
async function revalidateConsoleTarget(
  targets: ConsoleTargetReader,
  identity: VmAllocationIdentity,
  original: HyperVConsoleTarget,
  expires: number,
): Promise<void> {
  const current: HyperVConsoleTarget | undefined =
    await targets.readHyperVConsoleTarget(identity);
  if (
    !current ||
    current.controllerEpoch !== original.controllerEpoch ||
    current.connectionRevisionId !== original.connectionRevisionId ||
    current.configJson !== original.configJson ||
    current.authorizedUntilMs < expires
  )
    throw Error("Console exact active allocation unavailable");
}

/** Current authenticated transport, bound to the original provision operation and exact Node. */
function executor(
  targets: ConsoleTargetReader,
  secrets: LocalSecretStore,
  interactive: boolean,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
) {
  return async (
    request:
      | import("@hitchlet/contracts/internal").HyperVConsoleRequest
      | import("@hitchlet/contracts/internal").HyperVInteractiveRequest,
  ) => {
    const i = request.identity;
    const target: HyperVConsoleTarget | undefined =
      await targets.readHyperVConsoleTarget(i);
    if (!target) throw Error("Console exact active allocation unavailable");
    const profile = HyperVNodeRuntimeConfigSchema.parse(
      JSON.parse(target.configJson).runtimeProfile,
    );
    const requestExpiry: number = Date.parse(request.expiresAt);
    const expires: number = Math.min(requestExpiry, target.authorizedUntilMs);
    const boundedRequest: typeof request =
      expires < requestExpiry
        ? { ...request, expiresAt: new Date(expires).toISOString() }
        : request;
    const revalidateAccess = revalidateConsoleTarget.bind(
      undefined,
      targets,
      i,
      target,
      expires,
    );
    const runtime = await createHyperVRuntimeClient(
      {
        profile,
        secrets,
        installationId: i.installationId,
        runtimeIdentityId: i.runtimeIdentityId,
        controllerEpoch: target.controllerEpoch,
        deadlineMs: Math.min(expires, Date.now() + 15000),
        revalidateAccess,
      },
      await devices?.forRevision(
        i.connectionRevisionId,
        "hyperv",
        false,
        revalidateAccess,
      ),
    );
    return interactive
      ? runtime.consoleCredentials(
          boundedRequest as import("@hitchlet/contracts/internal").HyperVInteractiveRequest,
        )
      : runtime.console(
          boundedRequest as import("@hitchlet/contracts/internal").HyperVConsoleRequest,
        );
  };
}

export function createHyperVConsoleExecutor(
  storage: Storage,
  secrets: LocalSecretStore,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): ConsoleExecutor {
  return executor(
    new SQLiteLeaseAccessReadStore(storage),
    secrets,
    false,
    devices,
  );
}
export function createHyperVCredentialExecutor(
  storage: Storage,
  secrets: LocalSecretStore,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): ConsoleCredentialExecutor {
  return executor(
    new SQLiteLeaseAccessReadStore(storage),
    secrets,
    true,
    devices,
  );
}
