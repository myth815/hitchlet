import { describe, expect, it, vi } from "vitest";
import { ImageValidationService } from "../src/qualification.js";
import type {
    ImageValidationContext,
    ImageValidationStore,
    ScheduleImageValidation,
} from "../src/qualification/types.js";

const request: ScheduleImageValidation = {
    versionId: "version-1",
    requestedBy: "admin-1",
    imageArtifactId: "artifact-1",
    nodeId: "node-1",
    networkProfileId: "network-1",
    storage: [],
    resources: {
        request: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        limit: { cpuMillis: 1000, memoryMiB: 1024, scratchMiB: 0 },
        scratchEnforcement: "best_effort",
        isolation: "shared_kernel",
        accelerators: [],
    },
    deadlineSeconds: 600,
};

describe("image validation capability", () =>
{
    it("requires an active administrator before accessing the atomic store port", async () =>
    {
        const context: ImageValidationContext = {
            consumer: undefined,
            network: undefined,
            storageProfiles: new Map<string, undefined>(),
            target: undefined,
            deny: undefined,
        };
        const persist: () => void = vi.fn();
        const store: ImageValidationStore = {
            loadContext: vi.fn(async (): Promise<ImageValidationContext> => context),
            frozenNetwork: vi.fn(async () => undefined),
            frozenStorage: vi.fn(async () => undefined),
            persistSchedule: async () =>
            {
                persist();
                return { reserved: false, reservationConflict: false };
            },
            blockedRuns: vi.fn(async () => []),
            noteBlocked: vi.fn(async () => undefined),
            terminate: vi.fn(async () => undefined),
            expireDue: vi.fn(async (): Promise<number> => 0),
            getValidation: vi.fn(async () => undefined),
        };
        const service: ImageValidationService = new ImageValidationService(store);

        await expect(service.schedule(request)).rejects.toThrow(
            "Administrator identity is unavailable",
        );
        expect(persist).not.toHaveBeenCalled();
    });

    it("requires the adapter to supply decoded policy records", async () =>
    {
        const target: NonNullable<ImageValidationContext["target"]> = {
            backendKind: "simulator",
            runtimeConfiguration: {},
        } as NonNullable<ImageValidationContext["target"]>;
        const context: ImageValidationContext = {
            consumer: {
                id: "admin-1",
                authorization: "{}",
                version: 1,
                status: "active",
                role: "admin",
            },
            network: {
                id: "network-1",
                currentRevisionId: "network-revision-1",
                version: 1,
                status: "active",
                policy: {},
            },
            storageProfiles: new Map<string, undefined>(),
            target,
            deny: { id: "deny-1", managementDenyRules: [] },
        };
        const store: ImageValidationStore = {
            loadContext: vi.fn(async (): Promise<ImageValidationContext> => context),
            frozenNetwork: vi.fn(async () => undefined),
            frozenStorage: vi.fn(async () => undefined),
            persistSchedule: vi.fn(async () => ({ reserved: false, reservationConflict: false })),
            blockedRuns: vi.fn(async () => []),
            noteBlocked: vi.fn(async () => undefined),
            terminate: vi.fn(async () => undefined),
            expireDue: vi.fn(async (): Promise<number> => 0),
            getValidation: vi.fn(async () => undefined),
        };
        const service: ImageValidationService = new ImageValidationService(store);

        await expect(service.schedule(request)).rejects.toThrow(
            "consumer authorization is invalid",
        );
        expect(store.persistSchedule).not.toHaveBeenCalled();
    });
});
