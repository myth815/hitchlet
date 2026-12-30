import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  canonicalRuntimeNetworkValue,
  runtimeNetworkCommandSchema,
  type RuntimeNetworkCommand,
  type RuntimeNetworkPlan,
} from "@hitchlet/contracts/internal";
import { runtimeNetworkRulesMaterial } from "@hitchlet/runtime-client/iptables-rules";
import { FileJournal } from "../src/journal.js";
import type { LocalEngine } from "../src/engine.js";
import type { Firewall } from "../src/firewall.js";
import { NetworkWorker } from "../src/worker.js";
import {
  runFixedCommand,
  FixedCommandTimeoutError,
} from "../src/command-exec.js";

const root = await mkdtemp(join(tmpdir(), "hitchlet-runtime-agent-test-"));
afterEach(async () => rm(root, { recursive: true, force: true }));

function makePlan(
  overrides: Partial<RuntimeNetworkPlan> = {},
): RuntimeNetworkPlan {
  const base = {
    installationId: "install-1",
    runtimeIdentityId: "runtime-1",
    nativeEngineId: "engine-1",
    allocationId: "allocation-1",
    generation: 1,
    operationId: "operation-1",
    controlVersion: 1,
    networkId: "network-1",
    networkName: "hl-test",
    networkSubnet: "172.30.77.0/24",
    containerIds: ["container-1"],
    bridgeInterface: "br-123456789abc",
    bridgeGateway: "172.30.77.1",
    userlandProxy: true,
    publishedPorts: [
      {
        containerId: "container-1",
        protocol: "tcp" as const,
        hostPort: 24001,
        containerPort: 22,
        hostAddress: "192.0.2.10",
      },
    ],
    grantId: "grant-1",
    networkRevisionId: "network-rev-1",
    frozenDenyRevisionId: "deny-frozen-1",
    effectiveDenyRevisionId: "deny-live-2",
    ingressSourceCidrs: ["192.0.2.0/24"],
    egress: [
      { cidr: "192.0.2.20/32", protocol: "tcp" as const, ports: [2049] },
    ],
    managementDeny: [
      { cidr: "192.0.2.30/32", protocol: "tcp" as const, ports: [443] },
    ],
  };
  const material = {
    ...base,
    ...overrides,
    expectedRulesetHash: "sha256:" + "0".repeat(64),
  };
  const expectedRulesetHash = hash(
    runtimeNetworkRulesMaterial(material as RuntimeNetworkPlan),
  );
  return { ...material, expectedRulesetHash } as RuntimeNetworkPlan;
}

function command(
  kind: RuntimeNetworkCommand["kind"],
  plan: RuntimeNetworkPlan,
  controllerEpoch = 1,
  deadline = new Date(Date.now() + 60_000).toISOString(),
): RuntimeNetworkCommand {
  const raw = {
    kind,
    installationId: plan.installationId,
    runtimeIdentityId: plan.runtimeIdentityId,
    agentId: "agent-1",
    commandId: randomUUID(),
    operationId: plan.operationId,
    allocationId: plan.allocationId,
    generation: plan.generation,
    controlVersion: plan.controlVersion,
    controllerEpoch,
    deadline,
    plan,
  };
  return runtimeNetworkCommandSchema.parse({ ...raw, contentHash: hash(raw) });
}

const hash = (value: unknown) =>
  `sha256:${createHash("sha256").update(canonicalRuntimeNetworkValue(value)).digest("hex")}`;

class FakeEngine {
  calls: string[] = [];
  fail = false;
  async assertEngine() {
    this.calls.push("engine");
    if (this.fail) throw new Error("wrong engine");
    return "engine-1";
  }
  async inspectAllocation(plan: RuntimeNetworkPlan) {
    this.calls.push("inspect-allocation");
    return {
      bridge: plan.bridgeInterface,
      gateway: plan.bridgeGateway,
      subnet: plan.networkSubnet,
      containers: [],
    };
  }
  async assertAllocationAbsent() {
    this.calls.push("assert-absent");
  }
}

class FakeFirewall implements Firewall {
  calls: string[] = [];
  failApply = false;
  hangPidFile: string | undefined;
  private async hangIfRequested() {
    const pidFile = this.hangPidFile;
    if (!pidFile) return;
    this.hangPidFile = undefined;
    await runFixedCommand(process.execPath, [
      "-e",
      'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
      pidFile,
    ]);
  }
  async apply(plan: RuntimeNetworkPlan) {
    this.calls.push(`apply:${plan.expectedRulesetHash}`);
    await this.hangIfRequested();
    if (this.failApply) throw new Error("apply failed");
    return plan.expectedRulesetHash;
  }
  async inspect(plan: RuntimeNetworkPlan) {
    this.calls.push("inspect");
    return plan.expectedRulesetHash;
  }
  async revoke(plan: RuntimeNetworkPlan) {
    this.calls.push("revoke");
    await this.hangIfRequested();
    return plan.expectedRulesetHash;
  }
  async remove() {
    this.calls.push("remove");
  }
}

function harness(
  path: string,
  engine = new FakeEngine(),
  firewall = new FakeFirewall(),
) {
  const journal = new FileJournal(path);
  return {
    worker: new NetworkWorker(
      {
        installationId: "install-1",
        runtimeIdentityId: "runtime-1",
        agentId: "agent-1",
      },
      journal,
      engine as unknown as LocalEngine,
      firewall,
    ),
    journal,
    engine,
    firewall,
  };
}

describe("runtime network command journal and fencing", () => {
  it("replays a durable receipt across agent restart without repeating firewall work", async () => {
    const journal = join(root, "replay.json");
    const { worker: first, firewall } = harness(journal);
    const ensure = command("network.ensure", makePlan());
    const result = await first.execute(ensure);
    expect(result.status).toBe("installed");
    const { worker: restarted } = harness(journal);
    await expect(restarted.execute(ensure)).resolves.toEqual(result);
    expect(firewall.calls).toHaveLength(1);
  });

  it("rejects same command id with changed content and stale controller epochs", async () => {
    const { worker } = harness(join(root, "fence.json"));
    const first = command("network.ensure", makePlan(), 4);
    await worker.execute(first);
    const changed = {
      ...first,
      deadline: new Date(Date.now() + 90_000).toISOString(),
    } as RuntimeNetworkCommand;
    await expect(worker.execute(changed)).rejects.toThrow(
      /content hash mismatch/,
    );
    await expect(
      worker.execute(
        command("network.inspect", makePlan({ operationId: "operation-2" }), 3),
      ),
    ).rejects.toThrow(/Stale controller epoch/);
  });

  it("persists a revoke tombstone before returning and blocks late ensure after restart", async () => {
    const journal = join(root, "tombstone.json");
    const plan = makePlan();
    const { worker: first } = harness(journal);
    expect((await first.execute(command("network.revoke", plan))).status).toBe(
      "revoked",
    );
    const { worker: restarted } = harness(journal);
    await expect(
      restarted.execute(command("network.ensure", plan)),
    ).rejects.toThrow(/cannot be re-enabled/);
  });

  it("accepts revoke for an owned network created before any container", async () => {
    const plan = makePlan({ containerIds: [], publishedPorts: [] });
    const { worker, engine, firewall } = harness(
      join(root, "partial-create.json"),
    );
    expect((await worker.execute(command("network.revoke", plan))).status).toBe(
      "revoked",
    );
    expect(engine.calls).toContain("inspect-allocation");
    expect(firewall.calls).toContain("revoke");
    expect(() => command("network.ensure", plan)).toThrow();
    expect(() => command("network.inspect", plan)).toThrow();
  });

  it("serializes a revoke racing with ensure so the revoke is final", async () => {
    const { worker, firewall } = harness(join(root, "race.json"));
    const plan = makePlan();
    const [ensure, revoke] = await Promise.all([
      worker.execute(command("network.ensure", plan)),
      worker.execute(command("network.revoke", plan)),
    ]);
    expect([ensure.status, revoke.status]).toEqual(["installed", "revoked"]);
    await expect(
      worker.execute(command("network.ensure", plan)),
    ).rejects.toThrow(/cannot be re-enabled/);
    expect(firewall.calls.at(-1)).toBe("revoke");
  });

  it("refuses an unverified or wrong local Engine before applying rules", async () => {
    const engine = new FakeEngine();
    engine.fail = true;
    const { worker, firewall } = harness(
      join(root, "wrong-engine.json"),
      engine,
      new FakeFirewall(),
    );
    await expect(
      worker.execute(command("network.ensure", makePlan())),
    ).rejects.toThrow(/wrong engine/);
    expect(firewall.calls).toEqual([]);
  });

  it("returns uncached unknown for inspect when Engine identity is unavailable", async () => {
    const path = join(root, "inspect-unknown.json");
    const engine = new FakeEngine();
    engine.fail = true;
    const { worker, journal } = harness(path, engine);
    const inspect = command("network.inspect", makePlan());
    await expect(worker.execute(inspect)).resolves.toMatchObject({
      status: "unknown",
      nativeEngineId: null,
      rulesetHash: null,
    });
    expect(journal.commandMap[inspect.commandId]).toBeUndefined();
    engine.fail = false;
    await expect(worker.execute(inspect)).resolves.toMatchObject({
      status: "present",
      nativeEngineId: "engine-1",
    });
  });

  it("rejects a completed command replay after a newer controller epoch", async () => {
    const { worker } = harness(join(root, "epoch-replay.json"));
    const original = command("network.inspect", makePlan(), 1);
    await worker.execute(original);
    await worker.execute(
      command("network.inspect", makePlan({ operationId: "epoch-2" }), 2),
    );
    await expect(worker.execute(original)).rejects.toThrow(
      /Stale controller epoch/,
    );
  });

  it("durably fences a command id before firewall side effects and resumes its exact retry", async () => {
    const { worker, firewall } = harness(join(root, "pending-command.json"));
    const original = command("network.ensure", makePlan());
    firewall.failApply = true;
    await expect(worker.execute(original)).rejects.toThrow(/apply failed/);
    const changedBase = {
      ...original,
      operationId: "changed-operation",
      plan: makePlan({ operationId: "changed-operation" }),
    };
    const { contentHash: _oldHash, ...changedWithoutHash } = changedBase;
    const changed = {
      ...changedWithoutHash,
      contentHash: hash(changedWithoutHash),
    } as RuntimeNetworkCommand;
    await expect(worker.execute(changed)).rejects.toThrow(
      /replayed with different content/,
    );
    firewall.failApply = false;
    await expect(worker.execute(original)).resolves.toMatchObject({
      status: "installed",
    });
  });

  it("keeps a timed-out revoke pending with its tombstone and releases the serialized queue", async () => {
    const path = join(root, "revoke-timeout.json");
    const plan = makePlan();
    const { worker, journal, firewall } = harness(path);
    await worker.execute(command("network.ensure", plan));

    await mkdir(root, { recursive: true });
    const pidFile = join(root, "timed-out-child.pid");
    firewall.hangPidFile = pidFile;
    const revoke = command(
      "network.revoke",
      plan,
      1,
      new Date(Date.now() + 750).toISOString(),
    );
    const timedOut = worker.execute(revoke);
    const inspect = worker.execute(command("network.inspect", plan));

    await expect(timedOut).rejects.toBeInstanceOf(FixedCommandTimeoutError);
    const childPid = Number(await readFile(pidFile, "utf8"));
    expect(() => process.kill(childPid, 0)).toThrow();
    expect(journal.commandMap[revoke.commandId]).toMatchObject({
      hash: revoke.contentHash,
      allocationId: plan.allocationId,
    });
    expect(journal.commandMap[revoke.commandId]?.result).toBeUndefined();
    expect(journal.allocationMap[plan.allocationId]?.state).toBe("revoked");
    const durable = JSON.parse(await readFile(path, "utf8")) as {
      commands: Record<string, { hash: string; result?: unknown }>;
      allocations: Record<string, { state: string }>;
    };
    expect(durable.commands[revoke.commandId]).toMatchObject({
      hash: revoke.contentHash,
    });
    expect(durable.commands[revoke.commandId]?.result).toBeUndefined();
    expect(durable.allocations[plan.allocationId]?.state).toBe("revoked");
    await expect(inspect).resolves.toMatchObject({ status: "present" });

    await expect(
      worker.execute(command("network.revoke", plan)),
    ).resolves.toMatchObject({
      status: "revoked",
    });
    expect(journal.commandMap[revoke.commandId]?.result).toBeUndefined();
  });

  it("removes rules only after engine-local absence confirmation", async () => {
    const path = join(root, "remove.json");
    const plan = makePlan();
    const state = harness(path);
    await state.worker.execute(command("network.ensure", plan));
    await state.worker.execute(command("network.revoke", plan));
    const removalPlan = makePlan({
      containerIds: [],
      operationId: "cleanup-op",
      controlVersion: 2,
    });
    await expect(
      state.worker.execute(command("network.remove", removalPlan)),
    ).resolves.toMatchObject({ status: "removed", rulesetHash: null });
    expect(state.engine.calls).toContain("assert-absent");
    expect(state.firewall.calls.at(-1)).toBe("remove");
  });

  it("rechecks Engine absence and firewall cleanup for a new remove after removed state", async () => {
    const path = join(root, "remove-retry.json");
    const state = harness(path);
    const plan = makePlan();
    await state.worker.execute(command("network.ensure", plan));
    await state.worker.execute(command("network.revoke", plan));
    const removalPlan = makePlan({
      containerIds: [],
      operationId: "cleanup-op-1",
      controlVersion: 2,
    });
    await state.worker.execute(command("network.remove", removalPlan));
    const retryPlan = makePlan({
      containerIds: [],
      operationId: "cleanup-op-2",
      controlVersion: 3,
    });
    await expect(
      state.worker.execute(command("network.remove", retryPlan)),
    ).resolves.toMatchObject({ status: "removed", rulesetHash: null });
    expect(
      state.engine.calls.filter((call) => call === "assert-absent"),
    ).toHaveLength(2);
    expect(
      state.firewall.calls.filter((call) => call === "remove"),
    ).toHaveLength(2);
  });
});

describe("revoke before first activation", () => {
  const plan = makePlan({ publishedPorts: [] });
  const empty = makePlan({ publishedPorts: [], containerIds: [] });
  class MissingModuleEngine extends FakeEngine {
    override async inspectAllocation(
      p: RuntimeNetworkPlan,
      options?: { prestartRevoke?: boolean },
    ) {
      if (!options?.prestartRevoke) throw new Error("missing br_netfilter");
      return { ...(await super.inspectAllocation(p)), prestartRevoke: true };
    }
  }
  it("persists proof after successful DROP, then rechecks the empty bridge after restart", async () => {
    const path = join(root, "early.json");
    const first = harness(path, new MissingModuleEngine());
    await expect(
      first.worker.execute(command("network.ensure", plan)),
    ).rejects.toThrow(/br_netfilter/);
    await expect(
      first.worker.execute(command("network.revoke", plan)),
    ).resolves.toMatchObject({ status: "revoked" });
    expect(first.firewall.calls).toEqual(["revoke"]);
    const next = harness(path, new MissingModuleEngine());
    await expect(
      next.worker.execute(command("network.ensure", plan)),
    ).rejects.toThrow(/cannot be re-enabled/);
    await expect(
      next.worker.execute(command("network.revoke", empty)),
    ).resolves.toMatchObject({ status: "revoked" });
    await expect(
      next.worker.execute(command("network.remove", empty)),
    ).resolves.toMatchObject({ status: "removed" });
    expect(next.firewall.calls).toEqual(["revoke", "remove"]);
    expect(next.engine.calls).toContain("assert-absent");
  });
  it("does not treat a failed firewall operation as proof of previous revocation", async () => {
    const path = join(root, "early-failure.json");
    const first = harness(path, new MissingModuleEngine());
    first.firewall.revoke = async () => {
      throw new Error("conntrack failure");
    };
    await expect(
      first.worker.execute(command("network.revoke", plan)),
    ).rejects.toThrow(/conntrack failure/);
    const next = harness(path, new MissingModuleEngine());
    await expect(
      next.worker.execute(command("network.remove", empty)),
    ).rejects.toThrow(/Missing verified/);
    await expect(
      next.worker.execute(command("network.revoke", empty)),
    ).rejects.toThrow();
    await expect(
      next.worker.execute(command("network.revoke", plan)),
    ).resolves.toMatchObject({ status: "revoked" });
    expect(next.firewall.calls).toEqual(["revoke"]);
  });
  it("uses current platform deny rules on retry without rebinding the allocation", async () => {
    const path = join(root, "deny-updated.json");
    const failed = harness(path, new MissingModuleEngine());
    failed.firewall.revoke = async () => {
      throw new Error("DROP readback failed");
    };
    await expect(
      failed.worker.execute(command("network.revoke", plan)),
    ).rejects.toThrow(/readback failed/);
    const updated = makePlan({
      ...plan,
      managementDeny: [
        { cidr: "192.0.2.200/32", protocol: "any", ports: "any" },
      ],
      effectiveDenyRevisionId: "deny-new",
    });
    expect(updated.expectedRulesetHash).not.toBe(plan.expectedRulesetHash);
    const restarted = harness(path, new MissingModuleEngine());
    const seen: RuntimeNetworkPlan[] = [];
    restarted.firewall.revoke = async (p) => {
      seen.push(p);
      return p.expectedRulesetHash;
    };
    await restarted.worker.execute(command("network.revoke", updated));
    const afterDelete = makePlan({
      ...empty,
      managementDeny: [],
      effectiveDenyRevisionId: "deny-next",
    });
    await restarted.worker.execute(command("network.revoke", afterDelete));
    expect(seen).toEqual([updated, afterDelete]);
    const final = harness(path, new MissingModuleEngine());
    const removePlan = makePlan({
      ...empty,
      effectiveDenyRevisionId: "deny-latest",
    });
    await expect(
      final.worker.execute(command("network.remove", removePlan)),
    ).resolves.toMatchObject({ status: "removed" });
    expect(final.engine.calls).toContain("assert-absent");
    expect(final.firewall.calls).toEqual(["remove"]);
  });
  it("retains the strict path for a prior active generation after a failed revoke and restart", async () => {
    const path = join(root, "active-failure.json");
    await harness(path).worker.execute(command("network.ensure", plan));
    for (let i = 0; i < 2; i++) {
      const state = harness(path, new MissingModuleEngine());
      await expect(
        state.worker.execute(command("network.revoke", plan)),
      ).rejects.toThrow(/br_netfilter/);
      expect(state.firewall.calls).toEqual([]);
    }
  });
  it("never infers prior success from an empty plan or another bridge", async () => {
    const path = join(root, "empty-first.json");
    await expect(
      harness(path, new MissingModuleEngine()).worker.execute(
        command("network.revoke", empty),
      ),
    ).rejects.toThrow();
    const other = join(root, "wrong-bridge.json");
    const state = harness(other, new MissingModuleEngine());
    await state.worker.execute(command("network.revoke", plan));
    await expect(
      state.worker.execute(
        command("network.revoke", makePlan({ ...empty, networkId: "other" })),
      ),
    ).rejects.toThrow();
    for (const override of [
      { grantId: "changed" },
      { networkRevisionId: "changed" },
      { bridgeGateway: "172.30.77.9" },
      { publishedPorts: makePlan().publishedPorts },
      { egress: [] },
      { frozenDenyRevisionId: "changed" },
    ]) {
      const changed = makePlan({ ...empty, ...override });
      await expect(
        state.worker.execute(command("network.revoke", changed)),
      ).rejects.toThrow(/scope changed/);
      await expect(
        state.worker.execute(command("network.remove", changed)),
      ).rejects.toThrow(/Missing verified/);
    }
    expect(state.firewall.calls).toEqual(["revoke"]);
    await expect(
      state.worker.execute(command("network.revoke", empty)),
    ).resolves.toMatchObject({ status: "revoked" });
  });
});

describe("isolated project revocation", () => {
  const cid = "a".repeat(64);
  const plan = makePlan({
    isolatedProject: true,
    containerIds: [cid],
    publishedPorts: [],
  });
  const empty = makePlan({
    isolatedProject: true,
    containerIds: [],
    publishedPorts: [],
  });
  class ProjectEngine extends FakeEngine {
    failPeer = false;
    observed?: string;
    async assertIsolatedProjectAbsent(
      _p: RuntimeNetworkPlan,
      id: string,
      peer?: string,
    ) {
      this.calls.push("absent:" + id + ":" + peer);
      if (this.failPeer) throw Error("peer remains");
    }
    async revokeIsolatedProject(
      p: RuntimeNetworkPlan,
      id: string,
      peer: string | undefined,
      remember: (id: string) => Promise<void>,
    ) {
      if (this.observed) await remember(this.observed);
      if (peer) this.calls.push("bound:" + peer);

      this.calls.push("peer:" + id + ":" + p.containerIds.length);
      if (this.failPeer) throw Error("peer remains");
    }
  }
  it("persists state and cleanup attempt identity before side effects", async () => {
    const path = join(root, "state.json"),
      engine = new ProjectEngine();
    const stateId = randomUUID(),
      replacementId = randomUUID();
    const h = harness(path, engine);
    expect(() =>
      command("network.ensure", makePlan({ isolatedStateId: stateId })),
    ).toThrow();
    expect(() =>
      command(
        "network.ensure",
        makePlan({
          ...plan,
          isolatedStateId: stateId,
          isolatedReplacementId: replacementId,
        }),
      ),
    ).toThrow();
    expect(() =>
      command(
        "network.revoke",
        makePlan({ ...plan, isolatedStateId: "not-uuid" }),
      ),
    ).toThrow();
    const bound = makePlan({ ...plan, isolatedStateId: stateId });
    await h.worker.execute(command("network.ensure", bound));
    await expect(
      h.worker.execute(command("network.revoke", plan)),
    ).rejects.toThrow("state identity");
    const target = makePlan({ ...bound, isolatedReplacementId: replacementId });
    engine.failPeer = true;
    await expect(
      h.worker.execute(command("network.revoke", target)),
    ).rejects.toThrow("peer remains");
    engine.failPeer = false;
    const r = harness(path, engine);
    await expect(
      r.worker.execute(
        command(
          "network.revoke",
          makePlan({ ...target, isolatedReplacementId: randomUUID() }),
        ),
      ),
    ).rejects.toThrow("state identity");
    await r.worker.execute(command("network.revoke", target));
    const release = makePlan({ ...target, containerIds: [] });
    await expect(
      r.worker.execute(
        command(
          "network.remove",
          makePlan({ ...release, isolatedStateId: randomUUID() }),
        ),
      ),
    ).rejects.toThrow("state identity");
    await r.worker.execute(command("network.remove", release));
  });
  it("pins the final live replacement at revoke and inherits its tombstone after cleanup", async () => {
    const path = join(root, "replacement.json"),
      engine = new ProjectEngine();
    const stateId = randomUUID(),
      replacementId = randomUUID(),
      peerId = "b".repeat(64);
    const h = harness(path, engine),
      live = makePlan({ ...plan, isolatedStateId: stateId });
    await h.worker.execute(command("network.ensure", live));
    await h.worker.execute(command("network.inspect", live));
    const bound = makePlan({
      ...live,
      isolatedReplacementId: replacementId,
      isolatedPeerId: peerId,
    });
    await h.worker.execute(command("network.revoke", bound));
    const r = harness(path, engine);
    await expect(
      r.worker.execute(
        command(
          "network.revoke",
          makePlan({ ...bound, isolatedPeerId: "d".repeat(64) }),
        ),
      ),
    ).rejects.toThrow("peer identity");
    const gone = makePlan({ ...empty, isolatedStateId: stateId });
    await expect(
      r.worker.execute(
        command(
          "network.remove",
          makePlan({ ...gone, isolatedReplacementId: randomUUID() }),
        ),
      ),
    ).rejects.toThrow("state identity");
    await r.worker.execute(command("network.remove", gone));
    expect(engine.calls).toContain("absent:" + cid + ":" + peerId);
    expect(
      r.journal.allocationMap[live.allocationId]?.isolatedProject,
    ).toMatchObject({ stateId, replacementId, peerId, verified: true });
  });
  it("keeps the workload in a gateway-first group's journal through partial cleanup", async () => {
    const path = join(root, "group.json"),
      engine = new ProjectEngine();
    const gateway = "b".repeat(64);
    const group = makePlan({
      ...plan,
      isolatedWorkloadId: cid,
      containerIds: [gateway, cid],
      egress: [],
      ingressSourceCidrs: [],
      memberLinks: [
        {
          fromContainerId: gateway,
          toContainerId: cid,
          fromIpv4: "172.30.77.3",
          toIpv4: "172.30.77.2",
          protocol: "tcp",
          ports: [80],
        },
      ],
    });
    const h = harness(path, engine);
    expect(() =>
      command(
        "network.ensure",
        makePlan({ ...group, isolatedWorkloadId: "d".repeat(64) }),
      ),
    ).toThrow();
    expect(() =>
      command("network.ensure", makePlan({ ...plan, isolatedWorkloadId: cid })),
    ).toThrow();
    await h.worker.execute(command("network.ensure", group));
    expect(
      h.journal.allocationMap[group.allocationId]?.isolatedProject?.workloadId,
    ).toBe(cid);
    const restart = harness(path, engine);
    await expect(
      restart.worker.execute(
        command(
          "network.revoke",
          makePlan({ ...group, isolatedWorkloadId: gateway }),
        ),
      ),
    ).rejects.toThrow("identity changed");
    expect(engine.calls.some((c) => c.startsWith("peer:"))).toBe(false);
    await restart.worker.execute(
      command(
        "network.revoke",
        makePlan({ ...group, containerIds: [gateway] }),
      ),
    );
    expect(engine.calls).toContain("peer:" + cid + ":1");
    await restart.worker.execute(
      command("network.remove", makePlan({ ...group, containerIds: [] })),
    );
    expect(engine.calls).toContain("absent:" + cid + ":undefined");
  });
  it("retains original CID across failed endpoint cleanup and empty retries after restart", async () => {
    const path = join(root, "peer.json"),
      engine = new ProjectEngine();
    const h = harness(path, engine);
    await h.worker.execute(command("network.ensure", plan));
    engine.failPeer = true;
    const failed = command("network.revoke", plan);
    await expect(h.worker.execute(failed)).rejects.toThrow("peer remains");
    expect(h.firewall.calls).toContain("revoke");
    expect(h.journal.commandMap[failed.commandId]?.result).toBeUndefined();
    const restart = harness(path, engine);
    await expect(
      restart.worker.execute(command("network.remove", empty)),
    ).rejects.toThrow("verified project");
    await expect(
      restart.worker.execute(command("network.revoke", empty)),
    ).rejects.toThrow("peer remains");
    engine.failPeer = false;
    expect(
      (await restart.worker.execute(command("network.revoke", empty))).status,
    ).toBe("revoked");
    engine.failPeer = true;
    await expect(
      restart.worker.execute(command("network.remove", empty)),
    ).rejects.toThrow("peer remains");
    expect(restart.firewall.calls).not.toContain("remove");
    engine.failPeer = false;
    expect(
      (await restart.worker.execute(command("network.remove", empty))).status,
    ).toBe("removed");
    expect(engine.calls.filter((x) => x.startsWith("peer:"))).toEqual([
      "peer:" + cid + ":1",
      ...Array(2).fill("peer:" + cid + ":0"),
    ]);
  });
  it("retains a verified peer across failed deletion, restart and late helper retry", async () => {
    const path = join(root, "persisted.json"),
      engine = new ProjectEngine();
    const peer = "d".repeat(64);
    engine.observed = peer;
    engine.failPeer = true;
    const h = harness(path, engine);
    await h.worker.execute(command("network.ensure", plan));
    await expect(
      h.worker.execute(command("network.revoke", empty)),
    ).rejects.toThrow("peer remains");
    const retry = new ProjectEngine(),
      r = harness(path, retry);
    await expect(
      r.worker.execute(
        command(
          "network.revoke",
          makePlan({ ...empty, isolatedPeerId: "f".repeat(64) }),
        ),
      ),
    ).rejects.toThrow("peer identity changed");
    await r.worker.execute(command("network.revoke", empty));
    await r.worker.execute(command("network.remove", empty));
    expect(retry.calls).toContain("bound:" + peer);
    expect(retry.calls).toContain("absent:" + cid + ":" + peer);
    expect(retry.calls.filter((x) => x.startsWith("peer:"))).toEqual([
      "peer:" + cid + ":0",
    ]);
  });
  it("accepts the controller's prior peer receipt without changing pre-start scope", async () => {
    const peer = "f".repeat(64),
      engine = new ProjectEngine(),
      h = harness(join(root, "receipt.json"), engine);
    engine.failPeer = true;
    await expect(
      h.worker.execute(command("network.revoke", plan)),
    ).rejects.toThrow("peer remains");
    engine.failPeer = false;
    await h.worker.execute(
      command("network.revoke", makePlan({ ...plan, isolatedPeerId: peer })),
    );
    expect(engine.calls).toContain("bound:" + peer);
    await h.worker.execute(command("network.remove", empty));
    expect(engine.calls).toContain("absent:" + cid + ":" + peer);
  });
  it("attempts endpoint cleanup even if bridge revoke throws and rejects downgrade", async () => {
    const engine = new ProjectEngine(),
      h = harness(join(root, "drop.json"), engine);
    h.firewall.revoke = async () => {
      throw Error("drop failed");
    };
    await expect(
      h.worker.execute(command("network.revoke", plan)),
    ).rejects.toThrow("drop failed");
    expect(engine.calls).toContain("peer:" + cid + ":1");
    await expect(
      h.worker.execute(command("network.revoke", makePlan())),
    ).rejects.toThrow("mode changed");
    await expect(
      h.worker.execute(
        command(
          "network.revoke",
          makePlan({
            isolatedProject: true,
            containerIds: ["c".repeat(64)],
            publishedPorts: [],
          }),
        ),
      ),
    ).rejects.toThrow("identity changed");
  });
});
