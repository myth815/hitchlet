import { controllerNics, discoverySubnet } from "./discovery-subnets.js";
import { createSocket } from "node:dgram";
import { setTimeout as delay } from "node:timers/promises";
import {
  currentDeviceSync,
  type PlugAdapter,
  type PlugScanResult,
  type PlugTarget,
} from "@hitchlet/inventory";
import {
  MiioRequestSchema,
  MiioRepliesSchema,
  WolInterfacesSchema,
  type PlugScanSettingsView,
} from "@hitchlet/contracts/admin";
import type { SQLiteSmartPlugStore } from "@hitchlet/sqlite/inventory";
import type { DeviceChannels } from "./device-channels.js";
import {
  datagram,
  XiaomiPlug,
  validateXiaomiPlug,
  xiaomiModels,
} from "./xiaomi-plug.js";

const hello = Buffer.alloc(32, 255);
hello.writeUInt32BE(0x21310020);
type Answer = { address: string; packet: Buffer };
type Path = {
  name: string;
  send: (address: string | undefined, packet: Buffer) => Promise<Answer[]>;
};
async function localDiscovery(
  source: string | undefined,
  subnet: ReturnType<typeof discoverySubnet>,
  routed: boolean,
) {
  const socket = createSocket("udp4");
  const answers: Answer[] = [];
  let failure: Error | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.on("error", (error) => {
        failure = error;
        reject(error);
      });
      socket.bind(0, source, resolve);
    });
    socket.on("message", (packet, info) => {
      if (
        info.port === 54321 &&
        packet.length === 32 &&
        packet.readUInt32BE() === 0x21310020 &&
        subnet.contains(info.address) &&
        answers.length < 64
      )
        answers.push({ address: info.address, packet });
    });
    const send = (to: string) =>
      new Promise<void>((resolve, reject) =>
        socket.send(hello, 54321, to, (error) =>
          error ? reject(error) : resolve(),
        ),
      );
    socket.setBroadcast(true);
    const targets = routed ? subnet.probeAddresses() : [];
    if (targets.length) {
      // Most routers drop directed broadcasts. Use only miIO hello, spaced in small batches.
      let sent = false;
      for (let i = 0; i < targets.length; i += 8) {
        const batch = await Promise.allSettled(
          targets.slice(i, i + 8).map(send),
        );
        if (batch.some((r) => r.status === "fulfilled")) sent = true;
        await delay(30);
      }
      if (!sent) throw new Error("No discovery route");
    } else await send(subnet.broadcast);
    await delay(1000);
    if (failure && !answers.length) throw failure;
    return answers;
  } finally {
    socket.close();
  }
}
export function mergeDiscovery(
  results: { name: string; answers: Answer[] }[],
): PlugScanResult {
  const candidates = new Map<string, PlugScanResult["candidates"][number]>();
  for (const { name, answers } of results)
    for (const { packet, address } of answers) {
      if (packet.length !== 32 || packet.readUInt32BE() !== 0x21310020)
        continue;
      const deviceId = String(packet.readUInt32BE(8));
      if (deviceId === "0" || deviceId === "4294967295") continue;
      const found = candidates.get(deviceId);
      if (!found)
        candidates.set(deviceId, { deviceId, address, sources: [name] });
      else if (!found.sources.includes(name)) found.sources.push(name);
    }
  return { paths: results.length, candidates: [...candidates.values()] };
}
const command = "device.miio";
export class MiioNetwork implements PlugAdapter {
  readonly provider = {
    id: "xiaomi",
    name: "小米",
    models: xiaomiModels,
    credential: { hint: "32 位十六进制" },
  };
  readonly validate = validateXiaomiPlug;
  private readonly scans = new Map<
    string,
    { key: string; at: number; result: Promise<PlugScanResult> }
  >();
  constructor(
    private readonly store: Pick<SQLiteSmartPlugStore, "peers">,
    private readonly channels: Pick<DeviceChannels, "call" | "commandState">,
    private readonly now: () => number,
  ) {}
  private async peers(site: string, exclude: string | null) {
    const paths: (Path & { cidr: string; id: string })[] = [];
    for (const peer of await this.store.peers(site, exclude)) {
      if (
        !currentDeviceSync({
          lastSeenAtMs: Number(peer.seen),
          nowMs: this.now(),
        }) ||
        this.channels.commandState(peer.id, [command]) !== "ready"
      )
        continue;
      for (const nic of WolInterfacesSchema.parse(
        JSON.parse(peer.interfaces),
      )) {
        paths.push({
          cidr: discoverySubnet(nic.address + "/" + nic.prefix).cidr,
          id: peer.id + "/" + nic.address,
          name: peer.name + " · " + nic.name,
          send: async (address, packet) => {
            const answers = await this.channels.call(
              peer.id,
              (id) => ({ id, type: command }),
              AbortSignal.timeout(3000),
              {
                request: MiioRequestSchema.parse({
                  interfaceAddress: nic.address,
                  address,
                  packet: packet.toString("base64"),
                }),
                maxBytes: 65536,
                decode: (v) => MiioRepliesSchema.parse(v),
              },
            );
            return answers
              .filter((a) => !address || a.address === address)
              .map((a) => ({
                address: a.address,
                packet: Buffer.from(a.packet, "base64"),
              }));
          },
        });
      }
    }
    return paths;
  }
  async relaySubnets(site: string) {
    return (await this.peers(site, null)).map((p) => p.cidr);
  }
  private async direct(site: string, exclude: string | null) {
    const paths: Path[] = await this.peers(site, exclude);
    if (site === "local")
      paths.unshift({
        name: "Controller",
        send: async (address, packet) =>
          address ? [{ address, packet: await datagram(address, packet) }] : [],
      });
    return paths;
  }
  async scan(view: PlugScanSettingsView, address?: string, automatic = false) {
    const site = view.siteId;
    if (address) return this.discover(await this.direct(site, null), address);
    const local = site === "local" ? controllerNics() : [];
    const peers = await this.peers(site, null);
    const key = JSON.stringify([
      view.effectiveSubnets,
      local,
      peers.map((p) => [p.id, p.cidr]),
    ]);
    const previous = this.scans.get(site);
    if (automatic && previous?.key === key && this.now() - previous.at < 60000)
      return previous.result;
    const paths: Path[] = [];
    for (const cidr of view.effectiveSubnets) {
      const subnet = discoverySubnet(cidr);
      const previousPaths = paths.length;
      for (const nic of local.filter((n) => n.cidr === cidr))
        paths.push({
          name: "Controller · " + nic.name,
          send: () => localDiscovery(nic.address, subnet, false),
        });
      for (const peer of peers.filter((p) => p.cidr === cidr))
        paths.push({
          name: peer.name,
          send: async () =>
            (await peer.send(undefined, hello)).filter((r) =>
              subnet.contains(r.address),
            ),
        });
      if (site === "local" && paths.length === previousPaths)
        paths.push({
          name: "Controller · " + cidr,
          send: () => localDiscovery(undefined, subnet, true),
        });
    }
    const result = this.discover(paths);
    this.scans.set(site, { key, at: this.now(), result });
    return result;
  }
  private async discover(paths: Path[], address?: string) {
    const reads = await Promise.allSettled(
      paths.map(async (path) => ({
        name: path.name,
        answers: await path.send(address, hello),
      })),
    );
    return mergeDiscovery(
      reads.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])),
    );
  }
  async clients({ siteId, exclude, deviceId, address, token }: PlugTarget) {
    if (!token) return [];
    return (await this.direct(siteId, exclude)).map(
      (path) =>
        new XiaomiPlug(
          { deviceId, address },
          Buffer.from(token, "hex"),
          async (host, packet) => {
            const response = (await path.send(host, packet))[0];
            if (!response) throw new Error("No miIO response");
            return response.packet;
          },
        ),
    );
  }
}
