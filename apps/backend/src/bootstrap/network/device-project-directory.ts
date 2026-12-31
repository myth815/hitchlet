import { z } from "zod";
import type {
  DeveloperBinding,
  LivePublication,
} from "@hitchlet/resources/managed-network";
import type { DeviceChannels } from "../../entrypoints/device-channel/channels.js";

type Observation = {
  revision: string;
  session: AbortSignal;
  cancel: AbortController;
  confirmed: boolean;
};

const command = "project.directory";
const result = z.object({ observed: z.boolean() }).strict();
function revision(device: DeveloperBinding, member: LivePublication) {
  return JSON.stringify([
    device.enrollmentId,
    device.peerId,
    member.publicKey,
    member.publication.zoneId,
    member.publication.records,
  ]);
}

// The grant remains in the original ledger. This disposable observation means
// that the bound device has received this exact publication on this session.
export class DeviceProjectDirectory {
  private readonly observations = new Map<string, Map<string, Observation>>();
  constructor(
    private readonly channels: Pick<
      DeviceChannels,
      "commandState" | "currentSession" | "call"
    >,
  ) {}

  status(id: string, device: DeveloperBinding, member: LivePublication) {
    if (
      !member.publication.services.length ||
      this.channels.commandState(device.enrollmentId, [command]) !== "ready"
    )
      return;
    const entry = this.observations
      .get(id)
      ?.get(device.consumerId + "/" + member.publication.hostname);
    return entry?.confirmed &&
      !entry.session.aborted &&
      entry.session === this.channels.currentSession(device.enrollmentId) &&
      entry.revision === revision(device, member)
      ? ("confirmed" as const)
      : ("pending" as const);
  }

  // Never hold a network write lock, the allocation lane or a catalog request
  // on device I/O. A superseded response can only complete its own observation.
  observe(
    id: string,
    devices: readonly DeveloperBinding[],
    members: readonly LivePublication[],
  ) {
    const previous =
      this.observations.get(id) ?? new Map<string, Observation>();
    const next = new Map<string, Observation>();
    for (const device of devices) {
      const session = this.channels.currentSession(device.enrollmentId);
      if (
        !session ||
        session.aborted ||
        this.channels.commandState(device.enrollmentId, [command]) !== "ready"
      )
        continue;
      for (const m of members) {
        const { hostname, records } = m.publication;
        const address = records.find(
          (r) => r.type === "A" && r.name === hostname,
        )?.content;
        if (!address || !m.publicKey || !m.publication.services.length)
          continue;
        const key = device.consumerId + "/" + hostname;
        const prior = previous.get(key),
          version = revision(device, m);
        if (prior?.session === session && prior.revision === version) {
          previous.delete(key);
          next.set(key, prior);
          continue;
        }
        const entry: Observation = {
          revision: version,
          session,
          cancel: new AbortController(),
          confirmed: false,
        };
        next.set(key, entry);
        const aliases = records
          .filter((r) => r.type === "CNAME" && r.content === hostname)
          .map((r) => r.name.split(".")[0]);
        const signal = AbortSignal.any([
          session,
          entry.cancel.signal,
          AbortSignal.timeout(5000),
        ]);
        void this.channels
          .call(device.enrollmentId, (id) => ({ id, type: command }), signal, {
            request: { hostname, address, publicKey: m.publicKey, aliases },
            maxBytes: 256,
            decode: (value) => result.parse(value).observed,
          })
          .catch(() => false)
          .then((observed) => {
            if (!signal.aborted && observed) entry.confirmed = true;
            else if (this.observations.get(id)?.get(key) === entry)
              this.observations.get(id)?.delete(key);
          });
      }
    }
    for (const stale of previous.values()) stale.cancel.abort();
    if (next.size) this.observations.set(id, next);
    else this.observations.delete(id);
  }
}
