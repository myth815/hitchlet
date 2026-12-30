import { isIPv4 } from "node:net";
import type {
  NetworkDenyRule,
  ProjectEndpoint,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { dockerObject as obj } from "./docker-inspection.js";

// A frozen exit is mandatory, including on a new claim for the same generation.
export function assertProjectExit(
  plan: ProvisionPlan,
  endpoint?: ProjectEndpoint,
) {
  const network = plan.resolved?.network;
  const selected = network?.exit;
  const exit = endpoint?.exit;
  if (selected === undefined && !exit) return;
  if (
    !exit ||
    !selected ||
    exit.name !== selected ||
    !isIPv4(exit.address) ||
    !endpoint?.isolated ||
    plan.containerGroup ||
    network.mode !== "isolated_bridge" ||
    network.enforcement !== "docker_iptables" ||
    network.allowedIngressSourceCidrs.length ||
    network.ipv6 !== "disabled" ||
    network.allowedEgress.length
  )
    throw Error(
      "Designated exit requires the original isolated project endpoint",
    );
}

// A lazy NetBird peer can be Idle until the first query. Its distribution,
// primary DNS and local route must already be in effect before first use.
export function assertExitStatus(
  status: Record<string, unknown>,
  address: string,
) {
  const peers = obj(status.peers).details;
  const dns = status.dnsServers;
  if (!Array.isArray(peers) || !Array.isArray(dns))
    throw Error("Exit status unavailable");
  const routed = peers
    .map(obj)
    .filter(
      (p) =>
        p.networks != null && (!Array.isArray(p.networks) || p.networks.length),
    );
  const routes = routed[0]?.networks;
  const resolver = obj(dns[0]);
  if (
    routed.length !== 1 ||
    routed[0]?.netbirdIp !== address ||
    !Array.isArray(routes) ||
    new Set(routes).size !== routes.length ||
    !routes.includes("0.0.0.0/0") ||
    routes.some((r) => r !== "0.0.0.0/0" && r !== "::/0") ||
    dns.length !== 1 ||
    resolver.enabled !== true ||
    resolver.error ||
    (resolver.domains != null &&
      (!Array.isArray(resolver.domains) || resolver.domains.length)) ||
    !Array.isArray(resolver.servers) ||
    resolver.servers.length !== 1 ||
    resolver.servers[0] !== address + ":53"
  )
    throw Error("Designated project exit or DNS not selected");
}

// Only overlay destinations may use a non-public address. Keep the original
// native bridge deny list effective for forwarded traffic through the exit.
const nonPublic = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
];

function managementDrops(rule: NetworkDenyRule): string[] {
  const [ip, bits, ...extra] = rule.cidr.split("/");
  if (
    !ip ||
    !isIPv4(ip) ||
    extra.length ||
    (bits !== undefined && (!/^\d{1,2}$/.test(bits) || Number(bits) > 32))
  )
    throw Error("Invalid project exit deny address");
  if (rule.protocol === "any") return [rule.cidr];
  if (rule.protocol !== "tcp" && rule.protocol !== "udp")
    throw Error("Invalid project exit deny protocol");
  const base = rule.cidr + " -p " + rule.protocol;
  return rule.ports === "any"
    ? [base]
    : rule.ports.map((port) => {
        if (!Number.isInteger(port) || port < 1 || port > 65535)
          throw Error("Invalid project exit deny port");
        return base + " --dport " + port;
      });
}

export type ExitPolicy = Readonly<{
  address: string;
  deny: readonly NetworkDenyRule[];
}>;

export function exitFilter(
  net: string,
  { address, deny }: ExitPolicy,
  check: boolean,
) {
  if (!isIPv4(address)) throw Error("Invalid exit address");
  const drops = new Set([...nonPublic, ...deny.flatMap(managementDrops)]);
  const ipt = "iptables -w -t raw ";
  const rule = ipt + (check ? "-C" : "-A") + " HITCHLET_EXIT -d ";
  return [
    ...(check ? [] : [ipt + "-N HITCHLET_EXIT"]),
    // The routing peer is infrastructure, not another project member.
    rule + address + " -j DROP",
    rule + net + " -j RETURN",
    ...Array.from(drops, (d) => rule + d + " -j DROP"),
    ipt + (check ? "-C" : "-I") + " PREROUTING -i app0 -j HITCHLET_EXIT",
    "iptables -w " +
      (check ? "-C" : "-I") +
      " FORWARD -o app0 -s " +
      address +
      " -j DROP",
  ].join("\n");
}
