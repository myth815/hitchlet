import { expect, it, vi, type Mock } from "vitest";
import type { Inspection, InventoryEvidence, OwnedResource, ProvisionIdentity, ProjectEndpoint, ProjectIds, ProjectReplacement, ProvisionPlan } from "@hitchlet/execution-contract";
import { AllocationIntegrityAuditPass } from "../src/allocation-integrity-audit.js";

const workloadId: string = "a".repeat(64);
const peerId: string = "b".repeat(64);
const wireId: string = "c".repeat(64);
const ids: ProjectIds = { workloadId, peerId, wireId };

/** Mutable object identities used to inject mismatches into a single observation. */
type AuditObject = Omit<OwnedResource, "details"> &
    Partial<Record<"details", Record<"projectPeerId" | "projectWireId", string>>>;

/** Keeps the test inventory mutable so that a later observation can diverge. */
type AuditEvidence = Omit<InventoryEvidence, "objects"> & Record<"objects", AuditObject[]>;

/** Journal and authority callbacks observed by the test. */
interface AuditStore
{
    /**
     * Selects one successful provision.
     * @returns Candidates due for this audit.
     */
    dueIntegrityAudits: () => Promise<unknown[]>;
    /**
     * Returns the versioned audit input.
     * @returns The original operation and receipt.
     */
    claimIntegrityAudit: () => Promise<unknown>;
    /** Allows cancellation during a native read. */
    renewDockerIntegrityAudit: Mock<() => Promise<number>>;
    /** Records ordered replacement writes. */
    replaceProject: Mock<(claim: unknown, step: ProjectReplacement, now: number) => Promise<void>>;
    /** Supplies the currently observed objects. */
    integrityManifest: Mock<() => Promise<AuditFixture["journal"]>>;
    /** Records an audit after a successful observation. */
    recordIntegrityAudit: Mock<() => Promise<void>>;
}

/** Original receipts and mutable observations for a single ticket. */
interface AuditFixture
{
    /** Real audit loop under test. */
    pass: AllocationIntegrityAuditPass;
    /** Receipt and claim effects. */
    store: AuditStore;
    /** Cancels the active claim. */
    controller: AbortController;
    /** Simulated provider repair result. */
    repair: Mock<() => Promise<void | ProjectIds>>;
    /** Lost-resource report. */
    report: Mock<() => Promise<void>>;
    /** Bound endpoint lookup. */
    endpoint: Mock<() => Promise<ProjectEndpoint>>;
    /** Provider observations before and after repair. */
    inspect: Mock<(plan: ProvisionPlan) => Promise<Inspection>>;
    /** One successful tenant provision and its version fence. */
    operation: Record<
        "id" | "kind" | "purpose" | "ticketId" | "nodeId" | "ownerToken" | "allocationId" | "desiredState",
        string
    > &
        Record<"generation" | "version" | "controlVersion" | "allocationControlVersion", number> &
        Record<"intent", Record<"executionMode", string>> &
        Record<"result", Record<"createEffects", Record<"container", AuditFixture["container"]>>>;
    /** Parent and subordinate creation receipts. */
    container: Record<"resourceId" | "state", string> &
        Record<"peer" | "wire", Record<"resourceId" | "state" | "name", string>>;
    /** Current peer and helper on the native workload. */
    details: Record<"projectPeerId" | "projectWireId", string>;
    /** Durable entries before and after the provider call. */
    journal: Array<Record<"key" | "ownership" | "observed", string>>;
    /** Inspection with a failed endpoint. */
    lost: Record<"presence", "present"> &
        Record<"evidence", AuditEvidence> &
        Record<"integrity", Record<"state", "lost"> & Record<"reason", string>> &
        Record<"repairProject", AuditFixture["repair"]>;
    /** Inspection with the workload still healthy. */
    healthy: Record<"presence", "present"> &
        Record<"evidence", AuditEvidence> &
        Record<"integrity", Record<"state", "healthy">>;
}

/**
 * Creates one ticket with a committed workload, peer and wire.
 * @returns The real audit pass and its controllable inputs.
 */
function fixture(): AuditFixture
{
    const container: AuditFixture["container"] = {
        resourceId: workloadId,
        state: "observed",
        peer: { resourceId: peerId, state: "observed", name: "hitchlet-peer-" + workloadId },
        wire: { resourceId: wireId, state: "observed", name: "hitchlet-wire-" + workloadId },
    };
    const operation: AuditFixture["operation"] = {
        id: "op",
        kind: "allocation.provision",
        purpose: "tenant",
        ticketId: "ticket",
        nodeId: "node",
        ownerToken: "token",
        allocationId: "allocation",
        generation: 2,
        version: 4,
        desiredState: "present",
        controlVersion: 5,
        allocationControlVersion: 5,
        intent: { executionMode: "docker" },
        result: { createEffects: { container } },
    };
    const details: AuditFixture["details"] = { projectPeerId: peerId, projectWireId: wireId };
    const identity: ProvisionIdentity = {
        installationId: "installation",
        runtimeIdentityId: "runtime",
        connectionRevisionId: "revision",
        allocationId: operation.allocationId,
        generation: operation.generation,
        operationId: operation.id,
        controlVersion: operation.controlVersion,
        purpose: "tenant",
    };
    const resource: Pick<OwnedResource, "identity" | "ownership" | "contractHash" | "evidence"> = {
        identity,
        ownership: "owned",
        contractHash: "contract",
        evidence: {
            artifactDigest: "image",
            resourcesHash: "resources",
            networkHash: "network",
            mountsHash: "mounts",
            accessProtocol: "none",
        },
    };
    const objects: AuditObject[] = [
        { ...resource, id: workloadId, kind: "container", details },
        { ...resource, id: "bridge", kind: "network_policy" },
    ];
    const receiptSnapshot: string = JSON.stringify({ objects });
    const journal: AuditFixture["journal"] = objects.map((o) => ({
        key: o.kind + ":" + o.id,
        ownership: o.ownership,
        observed: "present",
    }));
    const controller: AbortController = new AbortController();
    const store: AuditStore = {
        dueIntegrityAudits: async () => [{ operationId: "op", operationVersion: 3 }],
        claimIntegrityAudit: async () => ({ operation, ticketVersion: 2, receiptSnapshot }),
        renewDockerIntegrityAudit: vi.fn(async () => Date.now() + 30000),
        replaceProject: vi.fn(async (_claim: unknown, _change: ProjectReplacement, _now: number) =>
        {
        }),
        integrityManifest: vi.fn(async () => journal),
        recordIntegrityAudit: vi.fn(async () =>
        {
        }),
    };
    const report: AuditFixture["report"] = vi.fn(async () =>
    {
    });
    const repair: AuditFixture["repair"] = vi.fn(async (): Promise<void | ProjectIds> =>
    {
    });
    const endpoint: AuditFixture["endpoint"] = vi.fn(async () => ({ isolated: {} }) as ProjectEndpoint);
    const evidence: AuditEvidence = { completeness: "complete", identity, runtime: identity, objects };
    const lost: AuditFixture["lost"] = {
        presence: "present",
        evidence,
        integrity: { state: "lost", reason: "PROJECT_ENDPOINT_EXITED" },
        repairProject: repair,
    };
    const healthy: AuditFixture["healthy"] = { presence: "present", evidence, integrity: { state: "healthy" } };
    const inspect: AuditFixture["inspect"] = vi.fn(
        async (_plan: ProvisionPlan): Promise<Inspection> => (repair.mock.calls.length ? healthy : lost),
    );
    const pass: AllocationIntegrityAuditPass = new AllocationIntegrityAuditPass(
        store as never,
        { resolve: async () => ({}) } as never,
        9,
        () => "token",
        Date.now,
        inspect,
        report,
        controller.signal,
        undefined,
        undefined,
        endpoint,
    );
    return {
        pass,
        store,
        controller,
        repair,
        report,
        endpoint,
        inspect,
        operation,
        container,
        details,
        journal,
        lost,
        healthy,
    };
}

it("repairs only the original tenant Docker endpoint inside one renewable audit", async () =>
{
    const f: AuditFixture = fixture();
    await f.pass.reconcile();
    expect(f.endpoint).toHaveBeenCalledWith("ticket", "node");
    expect(f.repair).toHaveBeenCalledWith({ isolated: {} }, ids);
    expect(f.inspect).toHaveBeenCalledTimes(2);
    const original: ProvisionPlan = f.inspect.mock.calls[0]![0];
    expect(original.executionPhase).toBe("observe");
    expect(original.observationClaim?.signal.aborted).toBe(false);
    expect(f.inspect.mock.calls[1]![0].observationClaim).toBe(original.observationClaim);
    expect(f.store.renewDockerIntegrityAudit).toHaveBeenCalledTimes(4);
    expect(f.store.recordIntegrityAudit).toHaveBeenCalledWith(expect.objectContaining({ state: "healthy", token: "token" }));
    expect(f.report).not.toHaveBeenCalled();
});

it.each([
    "mode",
    "other-loss",
    "token",
    "control",
    "journal",
    "manifest",
    "wire",
    "peer",
    "workload",
    "pending",
    "duplicate",
    "name",
])("does not repair without matching %s evidence", async (kind) =>
{
    const f: AuditFixture = fixture();
    if (kind === "mode")
    {
        f.operation.intent.executionMode = "tart";
    }
    if (kind === "other-loss")
    {
        f.lost.integrity.reason = "STORAGE_SOURCE_CHANGED";
    }
    if (kind === "token")
    {
        f.operation.ownerToken = "obsolete";
    }
    if (kind === "control")
    {
        f.operation.allocationControlVersion++;
    }
    if (kind === "journal")
    {
        f.journal[0]!.observed = "missing";
    }
    if (kind === "manifest")
    {
        f.lost.evidence.objects.pop();
    }
    if (kind === "wire")
    {
        f.details.projectWireId = "d".repeat(64);
    }
    if (kind === "peer")
    {
        f.container.peer.resourceId = "d".repeat(64);
    }
    if (kind === "workload")
    {
        f.container.resourceId = "a".repeat(12);
    }
    if (kind === "pending")
    {
        f.container.wire.state = "unknown";
    }
    if (kind === "duplicate")
    {
        f.container.wire.resourceId = f.details.projectWireId = peerId;
    }
    if (kind === "name")
    {
        f.container.peer.name = "foreign";
    }
    await f.pass.reconcile();
    expect(f.endpoint).not.toHaveBeenCalled();
    expect(f.repair).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledOnce();
});

it.each(["repair", "unknown", "changed", "unavailable", "legacy", "renew", "post-journal", "post-missing"])(
    "keeps the original loss on %s",
    async (kind) =>
    {
        const f: AuditFixture = fixture();
        if (kind === "post-journal")
        {
            f.store.integrityManifest.mockResolvedValueOnce(f.journal).mockRejectedValueOnce(Error("read failure"));
        }
        if (kind === "post-missing")
        {
            f.repair.mockImplementationOnce(async () =>
            {
                f.journal[0]!.observed = "missing";
            });
        }
        if (kind === "repair")
        {
            f.repair.mockRejectedValueOnce(Error("restart failed"));
        }
        if (kind === "unknown")
        {
            f.inspect
                .mockResolvedValueOnce(f.lost)
                .mockResolvedValueOnce({ presence: "unknown", reason: "inventory_incomplete" });
        }
        if (kind === "changed")
        {
            f.repair.mockImplementationOnce(async () =>
            {
                f.details.projectPeerId = "e".repeat(64);
            });
        }
        if (kind === "unavailable")
        {
            f.endpoint.mockRejectedValueOnce(Error("attachment missing"));
        }
        if (kind === "legacy")
        {
            f.endpoint.mockResolvedValueOnce({} as ProjectEndpoint);
        }
        if (kind === "renew")
        {
            f.store.renewDockerIntegrityAudit.mockResolvedValueOnce(Date.now() + 30000).mockRejectedValueOnce(Error("revoked"));
        }
        await f.pass.reconcile();
        if (["unavailable", "legacy", "renew"].includes(kind))
        {
            expect(f.repair).not.toHaveBeenCalled();
        }
        expect(f.report).toHaveBeenCalledWith(
            expect.objectContaining({ detail: "PROJECT_ENDPOINT_EXITED", auditToken: "token" }),
        );
        expect(f.store.recordIntegrityAudit).not.toHaveBeenCalled();
    },
);

it("honors cancellation while resolving the managed attachment", async () =>
{
    const f: AuditFixture = fixture();
    f.endpoint.mockImplementationOnce(async () =>
    {
        f.controller.abort();
        return { isolated: {} } as ProjectEndpoint;
    });
    await f.pass.reconcile();
    expect(f.repair).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
});

const replacementId: string = "155ebcb1-605b-468a-a834-e1f46688c98e";
const newPeerId: string = "d".repeat(64);
const newWireId: string = "e".repeat(64);
const updated: ProjectIds = { workloadId, peerId: newPeerId, wireId: newWireId };
const begin: ProjectReplacement = { ...ids, replacementId, step: "begin" } as const;
const sequence: ProjectReplacement[] = [
    begin,
    { ...begin, step: "peer", newPeerId },
    { ...begin, step: "wire", newPeerId },
    { ...begin, step: "commit", newPeerId, newWireId },
];

/** Additional callbacks for replacing deleted resources within the audit. */
interface ReplacementFixture extends AuditFixture
{
    /**
     * Writes through the observed provider plan.
     * @param step - Receipt submitted for the current repair.
     */
    write: (step: ProjectReplacement) => Promise<void>;
    /**
     * Persists the entire successful sequence.
     * @returns New project IDs after the commit acknowledgment.
     */
    run: () => Promise<ProjectIds>;
    /** Healthy evidence with the new child identities. */
    after: AuditFixture["healthy"];
}

/**
 * Replaces the children while keeping the same ticket and workload.
 * @returns The audit fixture with the original and new evidence.
 */
function replacementFixture(): ReplacementFixture
{
    const f: AuditFixture = fixture();
    const write: ReplacementFixture["write"] = (step: ProjectReplacement) =>
        f.inspect.mock.calls[0]![0].observationClaim!.replaceProject!(step);
    const run: ReplacementFixture["run"] = async () =>
    {
        for (const step of sequence)
        {
            await write(step);
        }
        return updated;
    };
    const after: AuditFixture["healthy"] = {
        ...f.healthy,
        evidence: {
            ...f.healthy.evidence,
            objects: f.healthy.evidence.objects.map((o) =>
                o.kind === "container" ? { ...o, details: { projectPeerId: newPeerId, projectWireId: newWireId } } : o,
            ),
        },
    };
    f.inspect.mockResolvedValueOnce(f.lost).mockResolvedValueOnce(after);
    f.repair.mockImplementation(run);
    return { ...f, write, run, after };
}

it("persists the four replacement steps inside repair and rechecks only the committed IDs", async () =>
{
    const f: ReplacementFixture = replacementFixture();
    await f.pass.reconcile();
    const before: NonNullable<ProvisionPlan["observationClaim"]> = f.inspect.mock.calls[0]![0].observationClaim!;
    expect(before.projectIds).toEqual(ids);
    expect(f.store.replaceProject.mock.calls.map((call) => call[1])).toEqual(sequence);
    for (const [claim, , now] of f.store.replaceProject.mock.calls)
    {
        expect(claim).toMatchObject({ token: "token", operationId: "op", generation: 2, operationVersion: 4 });
        expect(now).toBeGreaterThan(0);
    }
    const after: NonNullable<ProvisionPlan["observationClaim"]> = f.inspect.mock.calls[1]![0].observationClaim!;
    expect(after.projectIds).toEqual(updated);
    expect(after.signal).toBe(before.signal);
    expect(after.replaceProject).toBeUndefined();
    await expect(f.write(begin)).rejects.toThrow();
    expect(f.store.recordIntegrityAudit).toHaveBeenCalledWith(expect.objectContaining({ state: "healthy" }));
    expect(f.report).not.toHaveBeenCalled();
});

it.each(["begin", "peer", "wire"])("returns an interrupted %s intent to cleanup without another create", async (step) =>
{
    const f: AuditFixture = fixture();
    Object.assign(f.container, { replacement: { id: replacementId, step } });
    await f.pass.reconcile();
    expect(f.inspect).not.toHaveBeenCalled();
    expect(f.store.replaceProject).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ detail: "PROJECT_ENDPOINT_EXITED" }));
});

it.each([
    "skip",
    "duplicate",
    "old",
    "other-intent",
    "swap",
    "collision",
    "partial",
    "no-commit",
    "no-return",
    "stale-return",
    "stale-read",
    "lost-ack",
])("never reports a healthy replacement after %s", async (kind) =>
{
    const f: ReplacementFixture = replacementFixture();
    f.repair.mockImplementationOnce(async () =>
    {
        if (kind === "no-commit")
        {
            return updated;
        }
        if (kind === "skip")
        {
            return f.write(sequence[1]!);
        }
        if (kind === "old")
        {
            return f.write({ ...begin, peerId: newPeerId });
        }
        if (kind === "stale-read")
        {
            f.after.evidence.objects[0]!.details!.projectWireId = wireId;
        }
        if (kind === "lost-ack")
        {
            f.store.replaceProject.mockRejectedValueOnce(Error("lost receipt"));
            await f.write(begin).catch(() =>
            {
            });
            return f.run();
        }
        if (["duplicate", "other-intent", "swap", "collision", "partial"].includes(kind))
        {
            await f.write(begin);
            if (kind === "duplicate")
            {
                return f.write(begin);
            }
            if (kind === "other-intent")
            {
                return f.write({ ...sequence[1]!, replacementId: "255ebcb1-605b-468a-a834-e1f46688c98e" });
            }
            if (kind === "collision")
            {
                return f.write({ ...sequence[1]!, newPeerId: wireId });
            }
            await f.write(sequence[1]!);
            if (kind === "partial")
            {
                return;
            }
            return f.write({ ...sequence[2]!, newPeerId: newWireId });
        }
        await f.run();
        if (kind === "no-return")
        {
            return;
        }
        return kind === "stale-return" ? ids : updated;
    });
    await f.pass.reconcile();
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ detail: "PROJECT_ENDPOINT_EXITED" }));
    expect(f.store.recordIntegrityAudit).not.toHaveBeenCalled();
    if (kind === "lost-ack")
    {
        expect(f.store.replaceProject).toHaveBeenCalledOnce();
    }
});

it("cannot pass a later audit with stale children after a committed replacement", async () =>
{
    const f: AuditFixture = fixture();
    Object.assign(f.container, { replacement: { id: replacementId, step: "commit" } });
    f.container.peer.resourceId = newPeerId;
    f.container.wire.resourceId = newWireId;
    f.inspect.mockResolvedValueOnce(f.healthy);
    await f.pass.reconcile();
    expect(f.inspect.mock.calls[0]![0].observationClaim!.projectIds).toEqual(updated);
    expect(f.store.recordIntegrityAudit).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({ detail: "PROJECT_ENDPOINT_EXITED" }));
});
