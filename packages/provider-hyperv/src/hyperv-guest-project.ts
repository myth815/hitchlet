import {
  guestProjectProofSchema,
  guestProjectReceiptSchema,
  guestProjectRequestSchema,
  type GuestProjectReceipt,
} from "@hitchlet/contracts/internal";
import {
  provisionCommandDeadline,
  type OwnedResource,
  type ProvisionPlan,
  type ResourceJournal,
} from "@hitchlet/execution-contract";
import {
  runSshReadinessCommand,
  type SshReadinessInput,
} from "@hitchlet/provider-ssh";

const command = "/usr/bin/python3 -I /usr/local/libexec/hitchlet-project.py";

const prepare =
  "/usr/bin/cloud-init status --wait >/dev/null && " + command + " --check";

type Guest = Readonly<{
  plan: ProvisionPlan;
  vm: OwnedResource;
  owner: string;
  ssh: SshReadinessInput;
  now: () => number;
}>;

function withEndpoint(
  vm: OwnedResource,
  projectEndpoint: GuestProjectReceipt,
): OwnedResource {
  return { ...vm, details: { ...vm.details, projectEndpoint } };
}

// The credential is transported once over authenticated stdin. No seed,
// command line, helper error, journal, or receipt contains the setup key.
async function exchange(
  guest: Guest,
  origin: string,
  hostname: string,
  setupKey?: string,
): Promise<GuestProjectReceipt> {
  const { plan, ssh, owner, now } = guest;
  const target = guestProjectRequestSchema.safeParse({
    origin,
    hostname,
    setupKey,
  });
  if (
    !target.success ||
    !plan.guestProject ||
    hostname !== "h-" + plan.guestProject.ticketId.replaceAll("-", "")
  )
    throw Error("Hyper-V guest project target changed");
  const reply = await runSshReadinessCommand(
    { ...ssh, deadlineMs: await provisionCommandDeadline(plan) },
    command,
    "Hyper-V",
    now,
    JSON.stringify({ owner, ...target.data }) + "\n",
  );
  try {
    if (reply.exitCode === 0) {
      const proof = guestProjectProofSchema.parse(JSON.parse(reply.stdout));
      return { origin, hostname, proof };
    }
  } catch {
    /* Guest output never becomes a diagnostic. */
  }
  throw Error("Hyper-V guest project confirmation failed");
}

export async function enrollProject(
  guest: Guest,
  journal: ResourceJournal,
): Promise<OwnedResource> {
  if (!journal.guestNetwork || !journal.assertActive)
    throw Error("Hyper-V guest project authority missing");
  const preflight = await runSshReadinessCommand(
    guest.ssh,
    prepare,
    "Hyper-V",
    guest.now,
    "",
  );
  if (preflight.exitCode !== 0 || preflight.stdout.trim() !== guest.owner)
    throw Error("Hyper-V guest project helper unavailable");
  await journal.assertActive();
  const grant = await journal.guestNetwork(guest.vm);
  if (!grant) throw Error("Hyper-V guest project membership missing");
  await journal.assertActive();
  const receipt = await exchange(
    guest,
    grant.origin,
    grant.hostname,
    grant.setupKey,
  );
  await journal.assertActive();
  await grant.confirm(receipt.proof);
  await journal.assertActive();
  return withEndpoint(guest.vm, receipt);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Hyper-V guest project evidence missing");
  return value as Record<string, unknown>;
}

// Recovery has no enrollment capability. Both sides of the guest readback
// must match the authoritative member, VM, generation, and original peer.
export async function observeProject(
  guest: Guest,
): Promise<GuestProjectReceipt> {
  const { plan, vm } = guest;
  const raw = plan.integritySnapshot;
  const snapshot = record(typeof raw === "string" ? JSON.parse(raw) : raw);
  const objects = snapshot.objects;
  if (
    !plan.assertGuestActive ||
    !plan.guestProject ||
    snapshot.executionMode !== "hyperv" ||
    !Array.isArray(objects) ||
    objects.length !== 1
  )
    throw Error("Hyper-V guest project evidence incomplete");
  const original = record(objects[0]),
    details = record(original.details),
    binding = record(details.guestProject);
  const identity = record(original.identity);
  if (
    original.id !== vm.id ||
    original.kind !== "vm" ||
    original.ownership !== "owned" ||
    details.nativeVmId !== vm.id ||
    original.contractHash !== vm.contractHash ||
    identity.generation !== vm.identity.generation ||
    identity.allocationId !== vm.identity.allocationId ||
    binding.ticketId !== plan.guestProject.ticketId ||
    binding.networkId !== plan.guestProject.networkId
  )
    throw Error("Hyper-V guest project ownership changed");
  const saved = guestProjectReceiptSchema.parse(details.projectEndpoint);
  const evidence = withEndpoint(vm, saved);
  await plan.assertGuestActive(evidence);
  const observed = await exchange(guest, saved.origin, saved.hostname);
  if (
    saved.proof.publicKey !== observed.proof.publicKey ||
    saved.proof.address !== observed.proof.address ||
    saved.proof.fqdn !== observed.proof.fqdn
  )
    throw Error("Hyper-V guest project peer changed");
  await plan.assertGuestActive(evidence);
  return observed;
}
