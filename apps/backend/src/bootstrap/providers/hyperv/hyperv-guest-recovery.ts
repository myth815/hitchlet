import { HyperVRuntimeHttpClient } from "@hitchlet/provider-hyperv/runtime-client";
import type { probeHyperVInfrastructure } from "@hitchlet/provider-hyperv/ssh-readiness";
import type { HyperVGuestDockerTarget } from "@hitchlet/sqlite/execution";
import type { DeviceVmRuntime } from "../runtime/device-vm-runtime.js";

type GuestEvidence = Awaited<ReturnType<typeof probeHyperVInfrastructure>>;

/** Asks the exact native Runtime about the frozen guest. */
export async function inspectRecoveredHyperVGuest(
  devices: Pick<DeviceVmRuntime, "forRevision">,
  guest: HyperVGuestDockerTarget,
  controllerEpoch: number,
  deadlineMs: number,
  absence?: "inspect" | "remove_orphaned_disks",
  cleanup = true,
) {
  const identity = guest.identity;
  const transport = await devices.forRevision(
    identity.connectionRevisionId,
    "hyperv",
    cleanup,
  );
  if (!transport) throw new Error("The Hyper-V device is unavailable");
  const runtime = new HyperVRuntimeHttpClient({
    transport,
    installationId: identity.installationId,
    runtimeIdentityId: identity.runtimeIdentityId,
    controllerEpoch,
    deadlineMs,
  });
  const expected = absence ? guest.vmId : undefined;
  let result = await runtime.inspect(identity, expected);
  if (
    absence === "remove_orphaned_disks" &&
    result.presence === "unknown" &&
    result.inventoryComplete &&
    result.reason === "owned_files_remain"
  ) {
    const cleanupIdentity = {
      ...identity,
      controlVersion: guest.controlVersion,
    };
    const removed = await runtime.destroy(cleanupIdentity, guest.vmId);
    if (removed.presence !== "absent")
      throw new Error("The original VM disk was not recovered");
    result = await runtime.inspect(identity, expected);
  }
  return result;
}

/** Reads current addresses only from the native Runtime that owns the VM. */
export async function recoverHyperVGuestAddress(
  devices: Pick<DeviceVmRuntime, "forRevision">,
  guest: HyperVGuestDockerTarget,
  controllerEpoch: number,
  deadlineMs: number,
  probe: (host: string, deadlineMs: number) => Promise<GuestEvidence>,
  cleanup = true,
): Promise<string> {
  const observation = await inspectRecoveredHyperVGuest(
    devices,
    guest,
    controllerEpoch,
    deadlineMs,
    undefined,
    cleanup,
  );
  const vm = observation.vm;
  if (
    observation.presence !== "present" ||
    vm?.id !== guest.vmId ||
    vm.state !== "running" ||
    !vm.biosUuid ||
    vm.biosUuid !== guest.guestSystemUuid ||
    !vm.ethernetMac
  )
    throw new Error("The original Hyper-V Ubuntu guest is unavailable");

  for (const address of new Set(vm.ipv4)) {
    const now = Date.now();
    if (now >= deadlineMs) break;
    const evidence = await probe(
      address,
      Math.min(deadlineMs, now + 10_000),
    ).catch(() => undefined);
    if (
      Date.now() < deadlineMs &&
      evidence?.guestSystemUuid === vm.biosUuid &&
      evidence.ethernetMacs.includes(vm.ethernetMac) &&
      evidence.engineId === guest.engineId
    )
      return address;
  }
  throw new Error(
    "No current Hyper-V guest address verified the original Docker Engine",
  );
}
