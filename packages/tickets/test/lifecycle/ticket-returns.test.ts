import { expect, it, vi, type Mocked } from "vitest";
import type { LostAllocation, ReturnReconciliationPort, TicketReturnOperations } from "@hitchlet/contracts/ticket-return";
import { TicketReturns } from "@hitchlet/tickets";

it("records verified loss on the audited Ticket and applies elapsed deadlines before recalls", testLossAndReturn);

/**
 * Verifies the stable command and ordering built by Ticket from execution facts.
 */
async function testLossAndReturn(): Promise<void>
{
    const port: Mocked<ReturnReconciliationPort> = {
        terminateAllocated: vi.fn<ReturnReconciliationPort["terminateAllocated"]>().mockResolvedValue(undefined),
        expireDue: vi.fn<ReturnReconciliationPort["expireDue"]>().mockResolvedValue(2),
        reconcileTerminations: vi.fn<ReturnReconciliationPort["reconcileTerminations"]>().mockResolvedValue(3),
    };
    const returns: TicketReturnOperations = new TicketReturns(port, () => 4000, () => "cleanup");
    const loss: LostAllocation = {
        id: "ticket", version: 6, expectedControlVersion: 4, expectedEpoch: 2,
        detail: "absent", auditOperationId: "audit", auditToken: "owner",
        auditOperationVersion: 3,
    };
    await returns.reportResourceLost(loss);
    expect(port.terminateAllocated).toHaveBeenCalledExactlyOnceWith({
        ...loss, phase: "ready", reason: "resource_lost", cleanupId: "cleanup", now: 4000,
        requestHash: "b386de9430c07013cb8bd757ce5d3a49db18c785d39602a7a034e44e5276f97d",
    });
    await expect(returns.reconcile()).resolves.toBe(2);
    expect(port.expireDue.mock.invocationCallOrder[0]!)
        .toBeLessThan(port.reconcileTerminations.mock.invocationCallOrder[0]!);
}

it("reconciles durable recalls after a deadline failure and preserves the failures in order", testReturnRecovery);

/**
 * Verifies that either failure remains observable after both recovery stages run.
 */
async function testReturnRecovery(): Promise<void>
{
    const deadlineError: Error = new Error("deadline storage failed");
    const recallError: Error = new Error("recall storage failed");
    const port: Mocked<ReturnReconciliationPort> = {
        terminateAllocated: vi.fn<ReturnReconciliationPort["terminateAllocated"]>(),
        expireDue: vi.fn<ReturnReconciliationPort["expireDue"]>().mockRejectedValue(deadlineError),
        reconcileTerminations: vi.fn<ReturnReconciliationPort["reconcileTerminations"]>()
            .mockResolvedValueOnce(1)
            .mockRejectedValueOnce(recallError),
    };
    const returns: TicketReturnOperations = new TicketReturns(port, () => 4000, () => "cleanup");

    await expect(returns.reconcile()).rejects.toBe(deadlineError);
    expect(port.reconcileTerminations).toHaveBeenCalledOnce();
    expect(port.expireDue.mock.invocationCallOrder[0]!)
        .toBeLessThan(port.reconcileTerminations.mock.invocationCallOrder[0]!);

    const failed: Promise<number> = returns.reconcile();
    await expect(failed).rejects.toBeInstanceOf(AggregateError);
    await expect(failed).rejects.toMatchObject({ errors: [deadlineError, recallError] });
}
