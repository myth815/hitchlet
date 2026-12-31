import { expect, it, vi, type Mock } from "vitest";
import { OperationWorker } from "../src/operation-worker.js";

it.each([
    { endpoint: true, replacement: "initial", revoke: true },
    { endpoint: false, replacement: "initial", revoke: false },
    { endpoint: true, replacement: "missing-peer", revoke: false },
    { endpoint: true, replacement: "missing-wire", revoke: false },
    { endpoint: true, replacement: "uncertain", revoke: false },
    { endpoint: true, replacement: "concurrent", revoke: true },
    { endpoint: true, replacement: "committed", revoke: true },
])(
    "preserves replacement evidence while containing other endpoints (endpoint $endpoint, replacement $replacement)",
    async ({ endpoint, replacement, revoke }) =>
    {
        const replacing: boolean = replacement !== "initial";
        const complete: Record<"projectReplacementId" | "projectPeerId" | "projectWireId", string> = {
            projectReplacementId: "intent",
            projectPeerId: "new-peer",
            projectWireId: "new-wire",
        };
        const observedDetails: Partial<typeof complete> =
            replacement === "committed"
                ? complete
                : {
                      projectReplacementId: "intent",
                      ...(replacement === "missing-wire" || replacement === "concurrent" ? { projectPeerId: "new-peer" } : {}),
                  };
        const latest: Partial<typeof complete> = replacement === "concurrent" ? complete : observedDetails;
        const identity: Record<
            "installationId" | "runtimeIdentityId" | "connectionRevisionId" | "operationId" | "allocationId" | "purpose",
            string
        > &
            Record<"generation" | "controlVersion", number> = {
            installationId: "install",
            runtimeIdentityId: "runtime",
            connectionRevisionId: "revision",
            operationId: "provision",
            allocationId: "allocation",
            generation: 3,
            purpose: "tenant",
            controlVersion: 2,
        };
        const plan: Record<"identity", typeof identity> &
            Record<"artifact" | "resources" | "resolved", Record<string, unknown>> = {
            identity,
            artifact: { digest: "image" },
            resources: {},
            resolved: { network: {}, mounts: [], contractHash: "contract" },
        };
        const row: Record<"id" | "kind", string> &
            Record<"ownership", typeof identity> &
            Record<"details", typeof observedDetails> = {
            id: "workload",
            kind: "container",
            ownership: identity,
            details: replacing ? observedDetails : { projectPeerId: "peer" },
        };
        const execution: Record<"inspect" | "revokeStop" | "destroy", Mock> = {
            inspect: vi.fn(async () =>
                replacement === "uncertain"
                    ? { presence: "unknown", reason: "inventory_incomplete" }
                    : {
                          presence: replacing ? "present" : "absent",
                          evidence: {
                              completeness: "complete",
                              identity,
                              runtime: identity,
                              objects: replacing
                                  ? [
                                        {
                                            ...row,
                                            ownership: "owned",
                                            identity,
                                            details: observedDetails,
                                            contractHash: "contract",
                                        },
                                    ]
                                  : [],
                          },
                      },
            ),
            revokeStop: vi.fn(async () =>
            {
            }),
            destroy: vi.fn(),
        };
        const store: Record<"createOperation", () => Promise<unknown>> &
            Record<"recordResource" | "cleanupResources" | "unknownCreateEffects" | "deferOperation", Mock> = {
            createOperation: async () => ({
                id: "provision",
                state: replacing ? "succeeded" : "failed",
                attemptCount: 1,
            }),
            recordResource: vi.fn(async () =>
            {
            }),
            cleanupResources: vi.fn(async () => [row]),
            unknownCreateEffects: vi.fn(async () => true),
            deferOperation: vi.fn(async () =>
            {
            }),
        };
        if (replacing)
        {
            store.cleanupResources.mockResolvedValueOnce([row]).mockResolvedValue([{ ...row, details: latest }]);
        }
        const worker: OperationWorker = new OperationWorker(
            {
                installationId: "install",
                execution,
                networkAttachments: {
                    endpointMember: async () => endpoint,
                    detach: async () =>
                    {
                    },
                },
            } as unknown as ConstructorParameters<typeof OperationWorker>[0],
            { store } as unknown as ConstructorParameters<typeof OperationWorker>[1],
        );
        vi.spyOn(worker["planner"], "resolve").mockResolvedValue(plan as never);
        await worker["cleanup"](
            {
                ...identity,
                id: "cleanup",
                ticketId: "ticket",
                attemptCount: 1,
                version: 4,
                result: {},
                intent: { executionMode: "docker" },
                resolvedContractId: "contract",
            } as never,
            "token",
        );
        expect(execution.inspect).toHaveBeenCalledTimes(replacement === "uncertain" ? 2 : 1);
        expect(execution.revokeStop).toHaveBeenCalledTimes(revoke ? 1 : 0);
        if (replacing && replacement !== "uncertain")
        {
            expect(store.recordResource).toHaveBeenCalledWith(
                expect.objectContaining({
                    id: "workload",
                    details: expect.objectContaining(observedDetails),
                }),
            );
            expect(store.recordResource.mock.invocationCallOrder[0]).toBeLessThan(
                store.unknownCreateEffects.mock.invocationCallOrder[0]!,
            );
        }
        if (revoke)
        {
            expect(execution.revokeStop).toHaveBeenCalledWith(
                expect.objectContaining({
                    cleanupAuthorization: expect.objectContaining({
                        cleanupOperationId: "cleanup",
                        createOperationId: "provision",
                    }),
                    cleanupResources: [expect.objectContaining({ id: "workload", details: replacing ? latest : row.details })],
                }),
            );
            expect(execution.revokeStop.mock.invocationCallOrder[0]).toBeLessThan(
                store.deferOperation.mock.invocationCallOrder[0]!,
            );
        }
        expect(store.deferOperation).toHaveBeenCalledOnce();
        expect(execution.destroy).not.toHaveBeenCalled();
    },
);
