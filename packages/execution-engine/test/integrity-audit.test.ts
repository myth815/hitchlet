import { expect, it } from "vitest";
import type {
    InfrastructureAuditFacts,
    InfrastructureAuditIdentity,
    IntegrityAuditFacts,
} from "../src/integrity-audit.js";
import {
    classifyInfrastructureAudit,
    classifyIntegrityAudit,
} from "../src/integrity-audit.js";

const manifestFacts: IntegrityAuditFacts = {
    presence: "present" as const,
    integrity: { state: "healthy" as const },
    expectedManifest: ["container:app", "vm:guest"],
    journalManifest: ["container:app", "vm:guest"],
    journalComplete: true,
    observedManifest: ["container:app", "vm:guest"],
};

it("classifies healthy, incomplete, missing, and orphaned ownership evidence", () =>
    {
    expect(classifyIntegrityAudit(manifestFacts)).toEqual({ state: "healthy" });
    expect(classifyIntegrityAudit({
        ...manifestFacts,
        observedManifest: ["container:app"],
    })).toEqual({ state: "lost", reason: "RESOURCE_MANIFEST_DRIFT" });
    expect(classifyIntegrityAudit({
        ...manifestFacts,
        observedManifest: [...manifestFacts.observedManifest, "vm:orphan"],
    })).toEqual({
        state: "lost",
        reason: "RESOURCE_MANIFEST_DRIFT; ownedOrphans=vm:orphan",
    });
    expect(classifyIntegrityAudit({
        ...manifestFacts,
        journalComplete: false,
    })).toEqual({ state: "unknown", reason: "persisted_resource_manifest_incomplete" });
    expect(classifyIntegrityAudit({
        ...manifestFacts,
        presence: "unknown",
        observationReason: "native_inventory_failed",
    })).toEqual({ state: "unknown", reason: "native_inventory_failed" });
    expect(classifyIntegrityAudit({
        ...manifestFacts,
        presence: "absent",
    })).toEqual({ state: "lost", reason: "RESOURCE_MISSING" });
});

it("recognizes only the exact infrastructure identity and original manifest", () =>
    {
    const identity: InfrastructureAuditIdentity = { vmId: "vm-1", guestSystemUuid: "uuid-1", engineId: "engine-1" };
    const facts: InfrastructureAuditFacts = {
        presence: "present" as const,
        integrity: { state: "healthy" as const },
        expectedIdentity: identity,
        observedIdentity: identity,
        expectedManifestHash: "manifest-1",
        observedManifestHash: "manifest-1",
    };
    expect(classifyInfrastructureAudit(facts)).toEqual({ observed: "running", diagnostic: null });
    expect(classifyInfrastructureAudit({
        ...facts,
        observedManifestHash: "manifest-2",
    })).toEqual({ observed: "unknown", diagnostic: "native_guest_identity_changed" });
    expect(classifyInfrastructureAudit({
        ...facts,
        integrity: { state: "lost", reason: "native_vm_not_running" },
    })).toEqual({ observed: "stopped", diagnostic: "native_vm_not_running" });
});
