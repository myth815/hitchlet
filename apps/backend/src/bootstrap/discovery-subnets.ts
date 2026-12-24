import { networkInterfaces } from "node:os";
import type {
  PlugScanSettings,
  PlugScanSettingsView,
} from "@hitchlet/contracts/admin";

function ipv4Number(address: string) {
  return address.split(".").reduce((n, part) => n * 256 + Number(part), 0);
}
function dotted(n: number) {
  return [24, 16, 8, 0].map((shift) => (n >>> shift) & 255).join(".");
}

// Prefixes and addresses are validated by the scan contract or reported by the OS.
export function discoverySubnet(cidr: string) {
  const [address, mask] = cidr.split("/");
  const prefix = Number(mask);
  const size = 2 ** (32 - prefix);
  const start = Math.floor(ipv4Number(address!) / size) * size;
  const last = start + size - 1;
  return {
    cidr: dotted(start) + "/" + prefix,
    broadcast: dotted(last),
    contains: (ip: string) => {
      const n = ipv4Number(ip);
      return n > start && n < last;
    },
    // A routed /24 or smaller has at most 254 hosts. Never expand a Docker /16 into individual probes.
    probeAddresses: () =>
      size <= 256
        ? Array.from({ length: size - 2 }, (_, index) =>
            dotted(start + index + 1),
          )
        : [],
  };
}

export function normalizeSubnets(cidrs: string[]) {
  return Array.from(new Set(cidrs.map((c) => discoverySubnet(c).cidr)));
}
export function controllerNics(interfaces = networkInterfaces()) {
  return Object.entries(interfaces).flatMap(([name, entries]) =>
    (entries ?? []).flatMap((i) => {
      if (i.internal || i.family !== "IPv4" || !i.cidr) return [];
      const prefix = Number(i.cidr.split("/")[1]);
      if (!(prefix >= 1 && prefix <= 30)) return [];
      return [{ name, address: i.address, cidr: discoverySubnet(i.cidr).cidr }];
    }),
  );
}
export function scanScope(
  settings: PlugScanSettings,
  local: string[],
  peers: string[],
): PlugScanSettingsView {
  const detectedSubnets = normalizeSubnets(
    settings.siteId === "local" ? local : peers,
  );
  const effectiveSubnets = settings.subnets ?? detectedSubnets;
  const direct = new Set([...local, ...peers]);
  return {
    ...settings,
    detectedSubnets,
    effectiveSubnets,
    routedSubnets: effectiveSubnets.filter((s) => !direct.has(s)),
  };
}
