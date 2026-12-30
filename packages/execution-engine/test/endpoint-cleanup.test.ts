import { expect, it, vi } from "vitest";
import { OperationWorker } from "../src/operation-worker.js";

it.each([true, false])(
  "contains unresolved creation before deferring cleanup (endpoint %s)",
  async (endpoint) => {
    const identity = {
      installationId: "install",
      runtimeIdentityId: "runtime",
      connectionRevisionId: "revision",
      operationId: "provision",
      allocationId: "allocation",
      generation: 3,
      purpose: "tenant",
      controlVersion: 2,
    };
    const plan = {
      identity,
      artifact: { digest: "image" },
      resources: {},
      resolved: { network: {}, mounts: [], contractHash: "contract" },
    };
    const row = {
      id: "workload",
      kind: "container",
      ownership: identity,
      details: { projectPeerId: "peer" },
    };
    const execution = {
      inspect: vi.fn(async () => ({
        presence: "absent",
        evidence: {
          completeness: "complete",
          identity,
          runtime: identity,
          objects: [],
        },
      })),
      revokeStop: vi.fn(async () => {}),
      destroy: vi.fn(),
    };
    const store = {
      createOperation: async () => ({
        id: "provision",
        state: "failed",
        attemptCount: 1,
      }),
      cleanupResources: vi.fn(async () => [row]),
      unknownCreateEffects: vi.fn(async () => true),
      deferOperation: vi.fn(async () => {}),
    };
    const worker = new OperationWorker(
      {
        installationId: "install",
        execution,
        networkAttachments: {
          endpointMember: async () => endpoint,
          detach: async () => {},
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
    expect(execution.inspect).toHaveBeenCalledTimes(1);
    expect(execution.revokeStop).toHaveBeenCalledTimes(endpoint ? 1 : 0);
    if (endpoint) {
      expect(execution.revokeStop).toHaveBeenCalledWith(
        expect.objectContaining({
          cleanupAuthorization: expect.objectContaining({
            cleanupOperationId: "cleanup",
            createOperationId: "provision",
          }),
          cleanupResources: [
            expect.objectContaining({ id: "workload", details: row.details }),
          ],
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
