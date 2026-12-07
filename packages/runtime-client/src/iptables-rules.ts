import type { RuntimeNetworkPlan } from "@hitchlet/contracts/internal";

export type RuntimeNetworkRuleSet = Readonly<{
  inputHost: string;
  inputProxy: string;
  forward: string;
  rules: Readonly<Record<string, readonly (readonly string[])[]>>;
}>;

/** Compile the exact owned iptables argv lines. Hashing these lines binds expectedRulesetHash to readback. */
export function runtimeNetworkRulesMaterial(
  plan: RuntimeNetworkPlan,
  revoked = false,
): RuntimeNetworkRuleSet {
  const suffix = chainSuffix(
    `${plan.installationId}/${plan.allocationId}/${plan.generation}`,
  );
  const inputHost = `HLI${suffix}`;
  const inputProxy = `HLP${suffix}`;
  const forward = `HLF${suffix}`;
  const inputProxyHooks: string[][] = [];
  if (plan.userlandProxy)
    for (const port of plan.publishedPorts)
      inputProxyHooks.push([
        ...(port.hostAddress === "0.0.0.0" ? [] : ["-d", port.hostAddress]),
        "-p",
        port.protocol,
        "--dport",
        String(port.hostPort),
        "-j",
        inputProxy,
      ]);
  const inputHooks: string[][] = [
    ["-i", plan.bridgeInterface, "-j", inputHost],
    ...inputProxyHooks,
  ];
  const hostRules: string[][] = [];
  for (const deny of plan.managementDeny) {
    if (deny.protocol === "any")
      hostRules.push(["-d", deny.cidr, "-j", "DROP"]);
    else if (deny.ports === "any")
      hostRules.push(["-d", deny.cidr, "-p", deny.protocol, "-j", "DROP"]);
    else
      for (const port of deny.ports)
        hostRules.push([
          "-d",
          deny.cidr,
          "-p",
          deny.protocol,
          "--dport",
          String(port),
          "-j",
          "DROP",
        ]);
  }
  for (const destination of plan.egress) {
    if (destination.destinationScope !== "host") continue;
    for (const port of destination.ports)
      hostRules.push([
        "-i",
        plan.bridgeInterface,
        "-s",
        plan.networkSubnet,
        "-d",
        destination.cidr,
        "-p",
        destination.protocol,
        "--dport",
        String(port),
        "-j",
        // Revoke must also precede the legacy gateway reply allowance.
        revoked ? "DROP" : "ACCEPT",
      ]);
  }
  hostRules.push([
    "-i",
    plan.bridgeInterface,
    "-s",
    plan.networkSubnet,
    "-d",
    plan.bridgeGateway,
    "-m",
    "conntrack",
    "--ctstate",
    "ESTABLISHED,RELATED",
    "-j",
    "ACCEPT",
  ]);
  hostRules.push(["-j", "DROP"]);
  const proxyRules: string[][] = [];
  for (const deny of plan.managementDeny) {
    if (deny.protocol === "any")
      proxyRules.push(["-d", deny.cidr, "-j", "DROP"]);
    else if (deny.ports === "any")
      proxyRules.push(["-d", deny.cidr, "-p", deny.protocol, "-j", "DROP"]);
    else
      for (const port of deny.ports)
        proxyRules.push([
          "-d",
          deny.cidr,
          "-p",
          deny.protocol,
          "--dport",
          String(port),
          "-j",
          "DROP",
        ]);
  }
  if (!revoked)
    for (const source of plan.ingressSourceCidrs)
      proxyRules.push(["-s", source, "-j", "RETURN"]);
  proxyRules.push(["-j", "DROP"]);
  const forwardHooks: string[][] = [
    ["-i", plan.bridgeInterface, "-j", forward],
    ["-o", plan.bridgeInterface, "-j", forward],
  ];
  const forwardRules: string[][] = [];
  for (const deny of plan.managementDeny) {
    if (deny.protocol === "any") {
      forwardRules.push([
        "-i",
        plan.bridgeInterface,
        "-d",
        deny.cidr,
        "-j",
        "DROP",
      ]);
      forwardRules.push([
        "-o",
        plan.bridgeInterface,
        "-s",
        deny.cidr,
        "-j",
        "DROP",
      ]);
    } else if (deny.ports === "any") {
      forwardRules.push([
        "-i",
        plan.bridgeInterface,
        "-d",
        deny.cidr,
        "-p",
        deny.protocol,
        "-j",
        "DROP",
      ]);
      forwardRules.push([
        "-o",
        plan.bridgeInterface,
        "-s",
        deny.cidr,
        "-p",
        deny.protocol,
        "-j",
        "DROP",
      ]);
    } else {
      for (const port of deny.ports) {
        forwardRules.push([
          "-i",
          plan.bridgeInterface,
          "-d",
          deny.cidr,
          "-p",
          deny.protocol,
          "--dport",
          String(port),
          "-j",
          "DROP",
        ]);
        forwardRules.push([
          "-o",
          plan.bridgeInterface,
          "-s",
          deny.cidr,
          "-p",
          deny.protocol,
          "--sport",
          String(port),
          "-j",
          "DROP",
        ]);
      }
    }
  }
  if (!revoked) {
    for (const link of plan.memberLinks ?? []) {
      for (const port of link.ports) {
        forwardRules.push([
          "-i",
          plan.bridgeInterface,
          "-o",
          plan.bridgeInterface,
          "-s",
          link.fromIpv4,
          "-d",
          link.toIpv4,
          "-p",
          "tcp",
          "--dport",
          String(port),
          "-j",
          "RETURN",
        ]);
        forwardRules.push([
          "-i",
          plan.bridgeInterface,
          "-o",
          plan.bridgeInterface,
          "-s",
          link.toIpv4,
          "-d",
          link.fromIpv4,
          "-p",
          "tcp",
          "--sport",
          String(port),
          "-m",
          "conntrack",
          "--ctstate",
          "ESTABLISHED,RELATED",
          "-j",
          "RETURN",
        ]);
      }
    }
    forwardRules.push([
      "-i",
      plan.bridgeInterface,
      "-o",
      plan.bridgeInterface,
      "-j",
      "DROP",
    ]);
    forwardRules.push([
      "-o",
      plan.bridgeInterface,
      "-d",
      plan.networkSubnet,
      "-m",
      "conntrack",
      "--ctstate",
      "ESTABLISHED,RELATED",
      "-j",
      "RETURN",
    ]);
    forwardRules.push([
      "-i",
      plan.bridgeInterface,
      "-m",
      "conntrack",
      "--ctstate",
      "ESTABLISHED,RELATED",
      "-j",
      "RETURN",
    ]);
    for (const port of plan.publishedPorts) {
      for (const source of plan.ingressSourceCidrs)
        forwardRules.push([
          "-o",
          plan.bridgeInterface,
          "-d",
          plan.networkSubnet,
          "-s",
          source,
          "-p",
          port.protocol,
          "--dport",
          String(port.containerPort),
          "-j",
          "RETURN",
        ]);
      if (plan.userlandProxy)
        forwardRules.push([
          "-o",
          plan.bridgeInterface,
          "-d",
          plan.networkSubnet,
          "-s",
          plan.bridgeGateway,
          "-p",
          port.protocol,
          "--dport",
          String(port.containerPort),
          "-j",
          "RETURN",
        ]);
    }
    for (const destination of plan.egress) {
      if (destination.destinationScope === "host") continue;
      for (const port of destination.ports) {
        forwardRules.push([
          "-i",
          plan.bridgeInterface,
          "!",
          "-o",
          plan.bridgeInterface,
          "-d",
          destination.cidr,
          "-p",
          destination.protocol,
          "--dport",
          String(port),
          "-j",
          "RETURN",
        ]);
      }
    }
  }
  if (revoked)
    forwardRules.push([
      "-i",
      plan.bridgeInterface,
      "-o",
      plan.bridgeInterface,
      "-j",
      "DROP",
    ]);
  forwardRules.push(["-i", plan.bridgeInterface, "-j", "DROP"]);
  forwardRules.push([
    "-o",
    plan.bridgeInterface,
    "-d",
    plan.networkSubnet,
    "-j",
    "DROP",
  ]);
  return {
    inputHost,
    inputProxy,
    forward,
    rules: {
      [inputHost]: hostRules,
      [inputProxy]: proxyRules,
      [forward]: forwardRules,
      INPUT: inputHooks,
      "DOCKER-USER": forwardHooks,
    },
  };
}

function chainSuffix(value: string): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ (code + index), 0x85ebca6b) >>> 0;
  }
  return (
    first.toString(16).padStart(8, "0").toUpperCase() +
    second.toString(16).padStart(8, "0").toUpperCase()
  );
}
