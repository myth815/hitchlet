import { expect, it } from "vitest";
import {
    assessEnvironmentPlacement,
    compareEnvironmentPlacement,
    readEnvironmentDisks,
    type CandidateAssessment,
    type EnvironmentDisks,
    type EnvironmentPlacementFacts,
} from "@hitchlet/scheduling";

const disks: EnvironmentDisks = {
    checkoutId: "checkout",
    system: { versionId: "system-version", imageVersionId: "image", kind: "vm", os: "linux", architecture: "amd64", digests: ["system", "system-parent"] },
    workspaces: [
        { slotId: "source", name: "Source", versionId: "source-version", digests: ["base", "source-head"] },
        { slotId: "data", name: "Data", versionId: "data-version", digests: ["base", "data-head"] },
    ],
    restoreExecution: "prefer",
    execution: { checkpointId: "checkpoint", nativeId: "old-vm", runtimeIdentityId: "original-runtime" },
};

const local: EnvironmentPlacementFacts["locations"] = new Map<string, "local">(
    ["system", "system-parent", "base", "source-head", "data-head"].map((digest: string): [string, "local"] => [digest, "local"]),
);

it("leaves a complete version set queued until every parent is local and ranks by locality then restore time", () =>
{
    const sharedParent: string = "base";
    const disk: EnvironmentPlacementFacts["disk"] = { kind: "ready", fence: "whole-combination" };
    const sites: Map<string, "local" | "site" | "remote"> = new Map<string, "local" | "site" | "remote">(local);
    const warm: CandidateAssessment = {
        matches: true, environmentMatches: true, reasonCodes: [],
        environment: assessEnvironmentPlacement(disks, { disk, locations: local, estimatedRestoreMs: 9_000 }, "other-runtime"),
    };
    sites.set(sharedParent, "site");
    const nearby: CandidateAssessment = {
        ...warm, environment: assessEnvironmentPlacement(disks, { disk, locations: sites, estimatedRestoreMs: 2_000 }, "other-runtime"),
    };
    sites.set(sharedParent, "remote");
    const remote: CandidateAssessment = {
        ...warm, environment: assessEnvironmentPlacement(disks, { disk, locations: sites, estimatedRestoreMs: 1_000 }, "other-runtime"),
    };
    sites.delete(sharedParent);
    const missing: CandidateAssessment = {
        ...warm, environment: assessEnvironmentPlacement(disks, { disk, locations: sites }, "other-runtime"),
    };
    expect(warm.environment?.binding).toEqual({ kind: "disk", fence: "whole-combination" });
    for (const unfinished of [nearby, remote, missing])
    {
        expect(unfinished.environment?.blocker).toBe("environment_data_pending");
        expect(unfinished.environment?.binding).toBeUndefined();
    }
    expect([remote, missing, nearby, warm].toSorted(compareEnvironmentPlacement)).toEqual([warm, nearby, remote, missing]);
    const faster: CandidateAssessment = {
        ...warm, environment: assessEnvironmentPlacement(disks, { disk, locations: local, estimatedRestoreMs: 3_000 }, "other-runtime"),
    };
    expect([warm, faster].toSorted(compareEnvironmentPlacement)).toEqual([faster, warm]);
});

it("uses only the original native identity and falls back with the same disk and capacity requirements", () =>
{
    const facts: EnvironmentPlacementFacts = {
        disk: { kind: "ready", fence: "original-disk-network-gpu" }, locations: local,
        execution: { checkpointId: "checkpoint", nativeId: "old-vm", runtimeIdentityId: "original-runtime", proof: { kind: "ready", fence: "new-lease" } },
    };
    expect(assessEnvironmentPlacement(disks, facts, "original-runtime").binding).toEqual({
        kind: "execution", checkpointId: "checkpoint", nativeId: "old-vm", runtimeIdentityId: "original-runtime", fence: "new-lease",
    });
    expect(assessEnvironmentPlacement({ ...disks, restoreExecution: "off" }, facts, "original-runtime").binding).toEqual({
        kind: "disk", fence: "original-disk-network-gpu",
    });
    expect(assessEnvironmentPlacement(disks, facts, "different-runtime").binding).toEqual({
        kind: "disk", fence: "original-disk-network-gpu",
    });
    expect(assessEnvironmentPlacement({ ...disks, restoreExecution: "require" }, {
        ...facts, execution: { checkpointId: "checkpoint", nativeId: "replacement-vm", runtimeIdentityId: "original-runtime", proof: { kind: "ready", fence: "wrong" } },
    }, "original-runtime")).toEqual({ supported: false, blocker: "execution_restore_unavailable", executionReason: "checkpoint_unverified" });
    expect(assessEnvironmentPlacement(disks, {
        ...facts, disk: { kind: "unsupported", reason: "original_accelerator_unavailable" },
    }, "different-runtime")).toEqual({ supported: false, blocker: "original_accelerator_unavailable", executionReason: "checkpoint_incompatible" });
});

it("keeps independent slot identities when versions share a parent and rejects ambiguous slots", () =>
{
    const frozen: EnvironmentDisks = readEnvironmentDisks(disks);
    expect(frozen.workspaces.map(({ slotId }) => slotId)).toEqual(["source", "data"]);
    expect(frozen.system).not.toBe(disks.system);
    expect(() => readEnvironmentDisks({ ...disks, workspaces: [...disks.workspaces, disks.workspaces[0]] })).toThrow("Duplicate workspace slots");
    expect(() => readEnvironmentDisks({ ...disks, system: { ...disks.system, digests: [] } })).toThrow("Missing content closure");
});

it("reserves verified nonlocal data only through an explicit qualified staging route, without pretending locality", () =>
{
    const sites: Map<string, "local" | "site" | "remote"> = new Map<string, "local" | "site" | "remote">(local);
    const remote: Map<string, "local" | "site" | "remote">=new Map<string,"local"|"site"|"remote">(sites);
    remote.set("base","remote");
    const disk: EnvironmentPlacementFacts["disk"] ={kind:"ready",fence:"stage-route"} as const;
    const staged: CandidateAssessment["environment"] =assessEnvironmentPlacement(disks,{disk,locations:remote,stageAtProvision:true},"other-runtime");
    expect(staged.binding).toEqual({kind:"disk",fence:"stage-route"});
    expect(staged.preference?.data).toBe("remote");
    remote.delete("base");
    expect(assessEnvironmentPlacement(disks,{disk,locations:remote,stageAtProvision:true},"other-runtime").blocker).toBe("environment_data_pending");
});
