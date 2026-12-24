import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";
import { HyperVNodeRuntimeConfigSchema } from "@hitchlet/contracts/admin";
import type { VmAllocationIdentity } from "@hitchlet/contracts/internal";
import type {
  ConsoleCredentialExecutor,
  ConsoleExecutor,
} from "@hitchlet/access";
import type {
  HyperVConsoleTarget,
  HyperVConsoleTargets,
  SecretReader,
} from "@hitchlet/runtime-client";
import { createHyperVRuntimeClient } from "../runtime/runtime-credentials.js";

/**
 * Rechecks authorization after credentials are loaded and before native dispatch.
 * @param targets - Console authorization and transport facts.
 * @param identity - Original native allocation identity.
 * @param original - Target used to prepare the authenticated client.
 * @param expires - Authorization deadline sent with the action.
 */
async function revalidateConsoleTarget(
  targets: HyperVConsoleTargets,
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
    JSON.stringify(current.nodeConfig) !==
      JSON.stringify(original.nodeConfig) ||
    current.authorizedUntilMs < expires
  )
    throw Error("Console exact active allocation unavailable");
}

/** Current authenticated transport, bound to the original provision operation and exact Node. */
function executor(
  targets: HyperVConsoleTargets,
  secrets: SecretReader,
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
      target.nodeConfig.runtimeProfile,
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
  targets: HyperVConsoleTargets,
  secrets: SecretReader,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): ConsoleExecutor {
  return executor(targets, secrets, false, devices);
}
export function createHyperVCredentialExecutor(
  targets: HyperVConsoleTargets,
  secrets: SecretReader,
  devices?: Pick<DeviceVmRuntime, "forRevision">,
): ConsoleCredentialExecutor {
  return executor(targets, secrets, true, devices);
}
