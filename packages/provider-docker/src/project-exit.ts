import { isIPv4 } from "node:net";
import { privateRouteTargetSchema } from "@hitchlet/contracts/internal";
import type {
  NetworkDenyRule,
  ProjectEndpoint,
  ProvisionPlan,
} from "@hitchlet/execution-contract";
import { dockerObject as obj } from "./docker-inspection.js";

type PrivateNetwork = NonNullable<ProjectEndpoint["exit"]>["privateNetwork"];

function validatePrivate(address: string, site: PrivateNetwork) {
  if (!site) return;
  if (!isIPv4(site.address) || site.address === address)
    throw Error("Invalid private DNS peer");
  privateRouteTargetSchema.parse({
    domain: site.domain,
    destination: site.destination,
  });
}

// A frozen exit is mandatory, including on a new claim for the same generation.
export function assertProjectExit(
  plan: ProvisionPlan,
  endpoint?: ProjectEndpoint,
) {
  const network = plan.resolved?.network;
  const selected = network?.exit;
  const exit = endpoint?.exit;
  if (selected === undefined && !exit) return;
  if (exit) validatePrivate(exit.address, exit.privateNetwork);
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
  site?: PrivateNetwork,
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
  validatePrivate(address, site);
  const routes = routed.find((peer) => peer.netbirdIp === address)?.networks;
  const privateRoutes = site
    ? routed.find((peer) => peer.netbirdIp === site.address)?.networks
    : undefined;
  const expected = site ? 2 : 1;
  const healthy = (ip: string, domain?: string) =>
    dns
      .map(obj)
      .some(
        (resolver) =>
          resolver.enabled === true &&
          !resolver.error &&
          (resolver.domains == null
            ? !domain
            : Array.isArray(resolver.domains) &&
              (domain
                ? resolver.domains.length === 1 &&
                  resolver.domains[0] === domain
                : resolver.domains.length === 0)) &&
          Array.isArray(resolver.servers) &&
          resolver.servers.length === 1 &&
          resolver.servers[0] === ip + ":53",
      );
  if (
    routed.length !== expected ||
    !Array.isArray(routes) ||
    new Set(routes).size !== routes.length ||
    !routes.includes("0.0.0.0/0") ||
    routes.some((r) => r !== "0.0.0.0/0" && r !== "::/0") ||
    dns.length !== expected ||
    !healthy(address) ||
    (site &&
      (!Array.isArray(privateRoutes) ||
        privateRoutes.length !== 1 ||
        privateRoutes[0] !== site.destination.cidr ||
        !healthy(site.address, site.domain)))
  )
    throw Error("Designated project exit or DNS not selected");
}

// Keep non-public ranges closed after the overlay and any explicit site service.
// Platform management denials still take precedence over the service.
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
  privateNetwork?: PrivateNetwork;
  deny: readonly NetworkDenyRule[];
}>;

// A withdrawn /32 otherwise resolves via NetBird's own 0/0. Prefer the exact
// route for this workload and stop there if it is no longer distributed.
export function privateRoute(
  policy: ExitPolicy,
  own: string,
  check: boolean,
): string {
  const site = policy.privateNetwork;
  if (!site) return "";
  validatePrivate(policy.address, site);
  if (!isIPv4(own)) throw Error("Invalid project address");
  const target = site.destination.cidr.slice(0, -3);
  const resolver = site.address;
  const reply = (protocol: string) =>
    check
      ? "ip -4 route get " +
        own +
        " from " +
        resolver +
        " iif wt0 ipproto " +
        protocol +
        ' sport 53 | grep -Fq "dev lo"'
      : "ip rule add pref 0 from " +
        resolver +
        "/32 to " +
        own +
        "/32 iif wt0 ipproto " +
        protocol +
        " sport 53 lookup local";
  const selector = " to " + target + " iif app0 ";
  const match = "lookup netbird suppress_prefixlength 31";
  return [
    reply("udp"),
    reply("tcp"),
    ...(check
      ? [
          "ip -4 rule show pref 3 | grep -Fq '" + selector + match + "'",
          "ip -4 rule show pref 4 | grep -Fq '" + selector + "unreachable'",
          "ip -4 route get " +
            target +
            " from " +
            own +
            ' iif app0 | grep -Fq "dev wt0"',
        ]
      : [
          "ip rule add pref 3" + selector + match,
          "ip rule add pref 4" + selector + "unreachable",
        ]),
  ].join("\n");
}

export function exitFilter(
  net: string,
  { address, deny, privateNetwork: site }: ExitPolicy,
  check: boolean,
) {
  if (!isIPv4(address)) throw Error("Invalid exit address");
  validatePrivate(address, site);
  const drops = new Set(deny.flatMap(managementDrops));
  const ipt = "iptables -w -t raw ";
  const rule = ipt + (check ? "-C" : "-A") + " HITCHLET_EXIT -d ";
  const peers = site ? [address, site.address] : [address];
  const allow: string[] = [];
  const dns: string[] = [];
  if (site) {
    const { cidr, protocol, ports } = site.destination;
    for (const port of new Set(ports))
      allow.push(
        rule + cidr + " -p " + protocol + " --dport " + port + " -j RETURN",
      );
    // NetBird may retry its primary resolver if the match group disappears.
    // Include each DNS label length and the root terminator. Restrict this
    // check to the endpoint's own cleartext, primary upstream DNS packets.
    const suffix =
      site.domain
        .split(".")
        .map((label) =>
          Buffer.from(
            String.fromCharCode(label.length) + label,
            "ascii",
          ).toString("hex"),
        )
        .join("") + "00";
    // Keep the peer cgroup guard first, including on provisioning readback.
    // Its RETURN falls through to these filters for both DNS transports.
    for (const transport of ["udp", "tcp"])
      dns.push(
        ipt +
          (check ? "-C OUTPUT" : "-I OUTPUT 2") +
          " -o wt0 -d " +
          address +
          " -p " +
          transport +
          " --dport 53 -m string --algo kmp --icase --hex-string '|" +
          suffix +
          "|' -j DROP",
      );
  }
  return [
    ...(check ? [] : [ipt + "-N HITCHLET_EXIT"]),
    ...peers.map((ip) => rule + ip + " -j DROP"),
    rule + net + " -j RETURN",
    ...Array.from(drops, (d) => rule + d + " -j DROP"),
    ...allow,
    ...nonPublic.map((d) => rule + d + " -j DROP"),
    ipt + (check ? "-C" : "-I") + " PREROUTING -i app0 -j HITCHLET_EXIT",
    ...peers.map(
      (ip) =>
        "iptables -w " +
        (check ? "-C" : "-I") +
        " FORWARD -o app0 -s " +
        ip +
        " -j DROP",
    ),
    ...dns,
  ].join("\n");
}
