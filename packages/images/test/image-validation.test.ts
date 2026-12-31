import { describe, expect, it, vi, type Mock } from "vitest";
import {
    ImageValidationService,
    type BlockedImageValidation,
    type ImageValidationContext,
    type ImageValidationStore,
    type ScheduleImageValidation,
} from "@hitchlet/images";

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
    it("continues independent blocked validations and reports failures in order", async () =>
    {
        const firstFailure: Error = new Error("first adapter failure");
        const finalFailure: Error = new Error("last adapter failure");
        const blockedRuns: readonly BlockedImageValidation[] = [
            { id: "first", acceptedContract: { request }, deadlineMs: Number.MAX_SAFE_INTEGER },
            { id: "expected-block", acceptedContract: { request }, deadlineMs: Number.MAX_SAFE_INTEGER },
            { id: "last", acceptedContract: { request }, deadlineMs: Number.MAX_SAFE_INTEGER },
        ];
        const noteBlocked: (id: string, now: number) => Promise<void> = vi.fn(async () => undefined);
        const loadContextImplementation: (input: ScheduleImageValidation) => Promise<ImageValidationContext> = async (input: ScheduleImageValidation): Promise<ImageValidationContext> =>
        {
            if (input === request && loadContext.mock.calls.length === 1)
            {
                throw firstFailure;
            }
            if (input === request && loadContext.mock.calls.length === 2)
            {
                throw new RangeError("expected admission failure");
            }
            throw finalFailure;
        };
        const loadContext: Mock<(input: ScheduleImageValidation) => Promise<ImageValidationContext>> = vi.fn(loadContextImplementation);
        const store: ImageValidationStore = {
            loadContext,
            frozenNetwork: vi.fn(async () => undefined),
            frozenStorage: vi.fn(async () => undefined),
            persistSchedule: vi.fn(async () => ({ reserved: false, reservationConflict: false })),
            blockedRuns: vi.fn(async () => blockedRuns),
            noteBlocked,
            terminate: vi.fn(async () => undefined),
            expireDue: vi.fn(async (): Promise<number> => 0),
            getValidation: vi.fn(async () => undefined),
        };
        const service: ImageValidationService = new ImageValidationService(store);

        await expect(service.retryBlocked()).rejects.toMatchObject({
            errors: [firstFailure, finalFailure],
        });
        expect(loadContext).toHaveBeenCalledTimes(3);
        expect(noteBlocked).toHaveBeenCalledOnce();
        expect(noteBlocked).toHaveBeenCalledWith("expected-block", expect.any(Number));
    });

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

    it.each([
        {
            reason: "consumer authorization is invalid",
            authorization: "{}",
            policy: {},
        },
        {
            reason: "Image validation cannot provide a designated workspace exit",
            authorization: { nodeIds: "all", imageIds: "all", networkProfileIds: "all" },
            policy: { dockerMode: "filtered", exit: "east", ipv6: "disabled", allowedEgress: [], allowedIngressSourceCidrs: [] },
        },
    ])("rejects scheduling before reservation when $reason", async ({ reason, authorization, policy }) =>
    {
        const target: NonNullable<ImageValidationContext["target"]> = {
            backendKind: "simulator",
            capabilities: { supportedAccess: [] },
            accessRecipe: { accessProtocols: [] },
            runtimeConfiguration: {},
        } as NonNullable<ImageValidationContext["target"]>;
        const context: ImageValidationContext = {
            consumer: {
                id: "admin-1",
                authorization,
                version: 1,
                status: "active",
                role: "admin",
            },
            network: {
                id: "network-1",
                currentRevisionId: "network-revision-1",
                version: 1,
                status: "active",
                policy,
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

        await expect(service.schedule(request)).rejects.toThrow(reason);
        expect(store.persistSchedule).not.toHaveBeenCalled();
    });
});
