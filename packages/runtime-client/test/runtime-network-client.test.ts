import https from "node:https";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  RuntimeNetworkHttpClient,
  RuntimeAgentTransportError,
  assertRuntimeNetworkResponse,
  buildRuntimeNetworkCommand,
  buildRuntimeNetworkPlan,
} from "@hitchlet/runtime-client";

const plan = buildRuntimeNetworkPlan({
  installationId: "install",
  runtimeIdentityId: "runtime",
  nativeEngineId: "engine",
  allocationId: "allocation",
  generation: 1,
  operationId: "operation",
  controlVersion: 1,
  networkId: "network",
  networkName: "hl-allocation",
  networkSubnet: "172.30.77.0/24",
  containerIds: ["container"],
  bridgeInterface: "br-0123456789ab",
  bridgeGateway: "172.30.77.1",
  userlandProxy: true,
  publishedPorts: [
    {
      containerId: "container",
      protocol: "tcp",
      hostPort: 24001,
      containerPort: 22,
      hostAddress: "192.0.2.10",
    },
  ],
  grantId: "grant",
  networkRevisionId: "network-revision",
  frozenDenyRevisionId: "deny-frozen",
  effectiveDenyRevisionId: "deny-effective",
  ingressSourceCidrs: ["192.0.2.0/24"],
  egress: [{ cidr: "192.0.2.20/32", protocol: "tcp", ports: [2049] }],
  managementDeny: [],
});

const ensure = buildRuntimeNetworkCommand({
  kind: "network.ensure",
  installationId: plan.installationId,
  runtimeIdentityId: plan.runtimeIdentityId,
  agentId: "agent",
  commandId: "command",
  operationId: plan.operationId,
  allocationId: plan.allocationId,
  generation: plan.generation,
  controlVersion: plan.controlVersion,
  controllerEpoch: 1,
  deadline: new Date(Date.now() + 60_000).toISOString(),
  plan,
});

describe("Runtime Network Agent response binding", () => {
  it("accepts only evidence for the requested command and exact ruleset", () => {
    const result = {
      commandId: ensure.commandId,
      operationId: ensure.operationId,
      allocationId: ensure.allocationId,
      generation: ensure.generation,
      nativeEngineId: plan.nativeEngineId,
      status: "installed" as const,
      rulesetHash: plan.expectedRulesetHash,
      verifiedAt: new Date().toISOString(),
    };
    expect(() => assertRuntimeNetworkResponse(ensure, result)).not.toThrow();
    expect(() =>
      assertRuntimeNetworkResponse(ensure, { ...result, commandId: "other" }),
    ).toThrow(/does not match the command/);
    expect(() =>
      assertRuntimeNetworkResponse(ensure, {
        ...result,
        rulesetHash: "sha256:" + "0".repeat(64),
      }),
    ).toThrow(/ruleset hash mismatch/);
  });
});

it("never retries an interrupted device Runtime operation against Controller loopback", async () => {
  if (ensure.kind !== "network.ensure") throw new Error("invalid fixture");
  const request = vi.spyOn(https, "request").mockImplementation(() => {
    throw new RuntimeAgentTransportError(true);
  });
  const opened: string[] = [];
  try {
    const client = new RuntimeNetworkHttpClient({
      baseUrl: "https://127.0.0.1:8443",
      loadCredentials: async () => ({
        token: "fixture",
        ca: Buffer.alloc(0),
        key: Buffer.alloc(0),
        cert: Buffer.alloc(0),
      }),
      networkStream: async (action, signal) => {
        signal.throwIfAborted();
        opened.push(action.kind);
        throw new Error("disconnected");
      },
    });
    await expect(client.ensure(ensure)).rejects.toBeInstanceOf(
      RuntimeAgentTransportError,
    );
    const identity = {
      installationId: plan.installationId,
      runtimeIdentityId: plan.runtimeIdentityId,
      nativeEngineId: plan.nativeEngineId,
    };
    const location = { kind: "local" as const, path: "/engine" };
    await expect(
      client.engineWorkspace({
        ...identity,
        requestId: randomUUID(),
        action: "probe",
        location,
      }),
    ).rejects.toBeInstanceOf(RuntimeAgentTransportError);
    for (const action of ["prepare", "inspect", "remove"] as const) {
      await expect(
        client.engineWorkspace({
          ...identity,
          requestId: randomUUID(),
          action,
          storage: {
            ...location,
            revisionId: randomUUID(),
            backingId: "1".repeat(64),
          },
          owner: {
            name: "hitchlet-test-workspace",
            allocationId: "test",
            generation: 1,
            contractHash: "hash",
          },
        }),
      ).rejects.toBeInstanceOf(RuntimeAgentTransportError);
    }
    await expect(
      client.storageFacts({
        ...identity,
        requestId: randomUUID(),
        mounts: [],
      }),
    ).rejects.toBeInstanceOf(RuntimeAgentTransportError);
    expect(opened).toEqual([
      ensure.kind,
      "probe",
      "prepare",
      "inspect",
      "remove",
      "storage.facts",
    ]);
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
  }
});
