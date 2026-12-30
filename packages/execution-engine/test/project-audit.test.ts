import { expect, it, vi } from "vitest";
import type { Inspection, ProjectEndpoint, ProvisionPlan } from "@hitchlet/execution-contract";
import { AllocationIntegrityAuditPass } from "../src/allocation-integrity-audit.js";

const workloadId = "a".repeat(64);
const peerId = "b".repeat(64);
const wireId = "c".repeat(64);
const ids = { workloadId, peerId, wireId };

function fixture()
{
    const container = {
        resourceId: workloadId, state: "observed",
        peer: { resourceId: peerId, state: "observed", name: "hitchlet-peer-" + workloadId },
        wire: { resourceId: wireId, state: "observed", name: "hitchlet-wire-" + workloadId },
    };
    const operation = {
        id: "op", kind: "allocation.provision", purpose: "tenant", ticketId: "ticket", nodeId: "node",
        ownerToken: "token", allocationId: "allocation", generation: 2, version: 4, desiredState: "present",
        controlVersion: 5, allocationControlVersion: 5, intent: {executionMode:"docker"},
        result: { createEffects: {container} },
    };
    const details = { projectPeerId: peerId, projectWireId: wireId };
    const objects = [
        { id: workloadId, kind: "container", ownership: "owned", details },
        { id: "bridge", kind: "network_policy", ownership: "owned" },
    ];
    const receiptSnapshot = JSON.stringify({objects});
    const journal = objects.map(o=>({key:o.kind+":"+o.id, ownership:o.ownership, observed:"present"}));
    const controller = new AbortController();
    const store = {
        dueIntegrityAudits: async()=>[{operationId:"op", operationVersion:3}],
        claimIntegrityAudit: async()=>({operation, ticketVersion:2, receiptSnapshot}),
        renewDockerIntegrityAudit: vi.fn(async()=>Date.now()+30000),
        integrityManifest: vi.fn(async()=>journal),
        recordIntegrityAudit: vi.fn(async()=>{}),
    };
    const report = vi.fn(async()=>{});
    const repair = vi.fn(async()=>{});
    const endpoint = vi.fn(async()=>({ isolated:{} } as ProjectEndpoint));
    const evidence = { completeness:"complete", objects };
    const lost = {presence:"present", evidence, integrity:{state:"lost",reason:"PROJECT_ENDPOINT_EXITED"},repairProject:repair};
    const healthy = {presence:"present", evidence, integrity:{state:"healthy"}};
    const inspect = vi.fn(async (_plan: ProvisionPlan):Promise<Inspection> => (repair.mock.calls.length ? healthy : lost) as Inspection);
    const pass = new AllocationIntegrityAuditPass(
        store as never, {resolve: async()=>({})} as never, 9, ()=>"token", Date.now,
        inspect, report, controller.signal, undefined, undefined, endpoint,
    );
    return {pass, store, controller, repair, report, endpoint, inspect, operation, container, details, journal, lost, healthy};
}

it("repairs only the original tenant Docker endpoint inside one renewable audit", async()=>{
    const f=fixture();
    await f.pass.reconcile();
    expect(f.endpoint).toHaveBeenCalledWith("ticket","node");
    expect(f.repair).toHaveBeenCalledWith({isolated:{}},ids);
    expect(f.inspect).toHaveBeenCalledTimes(2);
    const original=f.inspect.mock.calls[0]![0];
    expect(original.executionPhase).toBe("observe");
    expect(original.observationClaim?.signal.aborted).toBe(false);
    expect(f.inspect.mock.calls[1]![0].observationClaim).toBe(original.observationClaim);
    expect(f.store.renewDockerIntegrityAudit).toHaveBeenCalledTimes(4);
    expect(f.store.recordIntegrityAudit).toHaveBeenCalledWith(expect.objectContaining({state:"healthy",token:"token"}));
    expect(f.report).not.toHaveBeenCalled();
});

it.each(["mode","other-loss","token","control","journal","manifest","wire","peer","workload","pending","duplicate","name"])(
    "does not repair without matching %s evidence",async kind=>{
        const f=fixture();
        if(kind==="mode")f.operation.intent.executionMode="tart";
        if(kind==="other-loss")f.lost.integrity.reason="STORAGE_SOURCE_CHANGED";
        if(kind==="token")f.operation.ownerToken="obsolete";
        if(kind==="control")f.operation.allocationControlVersion++;
        if(kind==="journal")f.journal[0]!.observed="missing";
        if(kind==="manifest")f.lost.evidence.objects.pop();
        if(kind==="wire")f.details.projectWireId="d".repeat(64);
        if(kind==="peer")f.container.peer.resourceId="d".repeat(64);
        if(kind==="workload")f.container.resourceId="a".repeat(12);
        if(kind==="pending")f.container.wire.state="unknown";
        if(kind==="duplicate")f.container.wire.resourceId=f.details.projectWireId=peerId;
        if(kind==="name")f.container.peer.name="foreign";
        await f.pass.reconcile();
        expect(f.endpoint).not.toHaveBeenCalled();
        expect(f.repair).not.toHaveBeenCalled();
        expect(f.report).toHaveBeenCalledOnce();
    });

it.each(["repair","unknown","changed","unavailable","legacy","renew","post-journal","post-missing"])("keeps the original loss on %s",async kind=>{
    const f=fixture();
    if(kind==="post-journal")f.store.integrityManifest.mockResolvedValueOnce(f.journal).mockRejectedValueOnce(Error("read failure"));
    if(kind==="post-missing")f.repair.mockImplementationOnce(async()=>{f.journal[0]!.observed="missing"});
    if(kind==="repair")f.repair.mockRejectedValueOnce(Error("restart failed"));
    if(kind==="unknown")f.inspect.mockResolvedValueOnce(f.lost as Inspection).mockResolvedValueOnce({presence:"unknown",reason:"inventory_incomplete"});
    if(kind==="changed")f.repair.mockImplementationOnce(async()=>{f.details.projectPeerId="e".repeat(64)});
    if(kind==="unavailable")f.endpoint.mockRejectedValueOnce(Error("attachment missing"));
    if(kind==="legacy")f.endpoint.mockResolvedValueOnce({} as ProjectEndpoint);
    if(kind==="renew")f.store.renewDockerIntegrityAudit.mockResolvedValueOnce(Date.now()+30000).mockRejectedValueOnce(Error("revoked"));
    await f.pass.reconcile();
    if(["unavailable","legacy","renew"].includes(kind))expect(f.repair).not.toHaveBeenCalled();
    expect(f.report).toHaveBeenCalledWith(expect.objectContaining({detail:"PROJECT_ENDPOINT_EXITED",auditToken:"token"}));
    expect(f.store.recordIntegrityAudit).not.toHaveBeenCalled();
});

it("honors cancellation while resolving the managed attachment",async()=>{
    const f=fixture();
    f.endpoint.mockImplementationOnce(async()=>{
        f.controller.abort();
        return {isolated:{}} as ProjectEndpoint;
    });
    await f.pass.reconcile();
    expect(f.repair).not.toHaveBeenCalled();
    expect(f.report).not.toHaveBeenCalled();
});
